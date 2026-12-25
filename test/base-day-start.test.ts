// The "already paid on Base today" check: day start found by block
// timestamps (not an assumed block time) and the durable paid-day guard.
// Regression for 2026-12-24: Base blocks went from 2 s to ~0.2 s, the old
// fixed lookback covered ~1.5 h, and a restart at 21:18 UTC paid the seller
// again after the 06:02 UTC purchase. All offline, nothing is paid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address } from "viem";
import { setTestEnv, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { utcDayStartBlock, paidTodayBase } = await import("../src/base-buy.js");
const { runDailyJob, DATA_SELLER_PAY_TO } = await import("../src/agent-job.js");
const { loadAgentSession } = await import("../src/agent-session.js");
const { fileDayGuard, paidOnFromHistory, dataBranchPaidOn } = await import("../src/paid-guard.js");

const DAY = "2026-12-24";
const dayStart = BigInt(Date.parse(`${DAY}T00:00:00Z`) / 1000);
const tsAt = (hhmm: string) => BigInt(Date.parse(`${DAY}T${hhmm}:00Z`) / 1000);

// A chain whose blocks are `msPerBlock` apart (optionally a slower rate
// before `switchBlock`), head at `headTs`. Transfers are returned only when
// their block is inside the queried range, as a real node does.
function fakeChain(o: { head: bigint; headTs: bigint; msPerBlock: number; slowMs?: number; switchBlock?: bigint; transfers?: { tx: `0x${string}`; block: bigint }[]; failTime?: boolean }) {
  const reads = { blockTime: 0, ranges: [] as [bigint, bigint][] };
  const tsOf = (b: bigint): bigint => {
    if (o.switchBlock !== undefined && b < o.switchBlock) {
      const atSwitch = tsOf(o.switchBlock);
      return atSwitch - ((o.switchBlock - b) * BigInt(o.slowMs!)) / 1000n;
    }
    return o.headTs - ((o.head - b) * BigInt(o.msPerBlock)) / 1000n;
  };
  return {
    reads,
    tsOf,
    chain: {
      head: async () => ({ number: o.head, timestamp: o.headTs }),
      blockTime: async (b: bigint) => {
        reads.blockTime++;
        if (o.failTime) throw new Error("HTTP request failed. Status: 503");
        return Number(tsOf(b));
      },
      transfers: async (_f: Address, _t: Address, from: bigint, to: bigint) => {
        reads.ranges.push([from, to]);
        return (o.transfers ?? []).filter((t) => t.block >= from && t.block <= to);
      },
      usdcBalance: async () => 0n,
    },
  };
}

const exactStart = (c: ReturnType<typeof fakeChain>, head: bigint) => {
  // brute force near the answer: first block with ts >= dayStart
  let b = head;
  while (b > 0n && c.tsOf(b - 1n) >= dayStart) b--;
  return b;
};

test("day start by timestamp: exact on 0.2 s blocks, 2 s blocks and a mid-history rate change", async () => {
  const head = 74_900_000n;
  for (const o of [
    { msPerBlock: 200 },
    { msPerBlock: 2000 },
    { msPerBlock: 200, slowMs: 2000, switchBlock: head - 100_000n }, // faster only recently
    { msPerBlock: 2000, slowMs: 200, switchBlock: head - 20_000n }, // slower only recently
  ]) {
    for (const hhmm of ["00:00", "00:01", "06:02", "21:18", "23:59"]) {
      const c = fakeChain({ head, headTs: tsAt(hhmm), ...o });
      const got = await utcDayStartBlock(c.chain, { number: head, timestamp: tsAt(hhmm) });
      const want = exactStart(c, head);
      assert.equal(got, want, `${JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? String(v) : v))} at ${hhmm}`);
      assert.ok(c.tsOf(got) >= dayStart);
      if (got > 0n) assert.ok(c.tsOf(got - 1n) < dayStart);
      assert.ok(c.reads.blockTime <= 80, "bounded reads");
    }
  }
});

test("regression 2026-12-24: a restart at 21:18 UTC finds the 06:02 UTC payment on 0.2 s blocks", async () => {
  const head = 74_900_000n;
  const headTs = tsAt("21:18");
  const probe = fakeChain({ head, headTs, msPerBlock: 200 });
  // the block stamped 06:02
  const paidBlock = head - ((headTs - tsAt("06:02")) * 1000n) / 200n;
  assert.equal(probe.tsOf(paidBlock), tsAt("06:02"));
  const c = fakeChain({ head, headTs, msPerBlock: 200, transfers: [{ tx: "0xfaa4", block: paidBlock }] });
  const found = await paidTodayBase(TEST_PAY_TO as Address, DATA_SELLER_PAY_TO, c.chain);
  assert.equal(found?.tx, "0xfaa4");
  assert.equal(found?.block, Number(paidBlock));
  assert.equal(found?.at, `${DAY}T06:02:00.000Z`);
  // The old lookback (secondsToday / 2 blocks) started after 06:02 and missed it.
  const oldFrom = head - BigInt(Math.ceil(Number(headTs % 86400n) / 2) + 60);
  assert.ok(oldFrom > paidBlock, "the old window really missed this payment");
});

test("the scan covers the whole UTC day and nothing from yesterday", async () => {
  const head = 74_900_000n;
  const headTs = tsAt("23:00");
  const base = fakeChain({ head, headTs, msPerBlock: 200 });
  const start = exactStart(base, head);
  const yesterday = fakeChain({ head, headTs, msPerBlock: 200, transfers: [{ tx: "0xold", block: start - 1n }] });
  assert.equal(await paidTodayBase(TEST_PAY_TO as Address, DATA_SELLER_PAY_TO, yesterday.chain), null);
  assert.equal(yesterday.reads.ranges.at(-1)![0], start, "scan stops at the day's first block");
  assert.equal(yesterday.reads.ranges[0][1], head);
  // contiguous windows, no gaps
  for (let i = 1; i < yesterday.reads.ranges.length; i++) assert.equal(yesterday.reads.ranges[i][1], yesterday.reads.ranges[i - 1][0] - 1n);
  const firstBlock = fakeChain({ head, headTs, msPerBlock: 200, transfers: [{ tx: "0xfirst", block: start }] });
  assert.equal((await paidTodayBase(TEST_PAY_TO as Address, DATA_SELLER_PAY_TO, firstBlock.chain))?.tx, "0xfirst");
});

test("fail safe: unreadable block times or a search that does not converge throw (no blind payment)", async () => {
  const head = 74_900_000n;
  const c = fakeChain({ head, headTs: tsAt("12:00"), msPerBlock: 200, failTime: true });
  await assert.rejects(paidTodayBase(TEST_PAY_TO as Address, DATA_SELLER_PAY_TO, c.chain), /503/);
  const slow = fakeChain({ head, headTs: tsAt("12:00"), msPerBlock: 200 });
  await assert.rejects(utcDayStartBlock(slow.chain, { number: head, timestamp: tsAt("12:00") }, { maxReads: 3 }), /did not converge/);
});

// ---- durable guard ----

const session = () => loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: generatePrivateKey(), AGENT_SESSION_EXPIRY: "4102444800" })!;
const buyer = privateKeyToAccount(generatePrivateKey());
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { log, error } = console;
  const realFetch = globalThis.fetch;
  console.log = () => {};
  console.error = () => {};
  globalThis.fetch = (async () => { throw new Error("offline test"); }) as typeof fetch;
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
    globalThis.fetch = realFetch;
  }
};
const deps = (guard: any, calls: { base: number }, chainSaysPaid = false) => ({
  paidToday: async () => ({ tx: "0xcelo", block: 1 }),
  ensureAgentUri: async () => null,
  baseBuyer: buyer,
  paidTodayBase: async () => (chainSaysPaid ? { tx: "0xonchain", block: 5, at: `${DAY}T06:02:00.000Z` } : null),
  baseGuard: guard,
  celoFunded: async () => true,
  baseFunded: async () => true,
  buyCelo: async () => { throw new Error("celo must not be bought"); },
  buyBase: async () => (calls.base++, { tx: "0xnewbase", block: 9, delivery: { status: "ok" as const, checkedAt: `${DAY}T06:02:00.000Z` } }),
  buildBriefings: async () => 0,
});

