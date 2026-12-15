// Buyer-side delivery checks: the daily block-number purchase, briefings bought
// through the MCP tool, and how results show in /ledger and /status. Offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { checkBlockNumberResponse, checkBriefing, recordDelivery, deliveryFor, deliveryCounts, resetDeliveries, MAX_DATA_AGE_MS } = await import("../src/delivery.js");
const { checkDelivery } = await import("../src/agent-job.js");
const { withDeliveries, summarize } = await import("../src/ledger.js");
const { landingHtml } = await import("../src/landing.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const HEAD = 84_660_000n;
// A fake Celo with one block a second, head mined at NOW.
const blockTime = async (n: bigint) => (n > HEAD ? null : Math.floor(NOW / 1000) - Number(HEAD - n));
const rpc = (result: unknown, extra: object = {}) => ({ jsonrpc: "2.0", id: 1, result, ...extra });
const hex = (n: bigint) => "0x" + n.toString(16);

test("block number purchase: a recent existing block passes", async () => {
  const r = await checkBlockNumberResponse(rpc(hex(HEAD - 30n)), { blockTime, now: NOW });
  assert.equal(r.status, "ok");
  assert.equal(r.block, Number(HEAD - 30n));
});

test("block number purchase: wrong shape, RPC error, missing block and stale block fail with a reason", async () => {
  const cases: [unknown, RegExp][] = [
    [null, /not a JSON object/],
    ["0x10", /not a JSON object/],
    [{ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "upstream down" } }, /JSON-RPC error: upstream down/],
    [rpc(12345), /not a JSON-RPC block number/],
    [rpc("latest"), /not a JSON-RPC block number/],
    [{ result: hex(HEAD) }, /not a JSON-RPC block number/],
    [rpc(hex(HEAD + 1000n)), /does not exist on Celo/],
    [rpc(hex(HEAD - BigInt(MAX_DATA_AGE_MS / 1000) - 60n)), /older than 3 hours/],
  ];
  for (const [body, why] of cases) {
    const r = await checkBlockNumberResponse(body, { blockTime, now: NOW });
    assert.equal(r.status, "failed", JSON.stringify(body));
    assert.match(r.reason!, why);
  }
});

test("block number purchase: a Celo read error is unchecked, not failed, and checkDelivery never throws", async () => {
  const down = async () => {
    throw new Error("rpc timeout");
  };
  const r = await checkBlockNumberResponse(rpc(hex(HEAD)), { blockTime: down, now: NOW });
  assert.equal(r.status, "unchecked");
  const viaJob = await checkDelivery(rpc(hex(HEAD)), down);
  assert.equal(viaJob.status, "unchecked");
  assert.equal((await checkDelivery("not json", blockTime)).status, "failed");
});

const brief = (o: object = {}) => ({ city: "NYC", unit: "F", generatedAt: new Date(NOW - 60_000).toISOString(), currentTemp: 41, todayMax: 45, todayMin: 33, tomorrowMax: 47, tomorrowMin: 35, ...o });

test("briefing: a fresh briefing for the right city passes, case-insensitively", () => {
  assert.equal(checkBriefing(brief(), "NYC", { now: NOW }).status, "ok");
  assert.equal(checkBriefing(brief(), "nyc", { now: NOW }).status, "ok");
  assert.equal(checkBriefing(brief({ city: "London", unit: "C" }), "London", { now: NOW }).status, "ok");
});

test("briefing: wrong city, wrong unit, bad numbers, no temperatures, stale or future timestamps fail", () => {
  const cases: [unknown, RegExp][] = [
    [[], /not a JSON object/],
    [brief({ city: undefined }), /no city/],
    [brief({ city: "Boston" }), /asked for NYC, got Boston/],
    [brief({ unit: "C" }), /unit is C, expected F/],
    [brief({ todayMax: "45" }), /todayMax is not a number/],
    [{ city: "NYC", unit: "F", generatedAt: new Date(NOW).toISOString() }, /no temperatures/],
    [brief({ generatedAt: "yesterday-ish" }), /no generatedAt/],
    [brief({ generatedAt: new Date(NOW - 4 * 3600_000).toISOString() }), /older than 3 hours/],
    [brief({ generatedAt: new Date(NOW + 3600_000).toISOString() }), /in the future/],
  ];
  for (const [body, why] of cases) {
    const r = checkBriefing(body, "NYC", { now: NOW });
    assert.equal(r.status, "failed", JSON.stringify(body));
    assert.match(r.reason!, why);
  }
});

