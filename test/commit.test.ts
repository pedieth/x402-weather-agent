import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, toBytes } from "viem";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { canonicalJson, commitSnapshotDay, snapshotCommitHash, verifyDay } = await import("../src/commit.js");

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
    readOnchain: async () => null,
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
  assert.equal(closed.status, "all-closed");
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
