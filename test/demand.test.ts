// Ledger honesty: every payment is classified, and independent sales are
// counted apart from self-tests, the agent's own scheduled purchases and
// agent-funded payers. Uses the committed seeds (data/ledger-seed.json,
// data/demand-seed.json); offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getAddress } from "viem";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { classifyDemand, readDemandSeed, windowDays } = await import("../src/demand.js");
const { mergeBase, resetLedgerCache } = await import("../src/ledger.js");
const { LastGoodStore } = await import("../src/ledger-resilience.js");
const { ledgerPageHtml } = await import("../src/city-pages.js");

const ledgerSeed = JSON.parse(readFileSync(new URL("../data/ledger-seed.json", import.meta.url), "utf8"));
const celoEntries = ledgerSeed.celo.entries.map((e: any) => ({ ...e, network: "celo" }));
const baseEntries = ledgerSeed.base.entries;
const TEST_BUYER = "0x576099D18f380677E341C1915bcD7d7791e11Ee0";

test("the demand seed is well formed: window, the known test buyer, funding events and coverage", () => {
  const seed = readDemandSeed()!;
  assert.equal(seed.windowDays, 7);
  assert.equal(seed.selfTestAddresses![0].address, TEST_BUYER);
  const f = seed.fundings!.find((x) => x.to.toLowerCase() === TEST_BUYER.toLowerCase())!;
  assert.equal(f.tx, "0xc7367d6ab7ffd4e4e6e2594ab0383970a058dee53b06772625a53d4b2bbf584d");
  assert.equal(f.value, "20000");
  assert.ok(seed.coverage!.celo.ranges[0].toBlock! >= Number(ledgerSeed.celo.scannedTo), "covers the ledger seed");
  assert.equal(windowDays({ LEDGER_FUNDING_WINDOW_DAYS: "3" }, seed), 3);
  assert.equal(windowDays({ LEDGER_FUNDING_WINDOW_DAYS: "nope" }, seed), 7);
});

test("the committed ledger classifies as: scheduled purchases, the test buyer, independent payers", () => {
  const { entries, summary } = classifyDemand([...celoEntries, ...baseEntries], { env: {} });
  const celo = summary.byNetwork.celo;
  assert.equal(celo.ownScheduledJob, 24, "the daily purchases from the data seller");
  assert.equal(celo.selfTest, 1, "the throwaway test buyer funded by fund-buyer.ts");
  assert.equal(celo.agentFunded, 0);
  assert.equal(celo.independent, 5);
  assert.equal(celo.independentFundingChecked, 5);
  assert.equal(summary.byNetwork.base.ownScheduledJob, 14);
  assert.equal(summary.byNetwork.base.independent, 15);
  assert.equal(summary.independent.sales, 20);
  assert.equal(summary.independent.payers, 6);
  const tb = entries.find((e) => e.counterparty === TEST_BUYER)!;
  assert.equal(tb.class, "self-test");
  assert.match(summary.note, /not proof of an unrelated customer/);
});

test("without the test-buyer label the same payer is caught as agent-funded by the on-chain funding", () => {
  const seed = readDemandSeed()!;
  const { entries, summary } = classifyDemand(celoEntries, { env: {}, seed: { ...seed, selfTestAddresses: [] } });
  const tb = entries.find((e) => e.counterparty === TEST_BUYER)!;
  assert.equal(tb.class, "agent-funded");
  assert.match(tb.classReason!, /185 blocks before paying/);
  assert.equal(summary.counts.agentFunded, 1);
});

test("owner addresses and extra self-test wallets from the environment", () => {
  const payer = celoEntries.find((e: any) => e.kind === "sale" && e.counterparty !== TEST_BUYER).counterparty;
  const asOwner = classifyDemand(celoEntries, { env: { LEDGER_OWNER_ADDRESSES: payer } });
  assert.equal(asOwner.summary.byNetwork.celo.independent, 0);
  const asTest = classifyDemand(celoEntries, { env: { LEDGER_SELF_TEST_ADDRESSES: `0x0000000000000000000000000000000000000001, ${payer}` } });
  assert.equal(asTest.summary.byNetwork.celo.selfTest, 6);
});

