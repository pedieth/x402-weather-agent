// Base side of /ledger: x402 USDC sales and purchases from eth_getLogs, merged
// with the Celo ledger. Fake chain reader, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, TEST_PAY_TO } from "./helpers.js";
setTestEnv("mainnet");
const { baseLedgerEntries, resetBaseLedger, configuredBaseBuyerAddress, BASE_LEDGER_FROM_BLOCK, LOG_WINDOW } = await import("../src/base-ledger.js");
const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
const { mergeBase, summarize } = await import("../src/ledger.js");

const BUYER = "0x1111111111111111111111111111111111111111" as const;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;

function reader(head: bigint) {
  const windows: [bigint, bigint][] = [];
  const logs = [
    { from: BUYER, to: TEST_PAY_TO, value: 10_000n, tx: tx(1), logIndex: 0, block: BASE_LEDGER_FROM_BLOCK + 10n }, // x402 sale
    { from: BUYER, to: TEST_PAY_TO, value: 5_000_000n, tx: tx(2), logIndex: 0, block: BASE_LEDGER_FROM_BLOCK + 60_000n }, // plain funding transfer
    { from: TEST_PAY_TO, to: BUYER, value: 20_000n, tx: tx(3), logIndex: 1, block: BASE_LEDGER_FROM_BLOCK + 70_000n }, // x402 purchase
  ];
  return {
    windows,
    r: {
      blockNumber: async () => head,
      transfers: async ({ from, to, fromBlock, toBlock }: any) => {
        windows.push([fromBlock, toBlock]);
        return logs.filter((l) => l.block >= fromBlock && l.block <= toBlock && (!from || l.from === from) && (!to || l.to === to));
      },
      isAuthorizationTransfer: async (h: string) => h !== tx(2),
      blockTime: async (b: bigint) => 1_797_000_000 + Number(b - BASE_LEDGER_FROM_BLOCK) * 2,
      balances: async () => ({ ETH: "0", USDC: "0" }),
    },
  };
}

test("Base ledger: x402 transfers only, scanned in 50,000-block windows, incremental after the first read", async () => {
  resetBaseLedger();
  const { r, windows } = reader(BASE_LEDGER_FROM_BLOCK + 120_000n);
  const out = (await baseLedgerEntries({ reader: r as any, wallet: TEST_PAY_TO as any, now: 0 }))!;
  assert.deepEqual(out.entries.map((e) => [e.kind, e.amount, e.network, e.via]), [["purchase", "0.02", "base", "x402"], ["sale", "0.01", "base", "x402"]]);
  assert.ok(windows.every(([a, b]) => b - a + 1n <= LOG_WINDOW));
  assert.equal(windows.length, 6); // 3 windows x (in, out)
  // Next read after the cache: only the new blocks.
  const next = reader(BASE_LEDGER_FROM_BLOCK + 125_000n);
  await baseLedgerEntries({ reader: next.r as any, wallet: TEST_PAY_TO as any, now: 10 * 60_000 });
  assert.deepEqual(next.windows[0], [BASE_LEDGER_FROM_BLOCK + 120_001n, BASE_LEDGER_FROM_BLOCK + 125_000n]);
});

test("merged ledger: combined totals, per-network rows, Base failure only marks Base", () => {
  const celo = summarize([{ kind: "sale", token: "USDT", amount: "0.01", counterparty: BUYER, via: "x402", tx: tx(9), block: 1, at: "2026-11-28T10:00:00.000Z" }], TEST_PAY_TO as any);
  const base = { entries: [{ kind: "sale" as const, token: "USDC" as const, amount: "0.03", counterparty: BUYER as any, via: "x402" as const, network: "base" as const, tx: tx(1), block: 5, at: "2026-12-15T10:00:00.000Z" }], stale: false, complete: true };
  const m = mergeBase(celo, base)!;
  assert.deepEqual([m.totals.sales, m.totals.earned], [2, "0.04"]);
  assert.equal(m.entries[0].network, "base");
  assert.equal(m.entries[1].network, "celo");
  assert.equal(m.byNetwork!.base.earned, "0.03");
  assert.equal(m.byNetwork!.celo.earned, "0.01");
  const noBase = mergeBase(celo, null)!;
  assert.equal(noBase.totals.earned, "0.01");
  assert.match(noBase.note, /Base could not be read/);
});

