// /verify across chains and the commit tx lookup on fast chains.
//
// Live 2026-12-19, /verify?day=2026-12-18: Base held the matching hash, Celo
// had no commit, and the response's only top-level verdict was the Celo
// `match: false`. The original fields keep their Celo meaning; `verified`,
// matchedChains, missingChains and mismatchedChains are added.
//
// Base txs for 2026-12-17/18 also showed tx: null. Base blocks are about
// 0.2 s, not the 2 s the lookup assumed, so its day-start estimate was days
// off and the scan never reached the commit. The lookup now measures the
// chain's block time and searches only the window a commit can be in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
process.env.COMMIT_BASE_CONTRACT = "0x1111111111111111111111111111111111111111";
process.env.COMMIT_BASE_DEPLOY_BLOCK = "40000000";
process.env.COMMIT_BASE_SENDER = "0x2222222222222222222222222222222222222222";
const C = await import("../src/commit.js");

const DAY = "2026-12-18";
const TAKEN = Date.parse("2026-12-18T12:28:45.316Z");
const snapshot = {
  version: 1, day: DAY, takenAt: new Date(TAKEN).toISOString(), timeSource: "server", model: "station-blend-gauss-v2",
  markets: [{ marketId: "m", city: "London", date: "2026-12-19", unit: "C", closesAt: "2026-12-20T00:00:00.000Z", leadHours: 35, observedHigh: null, outcomes: [{ label: "11°C", agent: 0.4, market: 0.35, yesPrice: 0.35 }] }],
  predictionsHash: "sha256:abc", disclaimer: "d",
};
const HASH = C.snapshotCommitHash(snapshot);
const OTHER = ("0x" + "12".repeat(32)) as `0x${string}`;
const fetchOk = async () => new Response(JSON.stringify(snapshot), { status: 200 });
const at = (hash: `0x${string}`) => async () => ({ day: DAY, hash, tx: "0x" + "ab".repeat(32), celoscan: null });

test("verified is true when any configured chain matches; per-chain lists say which", async () => {
  const v: any = await C.verifyDay(DAY, { fetch: fetchOk as any, readOnchain: async () => null, baseRead: at(HASH) });
  assert.equal(v.verified, true);
  assert.deepEqual(v.matchedChains, ["base"]);
  assert.deepEqual(v.missingChains, ["celo"]);
  assert.deepEqual(v.mismatchedChains, []);
  // Original Celo fields unchanged in meaning.
  assert.equal(v.match, false);
  assert.equal(v.onchainHash, null);
  assert.equal(v.chains[0].match, true);
  assert.match(v.legacyFields, /Celo/);
});

test("verified is false when no chain matches; a different hash is a mismatch, not missing", async () => {
  const v: any = await C.verifyDay(DAY, { fetch: fetchOk as any, readOnchain: at(OTHER), baseRead: async () => null });
  assert.equal(v.verified, false);
  assert.deepEqual(v.matchedChains, []);
  assert.deepEqual(v.mismatchedChains, ["celo"]);
  assert.deepEqual(v.missingChains, ["base"]);
  const both: any = await C.verifyDay(DAY, { fetch: fetchOk as any, readOnchain: at(HASH), baseRead: at(HASH) });
  assert.equal(both.verified, true);
  assert.equal(both.match, true);
  assert.deepEqual(both.matchedChains, ["base", "celo"]);
  const noSnap: any = await C.verifyDay(DAY, { fetch: (async () => new Response("no", { status: 404 })) as any, readOnchain: at(HASH), baseRead: at(HASH) });
  assert.equal(noSnap.verified, false, "no snapshot, nothing to verify");
});

test("commitWindow: takenAt - 10 min to takenAt + 2 h 10 min; noon-to-02:30 without takenAt", () => {
  assert.deepEqual(C.commitWindow(DAY, snapshot), { fromMs: TAKEN - 600_000, toMs: TAKEN + 130 * 60_000 });
  const w = C.commitWindow(DAY, null);
  assert.equal(new Date(w.fromMs).toISOString(), "2026-12-18T11:50:00.000Z");
  assert.equal(new Date(w.toMs).toISOString(), "2026-12-19T02:30:00.000Z");
});

