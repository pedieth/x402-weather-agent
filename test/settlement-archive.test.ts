// Daily settlement archive (src/settlement-archive.ts): the job step that
// records resolved markets, the reader behind GET /settlement/history, the
// route and the MCP tool. Recorded gamma + METAR fixtures; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTestEnv, mockFacilitator } from "./helpers.js";
setTestEnv("mainnet");
process.env.WEATHER_UPSTREAM_TIMEOUT_MS = "300";
const S = await import("../src/settlement.js");
const A = await import("../src/settlement-archive.js");
const { createApp } = await import("../src/app.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const fx = (name: string) => fs.readFileSync(new URL(`./fixtures/settlement/${name}`, import.meta.url), "utf8");
const EVENTS: any[] = JSON.parse(fx("gamma-events-2026-12-15.json"));
const METAR: any[] = JSON.parse(fx("metar-2026-12-15.json"));
const FIXTURE_AT = Date.parse("2026-12-15T09:33:00Z"); // end of the recorded METAR window
const event = (city: string) => EVENTS.find((e) => e.slug.startsWith(`highest-temperature-in-${city}-on-`))!;

// The fixture's observed max (by the same code as /settlement) for one market.
function observedBracket(city: string, now: number): string | null {
  const d = S.describeEvent(event(city))!;
  const st = S.stationInfo(d)!;
  const { routineReadings } = MARKET;
  const obs = { source: "x", readings: routineReadings(METAR, st.id, d.date, st.timezone, now).map((r: any) => ({ at: r.at, tenthsC: r.tenthsC, fromRemark: r.fromRemark })), fetchedAt: now };
  return S.settlementReport(d, st, obs, now).observedBracket;
}
const MARKET = await import("../src/market.js");

// A resolved copy of a fixture event: YES = 1 for `winner`, 0 for the rest.
function resolved(city: string, winner: string | null) {
  const e = structuredClone(event(city));
  e.closed = true;
  e.active = false;
  for (const m of e.markets) {
    m.closed = true;
    const yes = winner === null ? 0.5 : m.groupItemTitle === winner ? 1 : 0;
    m.outcomePrices = JSON.stringify([String(yes), String(1 - yes)]);
  }
  return e;
}

function upstream(opts: { events: Record<string, any>; metarFor?: (ids: string[]) => any[] }) {
  const calls: string[] = [];
  const f = (async (input: any) => {
    const url = String(input);
    calls.push(url);
    const u = new URL(url);
    if (u.hostname === "gamma-api.polymarket.com" && u.searchParams.get("tag_slug") === "weather") return Response.json(Number(u.searchParams.get("offset")) === 0 ? EVENTS.filter((e) => e.slug.includes("jinan")) : []);
    if (u.hostname === "gamma-api.polymarket.com") return Response.json(u.searchParams.getAll("slug").map((s) => opts.events[s]).filter(Boolean));
    if (u.hostname === "aviationweather.gov") {
      const ids = u.searchParams.get("ids")!.split(",");
      return Response.json(opts.metarFor ? opts.metarFor(ids) : METAR.filter((m) => ids.includes(m.icaoId)));
    }
    throw new Error(`unexpected url ${url}`);
  }) as typeof fetch;
  return { f, calls };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "archive-"));
const root = (dir: string) => path.join(dir, "scoreboard", "settlement-history");
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
// Two days after the fixture: every 2026-12-15 local day is over, all within reach.
const NOW = FIXTURE_AT + 2 * 86400_000;

test("marketSlug builds gamma event slugs", () => {
  assert.equal(A.marketSlug("nyc", "2026-12-05"), "highest-temperature-in-nyc-on-december-5-2026");
  assert.equal(A.marketSlug("hong-kong", "2027-01-31"), "highest-temperature-in-hong-kong-on-january-31-2027");
});