test("results are recorded per purchase and counted for /status", () => {
  resetDeliveries();
  assert.deepEqual({ ...deliveryCounts(), note: undefined }, { checked: 0, ok: 0, failed: 0, unchecked: 0, note: undefined });
  recordDelivery("0xAA", { status: "ok", checkedAt: "" });
  recordDelivery("0xbb", { status: "failed", reason: "stale", checkedAt: "" });
  assert.equal(deliveryFor("0xaa")!.status, "ok");
  const c = deliveryCounts();
  assert.deepEqual([c.checked, c.ok, c.failed], [2, 1, 1]);
  resetDeliveries();
});

test("/ledger shows delivery on purchases only, unchecked when there is no record", () => {
  const entry = (kind: "sale" | "purchase", tx: string) => ({ kind, token: "USDT" as const, amount: "0.01", counterparty: TEST_PAY_TO as any, via: "x402" as const, tx, block: 1, at: "2026-12-06T06:00:00Z" });
  const l = summarize([entry("purchase", "0x01"), entry("purchase", "0x02"), entry("sale", "0x03")], TEST_PAY_TO as any);
  const records: Record<string, any> = { "0x01": { status: "failed", reason: "data is older than 3 hours", checkedAt: "" } };
  const out = withDeliveries(l, (tx) => records[tx])!;
  assert.deepEqual(out.entries[0].delivery, { status: "failed", reason: "data is older than 3 hours" });
  assert.equal(out.entries[1].delivery!.status, "unchecked");
  assert.equal(out.entries[2].delivery, undefined);
  assert.equal(withDeliveries(null), null);

  const html = landingHtml({ network: "eip155:42220", payTo: TEST_PAY_TO, cities: ["NYC"], mainnet: true, baseUrl: "https://example.org", ledger: out } as any);
  assert.doesNotMatch(html, /Delivery: failed \(data is older than 3 hours\)/);
});

test("/status delivery counts render on the landing page, and old status objects without them still render", () => {
  const base = { network: "eip155:42220", payTo: TEST_PAY_TO, cities: ["NYC"], mainnet: true, baseUrl: "https://example.org" };
  const st = { checkedAt: "", wallet: TEST_PAY_TO, balances: { CELO: "1", USDT: "1", USDC: "0" }, identity: null, reputation: null, session: null, lastJob: null };
  const withCounts = landingHtml({ ...base, status: { ...st, deliveries: { checked: 3, ok: 2, failed: 1, unchecked: 0, note: "" } } as any });
  assert.doesNotMatch(withCounts, /2 of 3 purchases delivered what was paid for, 1 failed the check/);
  const withJob = landingHtml({ ...base, status: { ...st, lastJob: { date: "2026-12-06", status: "paid", at: "", amount: "0.01 USDT", seller: "x", delivery: { status: "ok", checkedAt: "" } } } as any });
  assert.doesNotMatch(withJob, /Delivery check: ok/);
  assert.doesNotMatch(landingHtml({ ...base, status: st as any }), /Live agent status/);
});

// Regression (audit): on 2026-12-13 the live job paid in block 85245171 and the
// seller answered block 85245172, which Forno did not have yet, so the delivery
// was recorded as "block does not exist on Celo" although the block exists.
test("block number purchase: a block just ahead of our node is looked up again before failing", async () => {
  let head = HEAD;
  const lagging = async (n: bigint) => (n > head ? null : Math.floor(NOW / 1000) - Number(head - n));
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    head += 2n; // our node catches up while we wait
  };
  const r = await checkDelivery(rpc(hex(HEAD + 1n)), lagging, { retryDelaysMs: [10, 20, 30], sleep, now: NOW });
  assert.equal(r.status, "ok");
  assert.deepEqual(waits, [10]);
  // A block that never shows up still fails, after every retry.
  const never = await checkDelivery(rpc(hex(HEAD + 1000n)), blockTime, { retryDelaysMs: [1, 1, 1], sleep: async () => {}, now: NOW });
  assert.equal(never.status, "failed");
  assert.match(never.reason!, /does not exist on Celo/);
});
