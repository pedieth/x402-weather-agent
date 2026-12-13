// Scoreboard: snapshots, resolution, Brier scoring, totals, the job's
// idempotency on a temp directory, and the server-side reader (offline).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const SB = await import("../src/scoreboard.js");
const { runScoreboardJob, loadSnapshots } = await import("../src/scoreboard-job.js");
const S = await import("../src/signal.js");
const { polymarketEventSlug } = await import("../src/stations.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

const market = (id: string, date: string, agent: number[], mkt: number[], labels = ["A", "B", "C"]): any => ({
  marketId: id,
  city: "NYC",
  date,
  unit: "F",
  closesAt: `${date}T23:59:00.000Z`,
  leadHours: 30,
  observedHigh: null,
  outcomes: labels.map((label, i) => ({ label, agent: agent[i], market: mkt[i], yesPrice: mkt[i] })),
});

test("scoreMarket: Brier for both, probabilities on the result, favourites", () => {
  const m = market("m1", "2026-12-14", [0.2, 0.7, 0.1], [0.6, 0.3, 0.1]);
  const s = SB.scoreMarket(m, { day: "2026-12-13", takenAt: "2026-12-13T12:00:00.000Z" }, "B")!;
  close(s.agentBrier, 0.04 + 0.09 + 0.01);
  close(s.marketBrier, 0.36 + 0.49 + 0.01);
  assert.equal(s.agentProbability, 0.7);
  assert.equal(s.marketProbability, 0.3);
  assert.equal(s.agentFavorite, "B");
  assert.equal(s.marketFavorite, "A");
  assert.equal(s.better, "agent");
  assert.equal(SB.scoreMarket(m, { day: "d", takenAt: "t" }, "Z"), undefined, "unknown winner label");
  const tie = SB.scoreMarket(market("m2", "2026-12-14", [0.5, 0.5, 0], [0.5, 0.5, 0]), { day: "d", takenAt: "t" }, "A")!;
  assert.equal(tie.better, "tie");
});

test("buildScoreboard: totals, per-day means, pending and void markets", () => {
  const snap: any = { version: 1, day: "2026-12-13", takenAt: "2026-12-13T12:00:00.000Z", timeSource: "server", model: "x", predictionsHash: "h", disclaimer: "", markets: [
    market("a", "2026-12-14", [0.2, 0.7, 0.1], [0.6, 0.3, 0.1]),
    market("b", "2026-12-14", [0.9, 0.05, 0.05], [0.5, 0.4, 0.1]),
    market("c", "2026-12-15", [0.3, 0.3, 0.4], [0.3, 0.3, 0.4]),
    market("d", "2026-12-14", [0.3, 0.3, 0.4], [0.3, 0.3, 0.4]),
  ] };
  const res: Record<string, any> = {
    a: { winner: "B", resolvedAt: "x", status: "resolved" },
    b: { winner: "B", resolvedAt: "x", status: "resolved" },
    d: { winner: null, resolvedAt: "x", status: "void" },
  };
  const sb = SB.buildScoreboard([snap], res, Date.parse("2026-12-15T10:00:00Z"));
  assert.equal(sb.totals.markets, 2);
  const a = 0.04 + 0.09 + 0.01, am = 0.36 + 0.49 + 0.01;
  const b = 0.81 + 0.9025 + 0.0025, bm = 0.25 + 0.36 + 0.01;
  close(sb.totals.agentBrier!, Math.round(((a + b) / 2) * 1e4) / 1e4, 1e-4);
  close(sb.totals.marketBrier!, Math.round(((am + bm) / 2) * 1e4) / 1e4, 1e-4);
  assert.equal(sb.totals.agentWins, 1);
  assert.equal(sb.totals.marketWins, 1);
  assert.equal(sb.totals.agentFavoriteHits, 1); // a
  assert.equal(sb.totals.marketFavoriteHits, 0);
  assert.deepEqual(sb.days.map((d) => [d.date, d.markets]), [["2026-12-14", 2]]);
  assert.deepEqual(sb.pending.map((p) => p.marketId), ["c"]);
  assert.match(sb.disclaimer, /Not financial advice/);
  assert.match(sb.disclaimer, /Not affiliated with Polymarket/);
  const y = SB.yesterdayResult(sb, Date.parse("2026-12-15T10:00:00Z"));
  assert.equal(y.date, "2026-12-14");
  assert.equal(y.markets.length, 2);
  assert.ok(y.day);
  const empty = SB.yesterdayResult(sb, Date.parse("2026-12-20T10:00:00Z"));
  assert.equal(empty.day, null);
  assert.match(empty.note!, /no resolved markets/);
});

test("empty scoreboard has null means, not NaN", () => {
  const sb = SB.emptyScoreboard(0);
  assert.equal(sb.totals.markets, 0);
  assert.equal(sb.totals.agentBrier, null);
  assert.equal(sb.totals.marketBrier, null);
  assert.ok(!JSON.stringify(sb).includes("NaN"));
});

const resolvedEvent = (winnerIdx: number | null, opts: { closed?: boolean; settle?: boolean } = {}) => ({
  slug: "s",
  closed: opts.closed ?? true,
  markets: ["40-41°F", "42-43°F", "44°F or higher"].map((label, i) => {
    const p = opts.settle === false ? 0.5 : i === winnerIdx ? 1 : 0;
    return { groupItemTitle: label, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(p), String(1 - p)]), closed: opts.closed ?? true };
  }),
});

