// v1.5.0 regressions for the Base side of /ledger:
// - an RPC error part way through a read must never skip the entries of the
//   windows already scanned (before, scannedTo moved ahead of the entries);
// - a range a public node refuses is split and retried;
// - the in-process refresh keeps the ledger current without page views.
// Fake chain reader, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, TEST_PAY_TO } from "./helpers.js";
setTestEnv("mainnet");
const { baseLedgerEntries, resetBaseLedger, BASE_LEDGER_FROM_BLOCK, MIN_LOG_WINDOW } = await import("../src/base-ledger.js");
const { LastGoodStore } = await import("../src/ledger-resilience.js");
const { startLedgerRefresh, ledgerRefreshConfig } = await import("../src/ledger.js");

const BUYER = "0x1111111111111111111111111111111111111111" as const;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;
const F = BASE_LEDGER_FROM_BLOCK;

function chain(head: bigint, failWhen: (from: bigint, to: bigint) => boolean) {
  const logs = [
    { from: BUYER, to: TEST_PAY_TO, value: 10_000n, tx: tx(1), logIndex: 0, block: F + 10n },
    { from: BUYER, to: TEST_PAY_TO, value: 10_000n, tx: tx(2), logIndex: 0, block: F + 60_000n },
    { from: BUYER, to: TEST_PAY_TO, value: 30_000n, tx: tx(3), logIndex: 0, block: F + 140_000n },
  ];
  const calls: [bigint, bigint][] = [];
  return {
    calls,
    r: {
      blockNumber: async () => head,
      transfers: async ({ from, to, fromBlock, toBlock }: any) => {
        calls.push([fromBlock, toBlock]);
        if (failWhen(fromBlock, toBlock)) throw new Error("rpc refused");
        return logs.filter((l) => l.block >= fromBlock && l.block <= toBlock && (!from || l.from === from) && (!to || l.to === to));
      },
      isAuthorizationTransfer: async () => true,
      blockTime: async (b: bigint) => 1_797_000_000 + Number(b - F),
      balances: async () => ({ ETH: "0", USDC: "0" }),
    },
  };
}

test("Base ledger: an error part way keeps every finished window and loses no entry", async () => {
  resetBaseLedger(new LastGoodStore({ file: null, seed: null }));
  // Every range touching block F+120_000 and beyond fails on the first read.
  const first = chain(F + 150_000n, (_a, b) => b >= F + 120_000n);
  const out1 = (await baseLedgerEntries({ reader: first.r as any, wallet: TEST_PAY_TO as any, now: 0 }))!;
  assert.equal(out1.complete, false);
  assert.deepEqual(out1.entries.map((e) => e.tx).sort(), [tx(1), tx(2)]);
  // Next read, the node works again: it resumes and finds the third sale,
  // and the first two are still there (nothing skipped, nothing doubled).
  const second = chain(F + 150_000n, () => false);
  const out2 = (await baseLedgerEntries({ reader: second.r as any, wallet: TEST_PAY_TO as any, now: 10 * 60_000 }))!;
  assert.equal(out2.complete, true);
  assert.deepEqual(out2.entries.map((e) => e.tx).sort(), [tx(1), tx(2), tx(3)]);
  assert.ok(second.calls[0][0] > F + 100_000n, "resumes after the last committed window");
});

test("Base ledger: a refused wide range is split down and still read", async () => {
  resetBaseLedger(new LastGoodStore({ file: null, seed: null }));
  const c = chain(F + 100_000n, (a, b) => b - a + 1n > 20_000n);
  const out = (await baseLedgerEntries({ reader: c.r as any, wallet: TEST_PAY_TO as any, now: 0 }))!;
  assert.equal(out.complete, true);
  assert.deepEqual(out.entries.map((e) => e.tx).sort(), [tx(1), tx(2)]);
  assert.ok(c.calls.some(([a, b]) => b - a + 1n === 12_500n), "50k refused, 25k refused, 12.5k read");
  assert.ok(MIN_LOG_WINDOW <= 12_500n);
});

test("Base ledger: a read that finishes no window throws instead of claiming fresh data", async () => {
  resetBaseLedger(new LastGoodStore({ file: null, seed: null }));
  const c = chain(F + 100_000n, () => true);
  const out = await baseLedgerEntries({ reader: c.r as any, wallet: TEST_PAY_TO as any, now: 0 });
  assert.equal(out, null); // nothing read before, nothing kept: null as before
});

test("ledger refresh: on by default every 5 minutes, off with LEDGER_REFRESH=off, timer unref'd", async () => {
  assert.equal(ledgerRefreshConfig({})?.intervalMs, 5 * 60_000);
  assert.equal(ledgerRefreshConfig({ LEDGER_REFRESH: "off" }), undefined);
  assert.equal(ledgerRefreshConfig({ LEDGER_REFRESH_MINUTES: "0.1" })?.intervalMs, 60_000);
  let ticks = 0;
  let fn: (() => void) | null = null;
  let unref = false;
  const h = startLedgerRefresh(ledgerRefreshConfig({})!, {
    read: async () => { ticks++; return null; },
    setInterval: ((f: () => void) => { fn = f; return { unref: () => { unref = true; } } as any; }) as any,
    clearInterval: (() => {}) as any,
  });
  assert.ok(h && unref);
  fn!();
  fn!();
  await new Promise((r) => setImmediate(r));
  assert.equal(ticks, 1, "never stacks a refresh behind a running one");
  h!.stop();
});