// A chain with 0.2 s blocks whose head is 21 hours after the commit.
function fastChain(commitBlock: bigint, head: bigint, headTs: number) {
  const calls: [bigint, bigint][] = [];
  const chain = {
    getBlockNumber: async () => head,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: BigInt(Math.round(headTs - Number(head - blockNumber) * 0.2)) }),
    getLogs: async (a: any) => {
      calls.push([a.fromBlock, a.toBlock]);
      return a.fromBlock <= commitBlock && commitBlock <= a.toBlock ? [{ args: { day: DAY }, transactionHash: "0x" + "cd".repeat(32) }] : [];
    },
    readContract: async () => HASH,
  };
  return { chain, calls };
}

test("Base-like 0.2 s blocks: the windowed lookup finds a commit made yesterday in a few calls", async () => {
  const headTs = Math.floor(Date.parse("2026-12-19T09:45:00Z") / 1000);
  const head = 72_416_746n;
  const commitTs = Math.floor((TAKEN + 5 * 60_000) / 1000); // committed 5 minutes after the snapshot
  const commitBlock = head - BigInt(Math.round((headTs - commitTs) / 0.2));
  const { chain, calls } = fastChain(commitBlock, head, headTs);
  const deps = { deployBlock: 70_389_421n, logWindow: 2000n, blockSeconds: 2, window: C.commitWindow(DAY, snapshot) };
  assert.equal(await C.findCommitTx(DAY, "0x2222222222222222222222222222222222222222", chain as any, deps), "0x" + "cd".repeat(32));
  assert.ok(calls.length <= 25, `${calls.length} log calls`);
  assert.ok(calls.every(([f, t]) => t - f < 2000n));
  // The block-time measurement is what makes it work: the old fixed 2 s
  // estimate (no measurement possible) misses it, which is the bug seen live.
  const blind = { ...chain, getBlock: async () => ({ timestamp: BigInt(headTs) }) };
  const r = await C.findCommitTx(DAY, "0x2222222222222222222222222222222222222222", blind as any, { ...deps, window: undefined });
  assert.equal(r, null);
});

test("measuredBlockSeconds: rate from the chain, null when flat or implausible", async () => {
  const { chain } = fastChain(0n, 1_000_000n, 2_000_000_000);
  const rate = await C.measuredBlockSeconds(chain as any, 1_000_000n, 2_000_000_000n, 0n);
  assert.ok(rate !== null && Math.abs(rate - 0.2) < 0.01, String(rate));
  assert.equal(await C.measuredBlockSeconds({ ...chain, getBlock: async () => ({ timestamp: 5n }) } as any, 1_000_000n, 5n, 0n), null);
  assert.equal(await C.measuredBlockSeconds(chain as any, 1_000_050n, 2_000_000_000n, 1_000_000n), null, "too few blocks to measure");
});

test("/status commit view: per-chain result with a URL-free error; null when the job is off", () => {
  C.setCommitJobStateForTest(null);
  assert.equal(C.commitJobStatus(), null);
  C.setCommitJobStateForTest({ celo: true, base: true }, {
    base: { status: "committed", day: DAY, hash: HASH, tx: "0x" + "ab".repeat(32) },
    celo: { status: "failed", day: DAY, error: "HTTP request failed. URL: https://celo-mainnet.example.com/v1/SECRETKEY123?x=1 Details: fee exceeds session limit" },
  }, "2026-12-18T13:00:00.000Z");
  const s = C.commitJobStatus()!;
  assert.equal(s.base!.status, "committed");
  assert.equal(s.celo!.status, "failed");
  assert.ok(!/SECRETKEY123/.test(JSON.stringify(s)), "no URL path or key");
  // Exact string (not a substring or regex on a URL): the host is kept, its path and query cut.
  assert.equal(s.celo!.error, "HTTP request failed. URL: https://celo-mainnet.example.com/… Details: fee exceeds session limit");
  assert.equal(s.celo!.at, "2026-12-18T13:00:00.000Z");
  C.setCommitJobStateForTest(null);
});

test("publicError keeps 32-byte hashes and addresses, cuts URLs and longer hex", () => {
  const tx = "0x" + "ab".repeat(32);
  assert.equal(C.publicError(`tx ${tx} failed`), `tx ${tx} failed`);
  assert.equal(C.publicError("calldata 0x" + "00".repeat(100)), "calldata 0x00000000…");
  assert.equal(C.publicError("see http://rpc.example.org/key/abc"), "see https://rpc.example.org/…");
  assert.ok(C.publicError("x".repeat(500)).length <= 200);
});