test("archive: resolved markets recorded once with winner, station max and agreement; unresolved and unreadable ones wait", async () => {
  S.clearSettlementCache();
  const dir = tmp();
  const london = observedBracket("london", FIXTURE_AT)!;
  assert.ok(london, "fixture has a London reading");
  const nycObserved = observedBracket("nyc", FIXTURE_AT)!;
  const nycOther = event("nyc").markets.map((m: any) => m.groupItemTitle).find((l: string) => l !== nycObserved);
  const events: Record<string, any> = {
    [event("london").slug]: resolved("london", london),
    [event("nyc").slug]: resolved("nyc", nycOther), // the resolver saw something else
    [event("chicago").slug]: resolved("chicago", event("chicago").markets[0].groupItemTitle),
    [event("hong-kong").slug]: resolved("hong-kong", event("hong-kong").markets[3].groupItemTitle),
    [event("wellington").slug]: structuredClone(event("wellington")), // open, not resolved
  };
  // No METAR for Chicago's station: it must wait, not be archived without a reading.
  const { f } = upstream({ events, metarFor: (ids) => METAR.filter((m) => ids.includes(m.icaoId) && m.icaoId !== "KORD") });
  const r = await A.runSettlementArchive(dir, { fetch: f, now: () => NOW });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.archived, [event("hong-kong").slug, event("london").slug, event("nyc").slug].sort());
  assert.deepEqual(r.waiting, [event("chicago").slug]);

  const day = read(path.join(root(dir), "2026-12-15.json"));
  assert.equal(day.count, 3);
  assert.deepEqual(day.markets.map((m: any) => m.city), ["Hong Kong", "London", "NYC"]);
  const ld = day.markets.find((m: any) => m.citySlug === "london");
  assert.equal(ld.winner, london);
  assert.equal(ld.observedBracket, london);
  assert.equal(ld.agreesWithWinner, true);
  assert.equal(ld.station, "EGLC");
  assert.equal(ld.settlementType, "metar");
  assert.equal(ld.resolution, "resolved");
  assert.ok(ld.observed.reportsCounted > 0 && typeof ld.observed.maxCelsius === "number");
  assert.ok(!ld.risks.includes("market_closed") && !ld.risks.includes("awaiting_resolution"), "moment-of-report risks are dropped");
  const ny = day.markets.find((m: any) => m.citySlug === "nyc");
  assert.equal(ny.winner, nycOther);
  assert.equal(ny.observedBracket, nycObserved);
  assert.equal(ny.agreesWithWinner, false);
  const hk = day.markets.find((m: any) => m.citySlug === "hong-kong");
  assert.equal(hk.observed, null);
  assert.equal(hk.agreesWithWinner, null);
  assert.match(hk.note, /Daily Extract/);
  assert.match(day.disclaimer, /not financial advice/i);

  const idx = read(path.join(root(dir), "index.json"));
  assert.deepEqual(idx.dates, [{ date: "2026-12-15", count: 3, agree: 1, disagree: 1, noObservation: 1 }]);
  assert.deepEqual(idx.cities.map((c: any) => c.slug), ["hong-kong", "london", "nyc"]);
  const city = read(path.join(root(dir), "cities", "london.json"));
  assert.equal(city.count, 1);
  assert.equal(city.markets[0].marketId, event("london").slug);

  // Second run: Chicago's METAR is back; nothing already archived is rewritten.
  const before = fs.readFileSync(path.join(root(dir), "cities", "london.json"), "utf8");
  S.clearSettlementCache();
  const again = upstream({ events });
  const r2 = await A.runSettlementArchive(dir, { fetch: again.f, now: () => NOW + 3600_000 });
  assert.deepEqual(r2.archived, [event("chicago").slug]);
  assert.equal(fs.readFileSync(path.join(root(dir), "cities", "london.json"), "utf8"), before, "archived records are never rewritten");
  assert.equal(read(path.join(root(dir), "2026-12-15.json")).count, 4);
  // Archived slugs are not even asked for again.
  const asked = again.calls.filter((u) => u.includes("slug=")).flatMap((u) => new URL(u).searchParams.getAll("slug"));
  assert.ok(!asked.includes(event("london").slug));
  S.clearSettlementCache();
  const r3 = await A.runSettlementArchive(dir, { fetch: upstream({ events }).f, now: () => NOW + 7200_000 });
  assert.deepEqual(r3.archived, []);
});

test("archive: a market whose local day is beyond the METAR reach is left out (no reading-less records), Hong Kong still recorded", async () => {
  S.clearSettlementCache();
  const dir = tmp();
  const events = { [event("london").slug]: resolved("london", event("london").markets[2].groupItemTitle), [event("hong-kong").slug]: resolved("hong-kong", event("hong-kong").markets[2].groupItemTitle) };
  const { f } = upstream({ events });
  const r = await A.runSettlementArchive(dir, { fetch: f, now: () => Date.parse("2026-12-21T20:00:00Z") });
  assert.deepEqual(r.archived, [event("hong-kong").slug]);
  assert.deepEqual(r.outOfReach, [event("london").slug]);
  assert.deepEqual(r.waiting, []);
});

test("archive: a void market is recorded with winner null; gamma down is an error, not a crash", async () => {
  S.clearSettlementCache();
  const dir = tmp();
  const { f } = upstream({ events: { [event("london").slug]: resolved("london", null) } });
  // 0.5/0.5 everywhere is not settled, so it is not archived.
  const r = await A.runSettlementArchive(dir, { fetch: f, now: () => NOW });
  assert.deepEqual(r.archived, []);
  const voidEv = resolved("london", "nothing");
  for (const m of voidEv.markets) m.outcomePrices = JSON.stringify(["0", "1"]);
  S.clearSettlementCache();
  const r2 = await A.runSettlementArchive(dir, { fetch: upstream({ events: { [event("london").slug]: voidEv } }).f, now: () => NOW });
  assert.deepEqual(r2.archived, [event("london").slug]);
  const rec = read(path.join(root(dir), "2026-12-15.json")).markets[0];
  assert.equal(rec.resolution, "void");
  assert.equal(rec.winner, null);
  assert.equal(rec.agreesWithWinner, null);
  S.clearSettlementCache();
  const down = (async () => new Response("no", { status: 503 })) as any;
  const r3 = await A.runSettlementArchive(tmp(), { fetch: down, now: () => NOW });
  assert.ok(r3.errors.some((e) => /503/.test(e)));
  assert.deepEqual(r3.archived, []);
});