test("resolutionFromEvent: one winner at 1, others at 0; otherwise unresolved or void", () => {
  assert.deepEqual(SB.resolutionFromEvent(resolvedEvent(1), 0), { winner: "42-43°F", resolvedAt: "1970-01-01T00:00:00.000Z", status: "resolved" });
  assert.equal(SB.resolutionFromEvent(resolvedEvent(1, { closed: false }), 0), undefined);
  assert.equal(SB.resolutionFromEvent(resolvedEvent(1, { settle: false }), 0), undefined);
  assert.equal(SB.resolutionFromEvent(null, 0), undefined);
  assert.equal(SB.resolutionFromEvent({ closed: true, markets: [] }, 0), undefined);
  const none = SB.resolutionFromEvent(resolvedEvent(null), 0)!;
  assert.equal(none.status, "void");
  assert.equal(none.winner, null);
});

test("snapshotMarkets: skips closed days, missing prices, already-snapshotted and too-far markets", () => {
  const now = Date.parse("2026-12-13T19:30:00Z");
  const sig = (id: string, date: string, closesAt: string, mp: (number | null)[] = [0.5, 0.5]): any => ({
    marketId: id,
    city: "NYC",
    date,
    unit: "F",
    closesAt,
    leadHours: 1,
    observedHigh: null,
    outcomes: mp.map((m, i) => ({ label: `L${i}`, agentProbability: 0.5, marketProbability: m, yesPrice: m })),
  });
  const out = SB.snapshotMarkets(
    [
      sig("ok", "2026-12-14", "2026-12-15T05:00:00.000Z"),
      sig("over", "2026-12-13", "2026-12-13T15:00:00.000Z"),
      sig("noprice", "2026-12-14", "2026-12-15T05:00:00.000Z", [0.5, null]),
      sig("dup", "2026-12-14", "2026-12-15T05:00:00.000Z"),
      sig("far", "2026-12-15", "2026-12-16T05:00:00.000Z"),
    ],
    now,
    new Set(["dup"]),
    "2026-12-14",
  );
  assert.deepEqual(out.map((m) => m.marketId), ["ok"]);
  assert.deepEqual(out[0].outcomes[0], { label: "L0", agent: 0.5, market: 0.5, yesPrice: 0.5 });
});

