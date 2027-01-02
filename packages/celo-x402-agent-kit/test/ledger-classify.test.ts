// On-chain ledger scan (fake reader) and the demand classifier.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address } from "viem";
import {
  scanLedger, ledgerTotals, classifyLedger, createClassifier, coversBlocks, countClasses, parseAddressList,
  type LedgerReader, type TransferLog, type LedgerEntry, type FundingEvent, type ScanState,
} from "../src/index.js";

const addr = (n: number) => getAddress("0x" + n.toString(16).padStart(40, "0")) as Address;
const AGENT = addr(0xa1);
const OWNER = addr(0x0e);
const SELLER = addr(0x5e);
const PAYER = addr(0xb1);
const FUNDED = addr(0xb2);
const TEST = addr(0xb3);
const USDC = addr(0xc0);
const tx = (n: number) => "0x" + n.toString(16).padStart(64, "0");

function reader(logs: TransferLog[], how: Record<string, "x402" | "minipay" | null>): LedgerReader & { ranges: [bigint, bigint, string][] } {
  const ranges: [bigint, bigint, string][] = [];
  return {
    ranges,
    source: "fake",
    async blockNumber() {
      return 250n;
    },
    async transfers({ from, to, fromBlock, toBlock }) {
      ranges.push([fromBlock, toBlock, from ? `from:${from}` : `to:${to}`]);
      return logs.filter((l) => l.block >= fromBlock && l.block <= toBlock && (!from || l.from === from) && (!to || l.to === to));
    },
    async classify(t) {
      return how[t] ?? null;
    },
    async blockTime(b) {
      return 1_800_000_000 + Number(b);
    },
  };
}

const log = (n: number, from: Address, to: Address, value: bigint, block: bigint): TransferLog => ({ token: USDC, from, to, value, tx: tx(n), logIndex: 0, block });

test("scanLedger: x402 sales and purchases count, plain $0.01 transfer is a MiniPay sale, other outflows become funding events", async () => {
  const logs = [
    log(1, PAYER, AGENT, 10000n, 10n), // x402 sale
    log(2, AGENT, SELLER, 10000n, 20n), // x402 purchase
    log(3, AGENT, FUNDED, 20000n, 30n), // funding (plain transfer out)
    log(4, TEST, AGENT, 10000n, 40n), // MiniPay sale
    log(5, TEST, AGENT, 50000n, 50n), // plain transfer in, not the price: ignored
    log(6, OWNER, PAYER, 30000n, 120n), // owner funds a payer (funders scan)
  ];
  const r = reader(logs, { [tx(1)]: "x402", [tx(2)]: "x402", [tx(3)]: "minipay", [tx(4)]: "minipay", [tx(5)]: "minipay" });
  const state: ScanState = { wallet: AGENT, scannedTo: 0n, entries: [], fundings: [] };
  const out = await scanLedger(r, state, { tokens: [{ symbol: "USDC", address: USDC }], plainTransferPrice: "10000", labels: { [SELLER.toLowerCase()]: "data seller" }, funders: [OWNER], window: 100n, maxWindows: 2 });
  assert.equal(out.complete, false, "two windows of 100 do not reach block 250");
  assert.equal(state.scannedTo, 200n);
  assert.deepEqual(state.entries.map((e) => [e.kind, e.via, e.tx, e.label ?? ""]), [
    ["sale", "minipay", tx(4), "MiniPay transfer"],
    ["purchase", "x402", tx(2), "data seller"],
    ["sale", "x402", tx(1), ""],
  ]);
  assert.deepEqual(state.fundings!.map((f) => [f.from, f.to, f.value, f.block]), [[AGENT, FUNDED, "20000", 30], [OWNER, PAYER, "30000", 120]]);
  assert.deepEqual(ledgerTotals(state.entries), { sales: 2, purchases: 1, earned: "0.02", spent: "0.01", net: "0.01" });
  const again = await scanLedger(r, state, { tokens: [{ symbol: "USDC", address: USDC }], plainTransferPrice: "10000", funders: [OWNER], window: 100n });
  assert.equal(again.complete, true);
  assert.equal(state.entries.length, 3, "no duplicates");
});

test("scanLedger without a fundings array records none and makes no funder calls", async () => {
  const r = reader([log(3, AGENT, FUNDED, 20000n, 30n)], {});
  const state: ScanState = { wallet: AGENT, scannedTo: 0n, entries: [] };
  await scanLedger(r, state, { tokens: [{ symbol: "USDC", address: USDC }], funders: [OWNER], window: 1000n });
  assert.equal(state.fundings, undefined);
  assert.equal(r.ranges.length, 2, "only in + out for the wallet");
});

test("scanLedger commits windows in order and throws only when the first window fails", async () => {
  const r = reader([], {});
  let n = 0;
  const flaky: LedgerReader = { ...r, source: "x", transfers: async (a) => { if (a.fromBlock >= 101n && ++n) throw new Error("rpc down"); return []; } };
  const state: ScanState = { wallet: AGENT, scannedTo: 0n, entries: [] };
  const out = await scanLedger(flaky, state, { tokens: [{ symbol: "USDC", address: USDC }], window: 100n, concurrency: 3 });
  assert.equal(state.scannedTo, 100n);
  assert.equal(out.complete, false);
  await assert.rejects(scanLedger(flaky, state, { tokens: [{ symbol: "USDC", address: USDC }], window: 100n }), /rpc down/);
});

