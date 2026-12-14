// Base daily commit (COMMIT_ONCHAIN_BASE, default off): same hash and
// rules as Celo, Base first in /verify, one chain's failure never blocks
// the other, log search starts at the deploy block.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
process.env.COMMIT_BASE_CONTRACT = "0x1111111111111111111111111111111111111111";
process.env.COMMIT_BASE_DEPLOY_BLOCK = "40000000";
process.env.COMMIT_BASE_SENDER = "0x2222222222222222222222222222222222222222";
const { commitDayAllChains, commitSnapshotDayBase, verifyDay, snapshotCommitHash, resetCommitCache, findCommitTx, basescanTx, commitJobIdle, sendBaseCommitTx, baseCommitDeps } =
  await import("../src/commit.js");
const { baseCommitEnabled } = await import("../src/config.js");
const { sessionPermissions } = await import("../src/agent-session.js");

const DAY = "2026-12-13";
const snapshot = {
  version: 1, day: DAY, takenAt: "2026-12-13T12:07:00.000Z", timeSource: "server",
  model: "station-blend-gauss-v1",
  markets: [{ marketId: "m", city: "London", date: "2026-12-14", unit: "C", closesAt: "2026-12-15T00:00:00.000Z", leadHours: 36, observedHigh: null, outcomes: [{ label: "11°C", agent: 0.4, market: 0.35, yesPrice: 0.35 }] }],
  predictionsHash: "sha256:abc", disclaimer: "not financial advice",
};
const NOW = Date.parse("2026-12-13T13:00:00.000Z");
const HASH = snapshotCommitHash(snapshot);
const fetchOk = async () => new Response(JSON.stringify(snapshot), { status: 200 });
const ZERO = "0x" + "0".repeat(64);

// Fake chain whose commits() returns HASH once `state.sent` is set.
function fakeChain(state: { sent: boolean }) {
  return {
    readContract: async () => (state.sent ? HASH : ZERO),
    getLogs: async () => [{ args: { day: DAY }, transactionHash: "0x" + "ef".repeat(32) }],
    getBlockNumber: async () => 40001000n,
    getBlock: async () => ({ timestamp: BigInt(Math.floor(NOW / 1000)) }),
  };
}

test("flag off by default even with contract configured; on only with the flag", () => {
  assert.equal(baseCommitEnabled({} as any), false);
  assert.equal(baseCommitEnabled({ COMMIT_ONCHAIN_BASE: "true" } as any), true);
  // The Altana session grant is untouched by the Base flag: Base commits
  // use a dedicated signer, so permissions are identical on and off.
  assert.deepEqual(sessionPermissions({ COMMIT_ONCHAIN_BASE: "true" } as any), sessionPermissions({} as any));
});

test("Base commit sends the same hash, explorer link is Basescan", async () => {
  resetCommitCache();
  const state = { sent: false };
  const sent: [string, string][] = [];
  const r = await commitSnapshotDayBase(DAY, null, {
    fetch: fetchOk as any, now: () => NOW, chain: fakeChain(state) as any,
    sendCommitBase: async (day, hash) => { sent.push([day, hash]); state.sent = true; return "0x" + "ef".repeat(32); },
  });
  assert.equal(r.status, "committed");
  assert.deepEqual(sent, [[DAY, HASH]]);
  assert.equal(r.celoscan, basescanTx("0x" + "ef".repeat(32)));
});

test("late Base commit is refused, nothing sent", async () => {
  resetCommitCache();
  const state = { sent: false };
  let sends = 0;
  const r = await commitSnapshotDayBase(DAY, null, {
    fetch: fetchOk as any, now: () => NOW + 3 * 3600_000, chain: fakeChain(state) as any,
    sendCommitBase: async () => { sends++; return "0x" + "ef".repeat(32); },
  });
  assert.equal(r.status, "too-late");
  assert.equal(sends, 0);
});

test("one chain failing never blocks the other, either way round", async () => {
  for (const failing of ["base", "celo"] as const) {
    resetCommitCache();
    const baseState = { sent: false };
    const celoState = { sent: false };
    // Both chains share the injected chain mock in this test harness, so
    // drive reads through readOnchain/baseRead and sends separately.
    const r = await commitDayAllChains(DAY, null, { celo: true, base: true }, {
      fetch: fetchOk as any, now: () => NOW,
      chain: fakeChain(baseState) as any,
      readOnchain: async () => (celoState.sent ? { day: DAY, hash: HASH, tx: "0x" + "ab".repeat(32), celoscan: "x" } : null),
      sendCommit: async () => {
        if (failing === "celo") throw new Error("celo relay down");
        celoState.sent = true; return "0x" + "ab".repeat(32);
      },
      sendCommitBase: async () => {
        if (failing === "base") throw new Error("base relay down");
        baseState.sent = true; return "0x" + "ef".repeat(32);
      },
    });
    assert.equal(r[failing]?.status, "failed", failing);
    const other = failing === "base" ? "celo" : "base";
    assert.equal(r[other]?.status, "committed", `${other} must commit while ${failing} fails`);
  }
});