// ------------------------------------------------------------------ reader + route + MCP

async function archiveDir() {
  S.clearSettlementCache();
  const dir = tmp();
  const london = observedBracket("london", FIXTURE_AT)!;
  const events = { [event("london").slug]: resolved("london", london), [event("nyc").slug]: resolved("nyc", observedBracket("nyc", FIXTURE_AT)), [event("hong-kong").slug]: resolved("hong-kong", event("hong-kong").markets[1].groupItemTitle) };
  await A.runSettlementArchive(dir, { fetch: upstream({ events }).f, now: () => NOW });
  return dir;
}
function rawFetch(dir: string, calls: string[] = []) {
  return (async (input: any) => {
    const url = String(input);
    calls.push(url);
    const rel = url.replace("https://raw.test/h/", "");
    const file = path.join(root(dir), rel);
    if (rel.includes("..") || !fs.existsSync(file)) return new Response("404: Not Found", { status: 404 });
    return new Response(fs.readFileSync(file, "utf8"));
  }) as typeof fetch;
}

test("history reader: index, one day, one city (aliases, station ids), one market, 404s, cached", async () => {
  const dir = await archiveDir();
  const calls: string[] = [];
  const t = NOW;
  const readH = A.createHistoryReader({ fetch: rawFetch(dir, calls), now: () => t, base: "https://raw.test/h" });
  const idx: any = await readH({});
  assert.equal(idx.dates[0].date, "2026-12-15");
  assert.deepEqual(idx.cities.map((c: any) => c.slug), ["hong-kong", "london", "nyc"]);
  assert.ok(idx.usage.includes("/settlement/history?city=London"));
  const day: any = await readH({ date: "2026-12-15" });
  assert.equal(day.count, 3);
  for (const q of ["NYC", "new york", "KLGA", "nyc"]) {
    const c: any = await readH({ city: q });
    assert.equal(c.slug, "nyc", q);
    assert.equal(c.markets[0].date, "2026-12-15");
  }
  const one: any = await readH({ city: "London", date: "2026-12-15" });
  assert.equal(one.market.citySlug, "london");
  assert.equal(one.market.agreesWithWinner, true);
  await assert.rejects(readH({ city: "Atlantis" }), A.HistoryNotFound);
  await assert.rejects(readH({ city: "Chicago" }), /no archived markets/); // known city, nothing archived
  await assert.rejects(readH({ date: "2026-11-01" }), A.HistoryNotFound);
  await assert.rejects(readH({ city: "London", date: "2026-12-14" }), A.HistoryNotFound);
  const n = calls.length;
  await readH({ city: "London", date: "2026-12-15" });
  assert.equal(calls.length, n, "served from cache");
  const empty = A.createHistoryReader({ fetch: (async () => new Response("", { status: 404 })) as any, base: "https://raw.test/h" });
  await assert.rejects(empty({}), /no entries yet/);
  const broken = A.createHistoryReader({ fetch: (async () => new Response("", { status: 500 })) as any, base: "https://raw.test/h" });
  await assert.rejects(broken({}), /500/);
});

test("GET /settlement/history and MCP get_settlement_history", async () => {
  const dir = await archiveDir();
  const readH = A.createHistoryReader({ fetch: rawFetch(dir), now: () => NOW, base: "https://raw.test/h" });
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: async (city: string) => ({ city }), settlementHistory: readH });
  const h = { "x-forwarded-for": "10.9.0.1" };
  const ok = await app.request("/settlement/history?city=London&date=2026-12-15", { headers: h });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("cache-control") ?? "", /max-age=600/);
  assert.equal(((await ok.json()) as any).market.citySlug, "london");
  assert.equal((await app.request("/settlement/history", { headers: h })).status, 200);
  assert.equal((await app.request("/settlement/history?date=2026-12-15", { headers: h })).status, 200);
  assert.equal((await app.request("/settlement/history?date=15-12-2026", { headers: h })).status, 400);
  assert.equal((await app.request("/settlement/history?date=2026-02-31x", { headers: h })).status, 400);
  assert.equal((await app.request(`/settlement/history?city=${"x".repeat(81)}`, { headers: h })).status, 400);
  const nf = await app.request("/settlement/history?city=Atlantis", { headers: h });
  assert.equal(nf.status, 404);
  assert.match(((await nf.json()) as any).disclaimer, /not financial advice/i);
  const down = createApp({ facilitator, briefing: async (city: string) => ({ city }), settlementHistory: async () => { throw new Error("raw down"); } });
  assert.equal((await down.request("/settlement/history", { headers: h })).status, 502);

  const rpc = async (body: any) => (await (await app.request("/mcp", { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
  const list = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.ok(list.result.tools.some((t: any) => t.name === "get_settlement_history"));
  const call = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_settlement_history", arguments: { city: "NYC" } } });
  assert.equal(JSON.parse(call.result.content[0].text).slug, "nyc");
  const bad = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_settlement_history", arguments: { date: "yesterday" } } });
  assert.equal(bad.result.isError, true);
  const missing = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_settlement_history", arguments: { city: "Atlantis" } } });
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /no archived markets/);
});
