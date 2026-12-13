import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, toBytes } from "viem";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const {
  canonicalJson, commitSnapshotDay, snapshotCommitHash, verifyDay,
  COMMIT_DEPLOY_BLOCK, findCommitTx, readOnchainCommit, resetCommitCache,
  assertRelayConfirmed, sendCommitTx, commitBackoffMs, createOverlapGuard,
} = await import("../src/commit.js");
const { sessionPermissions } = await import("../src/agent-session.js");
const { COMMIT_CONTRACT } = await import("../src/config.js");

const DAY = "2026-12-13";
const snapshot = {
  version: 1,
  day: DAY,
  takenAt: "2026-12-13T12:07:00.000Z",
  timeSource: "server",
  model: "station-blend-gauss-v1",
  markets: [
    {
      marketId: "highest-temperature-in-london-on-december-14-2026",
      city: "London",
      date: "2026-12-14",
      unit: "C",
      closesAt: "2026-12-15T00:00:00.000Z",
      leadHours: 36,
      observedHigh: null,
      outcomes: [{ label: "11°C", agent: 0.4, market: 0.35, yesPrice: 0.35 }],
    },
  ],
  predictionsHash: "sha256:abc",
  disclaimer: "not financial advice",
};
const NOW = Date.parse("2026-12-13T13:00:00.000Z");

const fetchSnapshotOk = async () => new Response(JSON.stringify(snapshot), { status: 200 });

test("canonicalJson sorts keys at every depth and is order-independent", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [1, { f: 2, e: 3 }], c: 4 } }), '{"a":{"c":4,"d":[1,{"e":3,"f":2}]},"b":1}');
  const shuffled = JSON.parse('{"markets":[],"day":"2026-12-13","version":1}');
  assert.equal(snapshotCommitHash(shuffled), snapshotCommitHash({ version: 1, day: DAY, markets: [] }));
});

test("snapshotCommitHash is keccak256 of the canonical JSON", () => {
  assert.equal(snapshotCommitHash(snapshot), keccak256(toBytes(canonicalJson(snapshot))));
  assert.match(snapshotCommitHash(snapshot), /^0x[0-9a-f]{64}$/);
  // Any edit to a probability changes the hash.
  const edited = structuredClone(snapshot);
  edited.markets[0].outcomes[0].agent = 0.41;
  assert.notEqual(snapshotCommitHash(edited), snapshotCommitHash(snapshot));
});

test("commit sends once with the snapshot hash", async () => {
  const sent: [string, string][] = [];
  const r = await commitSnapshotDay(DAY, null, {
    fetch: fetchSnapshotOk as any,
    now: () => NOW,
    readOnchain: async () => (sent.length ? { day: DAY, hash: snapshotCommitHash(snapshot), tx: "0x" + "ab".repeat(32), celoscan: "x" } : null),
    sendCommit: async (day, hash) => {
      sent.push([day, hash]);
      return "0x" + "ab".repeat(32);
    },
  });
  assert.equal(r.status, "committed");
  assert.deepEqual(sent, [[DAY, snapshotCommitHash(snapshot)]]);
  assert.equal(r.celoscan, `https://celoscan.io/tx/0x${"ab".repeat(32)}`);
});

test("idempotent: an existing on-chain commit is never re-sent", async () => {
  let sends = 0;
  const hash = snapshotCommitHash(snapshot);
  const r = await commitSnapshotDay(DAY, null, {
    fetch: fetchSnapshotOk as any,
    now: () => NOW,
    readOnchain: async () => ({ day: DAY, hash, tx: "0x" + "cd".repeat(32), celoscan: "https://celoscan.io/tx/x" }),
    sendCommit: async () => {
      sends++;
      return "0x00";
    },
  });
  assert.equal(r.status, "already-committed");
  assert.equal(sends, 0);
});

test("failure paths never throw: RPC down, send fails, snapshot missing, all closed", async () => {
  const base = { fetch: fetchSnapshotOk as any, now: () => NOW, readOnchain: async () => null };
  const sendFails = await commitSnapshotDay(DAY, null, {
    ...base,
    sendCommit: async () => {
      throw new Error("insufficient funds for gas");
    },
  });
  assert.equal(sendFails.status, "failed");
  assert.match(sendFails.error!, /insufficient funds/);

  const missing = await commitSnapshotDay(DAY, null, {
    ...base,
    fetch: (async () => new Response("nope", { status: 404 })) as any,
    sendCommit: async () => "0x00",
  });
  assert.equal(missing.status, "no-snapshot");

  const closed = await commitSnapshotDay(DAY, null, {
    ...base,
    now: () => Date.parse("2026-12-16T00:00:00.000Z"),
    sendCommit: async () => "0x00",
  });
  assert.equal(closed.status, "too-late");
});