test("predictionsHash is canonical: market order does not matter, any change does", () => {
  const a = market("a", "2026-12-14", [0.2, 0.7, 0.1], [0.6, 0.3, 0.1]);
  const b = market("b", "2026-12-14", [0.9, 0.05, 0.05], [0.5, 0.4, 0.1]);
  const h = SB.predictionsHash([a, b]);
  assert.match(h, /^sha256:[0-9a-f]{64}$/);
  assert.equal(SB.predictionsHash([b, a]), h);
  const changed = structuredClone(a);
  changed.outcomes[0].agent = 0.21;
  assert.notEqual(SB.predictionsHash([changed, b]), h);
  const snap = SB.makeSnapshot([a, b], Date.parse("2026-12-13T12:05:00Z"));
  assert.equal(snap.day, "2026-12-13");
  assert.equal(snap.takenAt, "2026-12-13T12:05:00.000Z");
  assert.equal(snap.timeSource, "server");
  assert.equal(snap.predictionsHash, h);
});

// ---- the job on a temp dir with mocked upstreams

function upstreams(state: { resolved: boolean }) {
  return (async (u: any) => {
    const url = String(u);
    const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
    if (url.startsWith("https://gamma-api.polymarket.com/events")) {
      const want = new URL(url).searchParams.getAll("slug");
      const id = polymarketEventSlug("NYC", "2026-12-14");
      if (!want.includes(id)) return json([]);
      const p = (i: number) => (state.resolved ? (i === 1 ? 1 : 0) : [0.1, 0.6, 0.3][i]);
      return json([{ slug: id, closed: state.resolved, markets: ["61°F or below", "62-63°F", "64°F or higher"].map((l, i) => ({ groupItemTitle: l, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(p(i)), String(1 - p(i))]), closed: state.resolved })) }]);
    }
    if (url.startsWith("https://api.met.no/")) return json({ properties: { timeseries: [{ time: "2026-12-14T18:00:00Z", data: { instant: { details: { air_temperature: 17.2 } } } }] } });
    if (url.startsWith("https://api.weather.gov/points/")) return json({ properties: { forecast: "https://api.weather.gov/gridpoints/OKX/1,1/forecast" } });
    if (url.startsWith("https://api.weather.gov/gridpoints/")) return json({ properties: { periods: [] } });
    if (url.startsWith("https://aviationweather.gov/")) return json([]);
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
}