test("durable guard: after a Base purchase, a restart never pays again that UTC day even if the chain scan misses it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-guard-"));
  try {
    const file = join(dir, "state.json");
    const calls = { base: 0 };
    const r1 = await quiet(() => runDailyJob(session(), () => Date.parse(`${DAY}T06:02:00Z`), deps(fileDayGuard(file), calls)));
    assert.equal(r1.purchases?.find((p) => p.network === "base")?.status, "paid");
    assert.equal(calls.base, 1);
    // "restart": a fresh guard instance reading the same file, chain scan says not paid (the old bug)
    const r2 = await quiet(() => runDailyJob(session(), () => Date.parse(`${DAY}T21:18:00Z`), deps(fileDayGuard(file), calls)));
    const b2 = r2.purchases?.find((p) => p.network === "base");
    assert.equal(b2?.status, "already-paid");
    assert.equal(b2?.tx, "0xnewbase");
    assert.equal(calls.base, 1, "no second payment");
    // the next UTC day pays again (once)
    const r3 = await quiet(() => runDailyJob(session(), () => Date.parse(`2026-12-25T06:02:00Z`), deps(fileDayGuard(file), calls)));
    assert.equal(r3.purchases?.find((p) => p.network === "base")?.status, "paid");
    assert.equal(calls.base, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("durable guard: a payment found on chain is recorded too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-guard-"));
  try {
    const file = join(dir, "state.json");
    const calls = { base: 0 };
    await quiet(() => runDailyJob(session(), () => Date.parse(`${DAY}T10:00:00Z`), deps(fileDayGuard(file), calls, true)));
    assert.equal(calls.base, 0);
    assert.equal((await fileDayGuard(file).paidOn(DAY))?.tx, "0xonchain");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("durable guard: an unreadable record does not block; the chain check still decides and fails safe", async () => {
  const broken = { paidOn: async () => { throw new Error("disk gone"); }, record: () => {} };
  const calls = { base: 0 };
  const r = await quiet(() => runDailyJob(session(), () => Date.parse(`${DAY}T10:00:00Z`), deps(broken, calls, true)));
  assert.equal(r.purchases?.find((p) => p.network === "base")?.status, "already-paid");
  assert.equal(calls.base, 0);
  const failing = { ...deps(null, calls), paidTodayBase: async () => { throw new Error("HTTP request failed. Status: 503"); } };
  const r2 = await quiet(() => runDailyJob(session(), () => Date.parse(`${DAY}T10:00:00Z`), failing));
  assert.equal(r2.purchases?.find((p) => p.network === "base")?.status, "failed");
  assert.equal(calls.base, 0, "chain unreadable -> no payment");
});

test("public job history: today's Base purchase is read from daily-jobs.json; errors never block", async () => {
  const tx = "0xa18dfce7971a0d7944d4e77298893a33815113f4d517d2e8069af6b23f88a087";
  const body = { days: { [DAY]: { job: { purchases: [
    { network: "celo", status: "already-paid", tx: "0x" + "11".repeat(32), block: 1 },
    { network: "base", status: "paid", tx, block: 86246353, at: `${DAY}T21:18:00.000Z` },
  ] } } } };
  assert.equal(paidOnFromHistory(body, DAY)?.tx, tx);
  assert.equal(paidOnFromHistory(body, "2026-12-25"), null);
  assert.equal(paidOnFromHistory({ days: { [DAY]: { job: { purchases: [{ network: "base", status: "failed" }] } } } }, DAY), null);
  assert.equal(paidOnFromHistory(null, DAY), null);
  const ok = (async () => Response.json(body)) as unknown as typeof fetch;
  assert.equal((await dataBranchPaidOn(DAY, "base", { fetch: ok }))?.tx, tx);
  const down = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  assert.equal(await dataBranchPaidOn(DAY, "base", { fetch: down }), null);
  const notFound = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
  assert.equal(await dataBranchPaidOn(DAY, "base", { fetch: notFound }), null);
});