test("funding recorded by the live scan extends coverage; a payment after it is otherwise unchecked", () => {
  const payer = "0x00000000000000000000000000000000000000b1";
  const late = { kind: "sale", token: "USDC", amount: "0.01", counterparty: payer, via: "x402", network: "celo", tx: "0x" + "1".repeat(64), block: 90_000_000, at: "2027-01-10T00:00:00Z" } as any;
  assert.equal(classifyDemand([late], { env: {} }).entries[0].fundingChecked, false);
  const live = { fundings: [], fromBlock: 86_572_633, scannedTo: 90_000_000 };
  assert.equal(classifyDemand([late], { env: {}, live }).entries[0].fundingChecked, true);
  const funded = { fundings: [{ from: "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51", to: payer, token: "USDT", value: "1", tx: "0x" + "2".repeat(64), block: 89_999_000 }], fromBlock: 86_572_633, scannedTo: 90_000_000 };
  assert.equal(classifyDemand([late], { env: {}, live: funded as any }).entries[0].class, "agent-funded");
});

test("/ledger carries the classification: per entry, totals and the HTML page", () => {
  resetLedgerCache(new LastGoodStore());
  const celo: any = { wallet: ledgerSeed.celo.wallet, checkedAt: "", source: "seed", stale: false, totals: { sales: 6, purchases: 24, earned: "0.06", spent: "0.24", net: "-0.18" }, entries: celoEntries, note: "" };
  const l = mergeBase(celo, { entries: baseEntries, stale: false, complete: true }, null);
  assert.equal(l.demand!.independent.sales, 20);
  assert.ok(l.entries.every((e) => typeof e.class === "string" && typeof e.classReason === "string"));
  const html = ledgerPageHtml({ ledger: l, links: { origin: "https://x" } as any, generatedAt: new Date(0).toISOString() });
  assert.match(html, /Independent demand: 20 sales/);
  assert.match(html, /Who paid/);
});

test("the live Celo scan records funding events, persists them and feeds the classifier", async () => {
  const { getLedger } = await import("../src/ledger.js");
  const { CELO_LEDGER_FROM_BLOCK } = await import("../src/celo-ledger.js");
  const { USDT } = await import("../src/config.js");
  const WALLET = "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51";
  const PAYER = "0x00000000000000000000000000000000000000B1";
  const F = CELO_LEDGER_FROM_BLOCK;
  const t = (n: number) => "0x" + n.toString(16).padStart(64, "0");
  const logs = [
    { token: USDT, from: WALLET, to: PAYER, value: 20000n, tx: t(1), logIndex: 0, block: F + 10n }, // funding
    { token: USDT, from: PAYER, to: WALLET, value: 10000n, tx: t(2), logIndex: 0, block: F + 100n }, // x402 sale
  ];
  const reader: any = {
    source: "fake celo",
    blockNumber: async () => F + 200n,
    transfers: async ({ from, to, fromBlock, toBlock }: any) => logs.filter((l) => l.block >= fromBlock && l.block <= toBlock && (!from || l.from === from) && (!to || l.to === to)),
    classify: async (tx: string) => (tx === t(2) ? "x402" : null),
    blockTime: async (b: bigint) => 1_800_000_000 + Number(b - F),
  };
  const store = new LastGoodStore({ file: null, seed: null });
  resetLedgerCache(store);
  const l = (await getLedger({ celoReader: reader, base: null, store, budgetMs: 5000 }))!;
  const sale = l.entries.find((e) => e.tx === t(2))!;
  assert.equal(sale.class, "agent-funded");
  assert.match(sale.classReason!, /90 blocks before paying/);
  const snap = store.get("celo")!;
  assert.equal(snap.fundings!.length, 1);
  assert.equal(snap.fundings![0].to, getAddress(PAYER));
  assert.equal(snap.fundingsFrom, String(F));
});