test("job: snapshot once a day from 12:00 UTC, resolve later, score; idempotent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-"));
  const state = { resolved: false };
  S.clearSignalCache();
  // Before 12:00 UTC: no snapshot.
  const early = await runScoreboardJob(dir, { fetch: upstreams(state), now: () => Date.parse("2026-12-13T11:00:00Z") });
  assert.equal(early.snapshot, "too-early");
  assert.equal(loadSnapshots(dir).length, 0);

  const t1 = Date.parse("2026-12-13T12:07:00Z");
  const r1 = await runScoreboardJob(dir, { fetch: upstreams(state), now: () => t1 });
  assert.equal(r1.snapshot, "written");
  const snaps = loadSnapshots(dir);
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].takenAt, "2026-12-13T12:07:00.000Z");
  assert.deepEqual(snaps[0].markets.map((m) => m.marketId), [polymarketEventSlug("NYC", "2026-12-14")]);
  const file = path.join(dir, "scoreboard", "snapshots", "2026-12-13.json");
  const bytes = fs.readFileSync(file, "utf8");

  // A second run the same day does not rewrite the snapshot, even with new prices.
  S.clearSignalCache();
  const r2 = await runScoreboardJob(dir, { fetch: upstreams(state), now: () => t1 + 3 * 3600_000 });
  assert.equal(r2.snapshot, "exists");
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
  assert.equal(r2.pending, 1);

  // Not resolved yet before the local day ends.
  // After the day ends and Polymarket settles: resolved and scored.
  state.resolved = true;
  S.clearSignalCache();
  const t3 = Date.parse("2026-12-15T12:30:00Z");
  const r3 = await runScoreboardJob(dir, { fetch: upstreams(state), now: () => t3 });
  assert.deepEqual(r3.resolvedNow, [polymarketEventSlug("NYC", "2026-12-14")]);
  assert.equal(r3.scored, 1);
  const sb = JSON.parse(fs.readFileSync(path.join(dir, "scoreboard", "scoreboard.json"), "utf8"));
  assert.equal(sb.totals.markets, 1);
  assert.equal(sb.resolved[0].winner, "62-63°F");
  assert.ok(typeof sb.totals.agentBrier === "number" && typeof sb.totals.marketBrier === "number");

  // Re-running changes nothing (no new resolution, scoreboard not rewritten).
  const before = fs.readFileSync(path.join(dir, "scoreboard", "scoreboard.json"), "utf8");
  const r4 = await runScoreboardJob(dir, { fetch: upstreams(state), now: () => t3 + 3600_000 });
  assert.deepEqual(r4.resolvedNow, []);
  assert.equal(fs.readFileSync(path.join(dir, "scoreboard", "scoreboard.json"), "utf8"), before);
  // The resolved market is never snapshotted again on a later day.
  const snapsAfter = loadSnapshots(dir);
  assert.ok(snapsAfter.every((s) => s.day === "2026-12-13" || !s.markets.some((m) => m.marketId === polymarketEventSlug("NYC", "2026-12-14"))));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("job: upstream failure marks the snapshot failed and writes nothing partial", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-"));
  S.clearSignalCache();
  const failing = (async () => new Response("down", { status: 503 })) as typeof fetch;
  const r = await runScoreboardJob(dir, { fetch: failing, now: () => Date.parse("2026-12-13T12:07:00Z") });
  assert.equal(r.snapshot, "failed");
  assert.ok(r.snapshotError);
  assert.equal(loadSnapshots(dir).length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("readScoreboard: 404 before the first snapshot, caches, serves stale on failure, never throws", async () => {
  SB.resetScoreboardCache();
  let mode: "404" | "ok" | "fail" | "bad" = "404";
  let calls = 0;
  const f = (async (u: any) => {
    calls++;
    assert.equal(String(u), `${SB.RAW_BASE}/scoreboard.json`);
    if (mode === "404") return new Response("not found", { status: 404 });
    if (mode === "fail") throw new Error("network down");
    if (mode === "bad") return new Response(JSON.stringify({ nope: true }), { status: 200 });
    return new Response(JSON.stringify(SB.emptyScoreboard(5)), { status: 200 });
  }) as typeof fetch;
  let t = 1_000_000;
  const r404 = await SB.readScoreboard({ fetch: f, now: () => t });
  assert.equal(r404.stale, false);
  assert.match(r404.note!, /No snapshot/);
  mode = "ok";
  t += SB.SCOREBOARD_CACHE_MS + 1;
  const ok = await SB.readScoreboard({ fetch: f, now: () => t });
  assert.equal(ok.stale, false);
  assert.equal(ok.scoreboard.updatedAt, new Date(5).toISOString());
  const n = calls;
  await SB.readScoreboard({ fetch: f, now: () => t + 10 });
  assert.equal(calls, n, "cached");
  mode = "fail";
  t += SB.SCOREBOARD_CACHE_MS + 1;
  const stale = await SB.readScoreboard({ fetch: f, now: () => t });
  assert.equal(stale.stale, true);
  assert.equal(stale.scoreboard.updatedAt, new Date(5).toISOString());
  SB.resetScoreboardCache();
  mode = "bad";
  const bad = await SB.readScoreboard({ fetch: f, now: () => t });
  assert.equal(bad.stale, true);
  assert.equal(bad.scoreboard.totals.markets, 0);
  // A fetch that throws synchronously does not wedge the reader.
  SB.resetScoreboardCache();
  const sync = (() => {
    throw new Error("sync boom");
  }) as unknown as typeof fetch;
  const s1 = await SB.readScoreboard({ fetch: sync, now: () => t });
  assert.equal(s1.stale, true);
  const s2 = await SB.readScoreboard({ fetch: f, now: () => t });
  assert.ok(s2);
  SB.resetScoreboardCache();
});