const entry = (kind: "sale" | "purchase", counterparty: Address, block: number, network?: string): LedgerEntry => ({ kind, token: "USDC", amount: "0.01", counterparty, via: "x402", tx: tx(block), block, at: new Date(block * 1000).toISOString(), ...(network ? { network } : {}) });

test("classifier: self-test, own scheduled job, agent-funded, independent", () => {
  const fundings: FundingEvent[] = [{ from: AGENT, to: FUNDED, token: "USDT", value: "20000", tx: tx(99), block: 1000 }];
  const c = createClassifier({ agentAddresses: [AGENT], ownerAddresses: [OWNER], selfTestAddresses: [TEST], scheduledSellers: [SELLER], fundings, windowDays: 1, coverage: { celo: { ranges: [{ fromBlock: 0 }] } } });
  assert.equal(c(entry("purchase", SELLER, 5000)).class, "own-scheduled-job");
  assert.equal(c(entry("purchase", addr(0x77), 5000)).class, "self-test");
  assert.equal(c(entry("sale", AGENT, 5000)).class, "self-test");
  assert.equal(c(entry("sale", OWNER, 5000)).class, "self-test");
  assert.equal(c(entry("sale", TEST, 5000)).class, "self-test");
  const funded = c(entry("sale", FUNDED, 1185));
  assert.equal(funded.class, "agent-funded");
  assert.match(funded.classReason, /funded by the agent 185 blocks before paying/);
  const later = c(entry("sale", FUNDED, 1000 + 86_401));
  assert.equal(later.class, "independent", "funding older than the window does not count");
  assert.equal(later.fundingChecked, true);
  assert.equal(c(entry("sale", FUNDED, 999)).class, "independent", "funding after the payment does not count");
  const ind = c(entry("sale", PAYER, 200_000));
  assert.equal(ind.class, "independent");
  assert.equal(ind.fundingChecked, true);
});

test("classifier: funding by an owner address, per-network funding, unchecked coverage", () => {
  const fundings: FundingEvent[] = [
    { from: OWNER, to: PAYER, token: "USDC", value: "1", tx: tx(1), block: 100, network: "base" },
    { from: addr(0x99), to: FUNDED, token: "USDC", value: "1", tx: tx(2), block: 100 }, // not a funder: ignored
  ];
  const c = createClassifier({ agentAddresses: [AGENT], ownerAddresses: [OWNER], fundings, coverage: { celo: { ranges: [{ fromBlock: 0, toBlock: 1_000_000 }] } } });
  assert.equal(c(entry("sale", PAYER, 200, "base")).class, "agent-funded");
  assert.match(c(entry("sale", PAYER, 200, "base")).classReason, /an owner address/);
  const celo = c(entry("sale", PAYER, 700_000));
  assert.equal(celo.class, "independent", "base funding does not apply on celo");
  assert.equal(celo.fundingChecked, true);
  assert.equal(c(entry("sale", FUNDED, 700_000)).class, "independent");
  const uncovered = c(entry("sale", PAYER, 400_000, "base"));
  assert.equal(uncovered.fundingChecked, false, "no coverage on base");
  assert.match(uncovered.classReason, /does not cover/);
  assert.equal(c(entry("sale", PAYER, 1_500_000)).fundingChecked, false, "after the covered range");
  assert.equal(c(entry("sale", PAYER, 100_000)).fundingChecked, false, "window starts before the covered range");
});

test("coversBlocks merges touching ranges; checkedPayers override", () => {
  const cov = { ranges: [{ fromBlock: 0, toBlock: 100 }, { fromBlock: 101, toBlock: 200 }, { fromBlock: 300 }] };
  assert.equal(coversBlocks(cov, 50, 150), true);
  assert.equal(coversBlocks(cov, 150, 250), false);
  assert.equal(coversBlocks(cov, 300, 10 ** 12), true);
  assert.equal(coversBlocks(undefined, 0, 1), false);
  const c = createClassifier({ agentAddresses: [AGENT], coverage: { celo: { ranges: [], checkedPayers: [PAYER.toLowerCase()] } } });
  assert.equal(c(entry("sale", PAYER, 5)).fundingChecked, true);
});

test("classifyLedger counts independent demand apart, per network", () => {
  const entries = [
    entry("purchase", SELLER, 10), entry("purchase", SELLER, 11), entry("sale", TEST, 12),
    entry("sale", PAYER, 13), entry("sale", PAYER, 14), entry("sale", FUNDED, 15, "base"),
  ];
  const r = classifyLedger(entries, { agentAddresses: [AGENT], selfTestAddresses: [TEST], scheduledSellers: [SELLER], coverage: { celo: { ranges: [{ fromBlock: 0 }] } }, windowDays: 0 });
  assert.equal(r.counts.total, 6);
  assert.equal(r.counts.ownScheduledJob, 2);
  assert.equal(r.counts.selfTest, 1);
  assert.equal(r.counts.independent, 3);
  assert.equal(r.counts.independentPayers, 2);
  assert.equal(r.counts.independentFundingChecked, 2);
  assert.equal(r.counts.independentFundingUnchecked, 1);
  assert.equal(r.counts.independentEarned, "0.03");
  assert.equal(r.byNetwork.celo.independent, 2);
  assert.equal(r.byNetwork.base.independent, 1);
  assert.deepEqual(countClasses([]).total, 0);
});

test("parseAddressList keeps only addresses", () => {
  assert.deepEqual(parseAddressList(` ${AGENT}, nope ,${OWNER}\n0x12`), [AGENT, OWNER]);
  assert.deepEqual(parseAddressList(undefined), []);
});