test("verifyDay recomputes and matches the on-chain hash", async () => {
  const hash = snapshotCommitHash(snapshot);
  const ok = await verifyDay(DAY, {
    fetch: fetchSnapshotOk as any,
    readOnchain: async () => ({ day: DAY, hash, tx: "0x" + "ef".repeat(32), celoscan: "https://celoscan.io/tx/y" }),
  });
  assert.equal(ok.match, true);
  assert.equal(ok.recomputedHash, hash);

  const tampered = await verifyDay(DAY, {
    fetch: fetchSnapshotOk as any,
    readOnchain: async () => ({ day: DAY, hash: ("0x" + "00".repeat(32)) as any, tx: null, celoscan: null }),
  });
  assert.equal(tampered.match, false);

  const none = await verifyDay(DAY, { fetch: fetchSnapshotOk as any, readOnchain: async () => null });
  assert.equal(none.match, false);
  assert.equal(none.onchainHash, null);
});

test("late commit refused: over 2h after snapshot, or any market closed", async () => {
  const base = { fetch: fetchSnapshotOk as any, readOnchain: async () => null, sendCommit: async () => "0x00" };
  const late = await commitSnapshotDay(DAY, null, { ...base, now: () => Date.parse("2026-12-13T14:07:01.000Z") });
  assert.equal(late.status, "too-late");
  const oneClosed = structuredClone(snapshot);
  oneClosed.markets.push({ ...oneClosed.markets[0], marketId: "x", closesAt: "2026-12-13T12:30:00.000Z" });
  const r = await commitSnapshotDay(DAY, null, {
    ...base,
    fetch: (async () => new Response(JSON.stringify(oneClosed), { status: 200 })) as any,
    now: () => NOW,
  });
  assert.equal(r.status, "all-closed");
});

test("sent but on-chain hash mismatch is a failure, not committed", async () => {
  const r = await commitSnapshotDay(DAY, null, {
    fetch: fetchSnapshotOk as any,
    now: () => NOW,
    readOnchain: async () => null, // never lands
    sendCommit: async () => "0x" + "ab".repeat(32),
  });
  assert.equal(r.status, "failed");
  assert.match(r.error!, /does not match/);
});

test("log search: 5000-block windows from max(deploy, day start - 600), stops at hit", async () => {
  const wallet = "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51" as const;
  const dayStart = Date.parse(`${DAY}T00:00:00.000Z`) / 1000;
  // Head 3 days after day start: approx day-start block = latest - 259200.
  const latest = COMMIT_DEPLOY_BLOCK + 300_000n;
  const ranges: [bigint, bigint][] = [];
  const chain = {
    readContract: async () => snapshotCommitHash(snapshot),
    getBlockNumber: async () => latest,
    getBlock: async () => ({ timestamp: BigInt(dayStart + 259_200) }),
    getLogs: async (a: any) => {
      ranges.push([a.fromBlock, a.toBlock]);
      assert.ok(a.toBlock - a.fromBlock < 5000n, "window within Forno limit");
      // Hit in the third window.
      return ranges.length === 3 ? [{ args: { day: DAY }, transactionHash: "0x" + "ef".repeat(32) }] : [];
    },
  };
  const tx = await findCommitTx(DAY, wallet, chain as any);
  assert.equal(tx, "0x" + "ef".repeat(32));
  assert.equal(ranges.length, 3, "stops at first hit");
  const expectedFrom = latest - 259_200n - 600n;
  assert.equal(ranges[0][0], expectedFrom > COMMIT_DEPLOY_BLOCK ? expectedFrom : COMMIT_DEPLOY_BLOCK);
  assert.equal(ranges[0][1] - ranges[0][0], 4999n);
  assert.equal(ranges[1][0], ranges[0][1] + 1n);

  // Day start before deploy: search starts at the deploy block.
  ranges.length = 0;
  const early = { ...chain, getBlock: async () => ({ timestamp: BigInt(dayStart + 86_400) }), getBlockNumber: async () => COMMIT_DEPLOY_BLOCK + 100n,
    getLogs: async (a: any) => { ranges.push([a.fromBlock, a.toBlock]); return []; } };
  assert.equal(await findCommitTx(DAY, wallet, early as any), null);
  assert.equal(ranges[0][0], COMMIT_DEPLOY_BLOCK);
});

test("cache: found-with-tx forever, missing/tx-less only 5 minutes", async () => {
  resetCommitCache();
  let reads = 0;
  let now = NOW;
  const wallet = "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51" as const;
  const dayStart = Date.parse(`${DAY}T00:00:00.000Z`) / 1000;
  const chain = {
    readContract: async () => { reads++; return snapshotCommitHash(snapshot); },
    getBlockNumber: async () => COMMIT_DEPLOY_BLOCK + 100n,
    getBlock: async () => ({ timestamp: BigInt(dayStart + 3600) }),
    getLogs: async () => [{ args: { day: DAY }, transactionHash: "0x" + "ef".repeat(32) }],
  };
  const deps = { chain: chain as any, wallet, now: () => now };
  assert.ok((await readOnchainCommit(DAY, deps))?.tx);
  now += 24 * 3600_000;
  assert.ok((await readOnchainCommit(DAY, deps))?.tx);
  assert.equal(reads, 1, "found commit cached forever");

  resetCommitCache();
  reads = 0;
  const noTx = { ...chain, readContract: async () => { reads++; return snapshotCommitHash(snapshot); }, getLogs: async () => { throw new Error("range too wide"); } };
  assert.equal((await readOnchainCommit(DAY, { ...deps, chain: noTx as any }))?.tx, null);
  now += 6 * 60_000;
  await readOnchainCommit(DAY, { ...deps, chain: noTx as any });
  assert.equal(reads, 2, "tx-less entry expires after 5 minutes");
  resetCommitCache();
});