test("/verify returns Base first, Celo second, top-level Celo fields unchanged", async () => {
  const v: any = await verifyDay(DAY, {
    fetch: fetchOk as any,
    readOnchain: async () => ({ day: DAY, hash: HASH, tx: "0x" + "ab".repeat(32), celoscan: "https://celoscan.io/tx/x" }),
    baseRead: async () => ({ day: DAY, hash: HASH, tx: "0x" + "ef".repeat(32), celoscan: basescanTx("0x" + "ef".repeat(32)) }),
  });
  assert.deepEqual(v.chains.map((c: any) => c.chain), ["base", "celo"]);
  assert.equal(v.chains[0].match, true);
  assert.match(v.chains[0].explorer, /^https:\/\/basescan\.org\/tx\//);
  assert.equal(v.chains[1].match, true);
  assert.equal(v.onchainHash, HASH);
  assert.equal(v.match, true);
  assert.equal(v.celoscan, "https://celoscan.io/tx/x");
  assert.equal(v.recomputedHash, HASH);
});

test("/verify with Base not committed yet: Base entry nulls, Celo still matches", async () => {
  const v: any = await verifyDay(DAY, {
    fetch: fetchOk as any,
    readOnchain: async () => ({ day: DAY, hash: HASH, tx: "0x" + "ab".repeat(32), celoscan: "https://celoscan.io/tx/x" }),
    baseRead: async () => null,
  });
  assert.equal(v.chains[0].hash, null);
  assert.equal(v.chains[0].match, false);
  assert.equal(v.match, true);
});

test("log search starts at the deploy block, never block 0", async () => {
  const ranges: [bigint, bigint][] = [];
  const chain = {
    getBlockNumber: async () => 40001000n,
    getBlock: async () => ({ timestamp: BigInt(Math.floor(NOW / 1000)) }),
    getLogs: async (a: any) => { ranges.push([a.fromBlock, a.toBlock]); return []; },
    readContract: async () => ZERO,
  };
  await findCommitTx(DAY, "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51", chain as any, {
    contract: "0x1111111111111111111111111111111111111111", deployBlock: 40000000n, logWindow: 10000n, blockSeconds: 2,
  });
  assert.ok(ranges.length > 0);
  assert.ok(ranges.every(([from]) => from >= 40000000n));
});

test("job idle only when every enabled chain is terminal for the day", () => {
  const done = { status: "committed", day: DAY } as any;
  const failed = { status: "failed", day: DAY } as any;
  assert.equal(commitJobIdle(DAY, { celo: true, base: true }, { celo: done, base: done }), true);
  assert.equal(commitJobIdle(DAY, { celo: true, base: true }, { celo: done, base: failed }), false);
  assert.equal(commitJobIdle(DAY, { celo: true, base: true }, { celo: failed, base: done }), false);
  assert.equal(commitJobIdle(DAY, { celo: false, base: true }, { base: done }), true);
  assert.equal(commitJobIdle(DAY, { celo: true, base: true }, { celo: done }), false);
});

test("Base sender refuses a missing or mismatched signer key before any network call", async () => {
  await assert.rejects(sendBaseCommitTx(DAY, HASH, {} as any), /not configured/);
  const { generatePrivateKey } = await import("viem/accounts");
  await assert.rejects(
    sendBaseCommitTx(DAY, HASH, { COMMIT_BASE_SIGNER_PRIVATE_KEY: generatePrivateKey() } as any),
    /does not match/,
  );
});

test("receipt timeout but hash landed: committed from re-read, no resend", async () => {
  resetCommitCache();
  const state = { sent: false };
  let sends = 0;
  const r = await commitSnapshotDayBase(DAY, null, {
    fetch: fetchOk as any, now: () => NOW, chain: fakeChain(state) as any,
    sendCommitBase: async () => { sends++; state.sent = true; throw new Error("receipt timeout"); },
  });
  assert.equal(r.status, "committed");
  assert.equal(sends, 1);
  assert.equal(r.hash, HASH);
});

test("baseCommitDeps unconfigured when sender missing, no pay-to fallback", () => {
  assert.equal(baseCommitDeps({}, null), null);
  const bd = baseCommitDeps({}, "0x2222222222222222222222222222222222222222");
  assert.equal(bd?.wallet, "0x2222222222222222222222222222222222222222");
});