test("Base ledger: purchases from the dedicated Base buyer EOA count too; its funding does not", async () => {
  resetBaseLedger();
  const dedicated = "0x2222222222222222222222222222222222222222" as const;
  const seller = "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B" as const;
  const logs = [
    { from: BUYER, to: TEST_PAY_TO, value: 10_000n, tx: tx(11), logIndex: 0, block: BASE_LEDGER_FROM_BLOCK + 10n }, // sale into agent wallet
    { from: dedicated, to: seller, value: 10_000n, tx: tx(12), logIndex: 0, block: BASE_LEDGER_FROM_BLOCK + 20n }, // buyer purchase (x402)
    { from: BUYER, to: dedicated, value: 1_000_000n, tx: tx(13), logIndex: 0, block: BASE_LEDGER_FROM_BLOCK + 30n }, // plain funding of buyer
    { from: dedicated, to: BUYER, value: 10_000n, tx: tx(14), logIndex: 0, block: BASE_LEDGER_FROM_BLOCK + 40n }, // plain transfer out, not x402
  ];
  const r = {
    blockNumber: async () => BASE_LEDGER_FROM_BLOCK + 100n,
    transfers: async ({ from, to, fromBlock, toBlock }: any) => logs.filter((l) => l.block >= fromBlock && l.block <= toBlock && (!from || l.from === from) && (!to || l.to === to)),
    isAuthorizationTransfer: async (h: string) => h === tx(11) || h === tx(12),
    blockTime: async (b: bigint) => 1_797_000_000 + Number(b - BASE_LEDGER_FROM_BLOCK) * 2,
    balances: async () => ({ ETH: "0", USDC: "0" }),
  };
  const out = (await baseLedgerEntries({ reader: r as any, wallet: TEST_PAY_TO as any, buyer: dedicated as any, now: 0 }))!;
  assert.equal(out.buyer, dedicated);
  assert.deepEqual(out.entries.map((e) => [e.kind, e.amount, e.counterparty]), [["purchase", "0.01", seller], ["sale", "0.01", BUYER]]);
  const celo = summarize([], TEST_PAY_TO as any);
  const m = mergeBase(celo, out)!;
  assert.equal(m.baseBuyer, dedicated);
  assert.deepEqual([m.totals.purchases, m.totals.spent, m.byNetwork!.base.purchases], [1, "0.01", 1]);
  // Without a buyer configured the same purchase is not counted (old behaviour).
  resetBaseLedger();
  const none = (await baseLedgerEntries({ reader: r as any, wallet: TEST_PAY_TO as any, buyer: null, now: 0 }))!;
  assert.deepEqual(none.entries.map((e) => e.kind), ["sale"]);
});

test("configuredBaseBuyerAddress: derives only the address from the env key, null when unset/malformed; AGENT_JOB_BASE=off keeps ledger history", () => {
  const key = generatePrivateKey();
  assert.equal(configuredBaseBuyerAddress({ AGENT_BASE_BUYER_PRIVATE_KEY: key }), privateKeyToAccount(key).address);
  assert.equal(configuredBaseBuyerAddress({}), null);
  assert.equal(configuredBaseBuyerAddress({ AGENT_BASE_BUYER_PRIVATE_KEY: "0x1234" }), null);
  assert.equal(configuredBaseBuyerAddress({ AGENT_BASE_BUYER_PRIVATE_KEY: key, AGENT_JOB_BASE: "off" }), privateKeyToAccount(key).address);
  assert.equal(configuredBaseBuyerAddress({ AGENT_BASE_BUYER_PRIVATE_KEY: `0x${"00".repeat(32)}` }), null);
});