test("relay status: only CONFIRMED with tx hash counts; native fee + chainId passed", async () => {
  assert.equal(assertRelayConfirmed({ status: "CONFIRMED", transactionHash: "0xabc" }), "0xabc");
  assert.throws(() => assertRelayConfirmed({ status: "FAILED", transactionHash: "0xabc" }), /not confirmed/);
  assert.throws(() => assertRelayConfirmed({ status: "PENDING", transactionHash: "0xabc" }), /not confirmed/);
  assert.throws(() => assertRelayConfirmed({ status: "CONFIRMED" }), /not confirmed/);

  let seen: any;
  const tx = await sendCommitTx({} as any, DAY, snapshotCommitHash(snapshot), async (opts) => {
    seen = opts;
    return { status: "CONFIRMED", transactionHash: "0x" + "ab".repeat(32) };
  });
  assert.equal(tx, "0x" + "ab".repeat(32));
  assert.equal(seen.chainId, 42220);
  assert.equal(seen.feeToken, "0x0000000000000000000000000000000000000000", "native CELO fee");
  await assert.rejects(
    sendCommitTx({} as any, DAY, snapshotCommitHash(snapshot), async () => ({ status: "FAILED", transactionHash: "0x00" })),
    /not confirmed/,
  );
});

test("backoff doubles to a 60m cap; overlap guard skips concurrent runs", async () => {
  assert.equal(commitBackoffMs(0), 5 * 60_000);
  assert.equal(commitBackoffMs(1), 5 * 60_000);
  assert.equal(commitBackoffMs(2), 10 * 60_000);
  assert.equal(commitBackoffMs(3), 20 * 60_000);
  assert.equal(commitBackoffMs(10), 60 * 60_000);

  const guard = createOverlapGuard();
  let release!: () => void;
  const first = guard(() => new Promise<string>((r) => (release = () => r("done"))));
  const second = await guard(async () => "should not run");
  assert.deepEqual(second, { skipped: true });
  release();
  assert.deepEqual(await first, { skipped: false, value: "done" });
  assert.deepEqual(await guard(async () => 1), { skipped: false, value: 1 });
});

test("session permissions include commit contract only behind the flag", () => {
  const off = sessionPermissions({} as any);
  assert.ok(!off.calls.some((c: any) => c.to === COMMIT_CONTRACT));
  const on = sessionPermissions({ COMMIT_ONCHAIN: "true" } as any);
  assert.ok(on.calls.some((c: any) => c.to === COMMIT_CONTRACT));
});

test("canonicalJson is RFC 8785: number forms and non-finite refusal", () => {
  assert.equal(canonicalJson({ a: 1e21, b: -0, c: 0.1, d: 1e-7 }), '{"a":1e+21,"b":0,"c":0.1,"d":1e-7}');
  assert.throws(() => canonicalJson({ a: Number.NaN }), /RFC 8785/);
  assert.throws(() => canonicalJson({ a: Infinity }), /RFC 8785/);
});

test("/verify route and /scoreboard commit reads gated by flag", async () => {
  const { createApp } = await import("../src/app.js");
  const { mockFacilitator } = await import("./helpers.js");
  const { facilitator } = mockFacilitator("eip155:42220");
  const { emptyScoreboard } = await import("../src/scoreboard.js");
  const sb = emptyScoreboard(NOW);
  sb.snapshots.push({ day: DAY, takenAt: snapshot.takenAt, markets: 1, predictionsHash: "x", file: "f" });
  const board = { scoreboard: sb, source: "test", fetchedAt: new Date(NOW).toISOString(), stale: false } as any;
  let commitReads = 0;
  const readCommit = async () => { commitReads++; return { hash: snapshotCommitHash(snapshot), tx: "0x" + "ef".repeat(32), celoscan: "https://celoscan.io/tx/x" }; };
  const verify = async (day: string) => ({ day, match: true });

  const off = createApp({ facilitator, scoreboard: async () => structuredClone(board), commitEnabled: false, readCommit, verify, now: () => NOW });
  const rOff = await off.request("/scoreboard?format=json");
  assert.equal(rOff.status, 200);
  assert.equal(commitReads, 0, "flag off: zero RPC reads on /scoreboard");

  const on = createApp({ facilitator, scoreboard: async () => structuredClone(board), commitEnabled: true, readCommit, verify, now: () => NOW });
  const body: any = await (await on.request("/scoreboard?format=json")).json();
  assert.equal(commitReads, 1);
  assert.equal(body.snapshots[0].commitHash, snapshotCommitHash(snapshot));

  const v: any = await (await on.request(`/verify?day=${DAY}`)).json();
  assert.equal(v.match, true);
  assert.equal(v.day, DAY);
  assert.equal((await on.request("/verify?day=nope")).status, 400);
});
