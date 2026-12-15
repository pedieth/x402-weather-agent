// Settlement Checker (src/settlement.ts), against real recorded data:
//   fixtures/settlement/gamma-events-2026-12-15.json   6 gamma events (NYC, Chicago, London,
//                                                       Wellington, Hong Kong, Jinan), as served
//   fixtures/settlement/gamma-stations-2026-12-15.json  resolution source + stations named in the
//                                                       rules text for all 145 active events
//   fixtures/settlement/metar-2026-12-15.json           aviationweather.gov METAR JSON, KLGA, KORD,
//                                                       EGLC, NZWN, 60 h to 2026-12-15 09:33 UTC
//   fixtures/settlement/hko-maxmin-2026-12-15.csv       HKO "max since midnight" CSV
// Expected winners are what Polymarket resolved (gamma, checked 2026-12-15 with
// scripts/validate-settlement.ts, which matched 96 of 96 METAR markets on
// 2026-12-13/14). No network: fetch is replaced and fails the test if called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
process.env.WEATHER_UPSTREAM_TIMEOUT_MS = "300";
const S = await import("../src/settlement.js");
const { RESOLUTION_STATIONS } = await import("../src/settlement-stations.js");
const { marketDegrees, routineReadings } = await import("../src/market.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const fx = (name: string) => readFileSync(new URL(`./fixtures/settlement/${name}`, import.meta.url), "utf8");
const EVENTS: any[] = JSON.parse(fx("gamma-events-2026-12-15.json"));
const STATIONS: Record<string, { resolutionSource: string | null; descriptionStations: string[]; hko: boolean }> = JSON.parse(fx("gamma-stations-2026-12-15.json"));
const METAR: any[] = JSON.parse(fx("metar-2026-12-15.json"));
const HKO_CSV = fx("hko-maxmin-2026-12-15.csv");
const event = (city: string) => EVENTS.find((e) => e.slug.startsWith(`highest-temperature-in-${city}-on-`))!;
// The same event moved to another date (the ladder and rules are unchanged).
const eventOn = (city: string, month: string, day: number) => {
  const e = structuredClone(event(city));
  e.slug = e.slug.replace(/-on-.*$/, `-on-${month}-${day}-2026`);
  return e;
};
const desc = (e: any) => S.describeEvent(e)!;
const FIXTURE_NOW = Date.parse("2026-12-15T09:33:00Z");
const obsFor = (d: any, station: any, rows = METAR) => ({
  source: "aviationweather.gov METAR",
  readings: routineReadings(rows, station.id, d.date, station.timezone, FIXTURE_NOW).map((r) => ({ at: r.at, tenthsC: r.tenthsC, fromRemark: r.fromRemark })),
  fetchedAt: FIXTURE_NOW,
});
const report = (e: any, rows = METAR, now = FIXTURE_NOW) => {
  const d = desc(e);
  const st = S.stationInfo(d)!;
  return S.settlementReport(d, st, obsFor(d, st, rows), now);
};

// ---------------------------------------------------------------- rules and stations

test("rules are read from each market's own text: METAR (F and C), Hong Kong Observatory, Weather Underground", () => {
  const nyc = desc(event("nyc"));
  assert.equal(nyc.date, "2026-12-15");
  assert.equal(nyc.stationId, "KLGA");
  assert.equal(nyc.rules.type, "metar");
  assert.equal(nyc.rules.unit, "F");
  assert.equal(nyc.rules.roundingStated, true);
  assert.match(nyc.rules.conversion!, /9\/5 \+ 32/);
  const london = desc(event("london"));
  assert.equal(london.stationId, "EGLC");
  assert.equal(london.rules.unit, "C");
  assert.equal(london.rules.conversion, null);
  const hk = desc(event("hong-kong"));
  assert.equal(hk.rules.type, "hko");
  assert.equal(hk.stationId, "HKO");
  assert.equal(hk.rules.roundingStated, false);
  assert.equal(new URL(hk.resolutionSource!).hostname, "www.weather.gov.hk");
  const jinan = desc(event("jinan"));
  assert.equal(jinan.rules.type, "wunderground");
  assert.equal(jinan.stationId, "ZSJN");
  assert.equal(jinan.date, "2026-05-20");
});

test("every active METAR market (145 events, 2026-12-15): the rules text names the same station as the resolution source, and the station table agrees", () => {
  let metar = 0;
  for (const [slug, s] of Object.entries(STATIONS)) {
    const citySlug = /^highest-temperature-in-(.+)-on-/.exec(slug)![1];
    const src = /[?&]ids=([A-Z0-9]{4})/.exec(s.resolutionSource ?? "")?.[1];
    if (s.hko) {
      assert.equal(citySlug, "hong-kong", slug);
      continue;
    }
    if (!src) {
      assert.equal(S.hostOf(s.resolutionSource ?? ""), "www.wunderground.com", slug);
      continue;
    }
    metar++;
    assert.deepEqual([...new Set(s.descriptionStations)], [src], `${slug}: rules text names ${s.descriptionStations}, source ${src}`);
    const row = RESOLUTION_STATIONS[src];
    assert.ok(row, `${src} missing from the station table`);
    assert.equal(row.slug, citySlug, `${src} maps to ${row.slug}, market is ${citySlug}`);
  }
  assert.equal(metar, 138);
});

test("a rules text that names a different station than its source is flagged", () => {
  const e = structuredClone(event("london"));
  e.description = e.description.replace(/\(EGLC\)/, "(EGLL)");
  const d = desc(e);
  assert.equal(d.stationId, "EGLC"); // the resolution source wins
  assert.deepEqual(d.rules.conflictingStations, ["EGLL"]);
  const r = S.settlementReport(d, S.stationInfo(d)!, null, FIXTURE_NOW);
  assert.ok(r.risks.some((x) => x.code === "station_conflict"));
});

test("a station missing from the table takes its position from METAR rows and its time zone from GeoNames", () => {
  const e = structuredClone(event("london"));
  e.resolutionSource = e.resolutionSource.replace("EGLC", "EGKK");
  e.description = e.description.replace(/\(EGLC\)/g, "(EGKK)");
  const d = desc(e);
  assert.equal(S.stationInfo(d), undefined);
  const st = S.stationInfo(d, [{ icaoId: "EGKK", lat: 51.148, lon: -0.19, name: "London/Gatwick Arpt" }])!;
  assert.equal(st.timezone, "Europe/London");
  assert.match(st.timezoneSource, /GeoNames/);
});

// ---------------------------------------------------------------- real days vs Polymarket's resolution

test("NYC 2026-12-14 (KLGA, °F): max 17.2 °C from the T-group = 63°F, bracket 62-63°F, as Polymarket resolved", () => {
  const r = report(eventOn("nyc", "december", 14));
  assert.equal(r.phase, "day_over");
  assert.equal(r.observed!.maxCelsius, 17.2);
  assert.equal(r.observed!.maxMarketValue, 63);
  assert.equal(r.observed!.maxPrecision, "tenths (T-group)");
  assert.equal(r.observedBracket, "62-63°F");
  assert.equal(r.localDay.timezone, "America/New_York");
  assert.equal(r.localDay.start, "2026-12-14T05:00:00.000Z");
  assert.equal(r.localDay.hoursLeft, 0);
  // Day over: every other bracket is dead.
  assert.equal(r.brackets.filter((b) => b.status !== "dead").map((b) => b.label).join(), "62-63°F");
  assert.ok(r.risks.some((x) => x.code === "awaiting_resolution") || r.risks.some((x) => x.code === "market_closed"));
});

test("SPECI reports never count, even when they carry a T-group", () => {
  const speci = METAR.filter((m) => m.icaoId === "KLGA" && m.metarType === "SPECI");
  assert.ok(speci.length > 0);
  const hot = { ...speci[0], rawOb: speci[0].rawOb.replace(/ T\d{8}/, " T02500150") }; // 25.0 °C
  const r = report(eventOn("nyc", "december", 14), [...METAR, hot]);
  assert.equal(r.observed!.maxCelsius, 17.2);
  // A report whose line begins with SPECI is skipped even if metarType is missing.
  const unlabeled = { ...hot, metarType: undefined };
  assert.equal(report(eventOn("nyc", "december", 14), [...METAR, unlabeled]).observed!.maxCelsius, 17.2);
});

test("London 2026-12-14 (EGLC, °C, body temperatures only) = 13°C; Chicago 2026-12-14 (KORD) = 36-37°F", () => {
  const london = report(eventOn("london", "december", 14));
  assert.equal(london.observed!.maxMarketValue, 13);
  assert.equal(london.observed!.maxPrecision, "whole °C (body)");
  assert.equal(london.observedBracket, "13°C");
  const chicago = report(eventOn("chicago", "december", 14));
  assert.equal(chicago.observedBracket, "36-37°F");
});

test("local-day boundary: Wellington (UTC+13 in December) counts 11:00 UTC as the next local day", () => {
  const b = S.localDayBounds("2026-12-15", "Pacific/Auckland");
  assert.equal(new Date(b.start).toISOString(), "2026-12-14T11:00:00.000Z");
  assert.equal(new Date(b.end).toISOString(), "2026-12-15T11:00:00.000Z");
  const r14 = report(eventOn("wellington", "december", 14));
  assert.equal(r14.observedBracket, "21°C"); // as resolved
  // The 11:00Z report is the first of Dec 15, the 10:30Z one the last of Dec 14.
  const d15 = routineReadings(METAR, "NZWN", "2026-12-15", "Pacific/Auckland", FIXTURE_NOW);
  const d14 = routineReadings(METAR, "NZWN", "2026-12-14", "Pacific/Auckland", FIXTURE_NOW);
  assert.equal(new Date(d15[0].at).toISOString(), "2026-12-14T11:00:00.000Z");
  assert.equal(new Date(d14[d14.length - 1].at).toISOString(), "2026-12-14T10:30:00.000Z");
});

test("local-day bounds follow daylight saving (23 h and 25 h days)", () => {
  const spring = S.localDayBounds("2026-03-08", "America/New_York");
  assert.equal((spring.end - spring.start) / 3600_000, 23);
  const fall = S.localDayBounds("2026-11-01", "America/New_York");
  assert.equal((fall.end - fall.start) / 3600_000, 25);
});

test("in progress: hours left, dead brackets below the max, favourite from prices, freshness", () => {
  const now = Date.parse("2026-12-15T09:33:00Z");
  const r = report(event("london"), METAR, now);
  assert.equal(r.phase, "in_progress");
  assert.equal(r.localDay.hoursLeft, 14.5);
  const max = r.observed!.maxMarketValue;
  for (const b of r.brackets) {
    if (b.high !== null && b.high < max) assert.equal(b.status, "dead", b.label);
    else assert.notEqual(b.status, "dead", b.label);
  }
  assert.equal(r.favourite!.label, "14°C"); // highest YES price in the recorded event
  assert.equal(r.favourite!.isDead, false);
  const sum = r.brackets.reduce((s, b) => s + (b.impliedProbability ?? 0), 0);
  assert.ok(Math.abs(sum - 1) < 0.001);
  assert.ok(r.freshness.lastObservationAgeMinutes! >= 0 && r.freshness.lastObservationAgeMinutes! < 60);
  assert.equal(r.freshness.stale, false);
});

test("not started: no observations are read and nothing is ruled out", () => {
  const r = report(eventOn("nyc", "december", 16));
  assert.equal(r.phase, "not_started");
  assert.equal(r.observed, null);
  assert.deepEqual(r.deadBrackets, []);
  assert.ok(!r.risks.some((x) => x.code === "no_observations"));
});

// ---------------------------------------------------------------- rounding

test("market rounding matches the rules' own examples (°F and °C, half up, negatives)", () => {
  // From the rules text: 18.3 °C -> 65 °F, 17.8 -> 64, 19 -> 66, -22.5 -> -8 °F;
  // 13.9 -> 14 °C, 17.4 -> 17, 16.5 -> 17, -1.7 -> -2, -8.5 -> -8.
  assert.deepEqual([183, 178, 190, -225].map((t) => marketDegrees(t, "F")), [65, 64, 66, -8]);
  assert.deepEqual([139, 174, 165, -17, -85].map((t) => marketDegrees(t, "C")), [14, 17, 17, -2, -8]);
});

const synthetic = (icao: string, day: string, temps: [string, number][], remark = true) =>
  temps.map(([hhmm, tenths]) => {
    const at = Date.parse(`${day}T${hhmm}:00Z`);
    const sign = tenths < 0 ? "1" : "0";
    const abs = String(Math.abs(tenths)).padStart(3, "0");
    const body = `${tenths < 0 ? "M" : ""}${String(Math.round(Math.abs(tenths) / 10)).padStart(2, "0")}/05`;
    return { icaoId: icao, obsTime: at / 1000, metarType: "METAR", rawOb: `METAR ${icao} ${day.slice(8)}${hhmm.replace(":", "")}Z 00000KT 10SM CLR ${body} A3000${remark ? ` RMK AO2 T${sign}${abs}0050` : ""}` };
  });

test("rounding edge: a max 0.1 °C from a whole-degree boundary is flagged", () => {
  // 17.5 °C = 63.5 °F -> 64 °F; 17.4 °C -> 63.32 -> 63 °F.
  const rows = synthetic("KLGA", "2026-12-14", [["14:51", 150], ["15:51", 175], ["16:51", 160]]);
  const r = report(eventOn("nyc", "december", 14), rows);
  assert.equal(r.observed!.maxMarketValue, 64);
  assert.equal(r.observedBracket, "64-65°F");
  assert.ok(r.risks.some((x) => x.code === "rounding_edge" && /63°F/.test(x.note)));
  // 17.2 °C (62.96 °F) is not on an edge.
  const safe = report(eventOn("nyc", "december", 14), synthetic("KLGA", "2026-12-14", [["15:51", 172]]));
  assert.ok(!safe.risks.some((x) => x.code === "rounding_edge"));
});

test("°F market with a body-only (whole °C) max is flagged", () => {
  const rows = synthetic("KLGA", "2026-12-14", [["15:51", 170]], false);
  const r = report(eventOn("nyc", "december", 14), rows);
  assert.equal(r.observed!.maxPrecision, "whole °C (body)");
  assert.ok(r.risks.some((x) => x.code === "whole_degree_reading"));
});

// ---------------------------------------------------------------- missing observations

test("missing observations: a gap between reports, a stale last report, and none at all", () => {
  const now = Date.parse("2026-12-14T20:00:00Z");
  const gap = synthetic("KLGA", "2026-12-14", [["06:51", 100], ["07:51", 110], ["11:51", 130], ["12:51", 140]]);
  const r = report(eventOn("nyc", "december", 14), gap, now);
  assert.ok(r.risks.some((x) => x.code === "observation_gap" && /240 minutes/.test(x.note)));
  assert.ok(r.risks.some((x) => x.code === "stale_observations"));
  assert.equal(r.freshness.stale, true);
  const none = report(eventOn("nyc", "december", 14), [], now);
  assert.equal(none.observed, null);
  assert.ok(none.risks.some((x) => x.code === "no_observations"));
  assert.deepEqual(none.deadBrackets, []);
  // Observations unavailable (source down) says so.
  const d = desc(eventOn("nyc", "december", 14));
  const down = S.settlementReport(d, S.stationInfo(d)!, null, now);
  assert.match(down.risks.find((x) => x.code === "no_observations")!.note, /could not be read/);
});

test("a favourite the observations already rule out, and dead brackets that still trade, are flagged", () => {
  const e = eventOn("nyc", "december", 14);
  // Make "56-57°F" the favourite and leave "58-59°F" priced.
  for (const m of e.markets) m.outcomePrices = JSON.stringify(m.groupItemTitle === "56-57°F" ? ["0.7", "0.3"] : m.groupItemTitle === "58-59°F" ? ["0.2", "0.8"] : ["0.01", "0.99"]);
  const r = report(e, METAR, Date.parse("2026-12-14T20:00:00Z")); // max 17.2 °C = 63 °F by then
  assert.equal(r.favourite!.label, "56-57°F");
  assert.equal(r.favourite!.isDead, true);
  assert.ok(r.risks.some((x) => x.code === "favourite_ruled_out"));
  assert.ok(r.risks.some((x) => x.code === "dead_bracket_priced" && /58-59°F/.test(x.note)));
});

// ---------------------------------------------------------------- Hong Kong

test("Hong Kong: HKO max since midnight, truncated whole degree, conservative dead brackets", () => {
  const parsed = S.parseHkoCsv(HKO_CSV)!;
  assert.equal(parsed.date, "2026-12-15");
  assert.equal(parsed.maxTenthsC, 217);
  const d = desc(event("hong-kong"));
  const st = S.stationInfo(d)!;
  const r = S.settlementReport(d, st, { source: "HKO", readings: [{ at: parsed.at, tenthsC: parsed.maxTenthsC, fromRemark: true }], fetchedAt: FIXTURE_NOW }, FIXTURE_NOW);
  assert.equal(r.observed!.maxMarketValue, 21);
  assert.equal(r.observedBracket, null); // mapping of tenths to brackets is not stated
  assert.ok(r.brackets.find((b) => b.label === "21°C")!.status !== "dead");
  assert.equal(r.brackets.find((b) => b.label === "20°C")!.status, "dead");
  assert.ok(r.risks.some((x) => x.code === "hko_provisional"));
  assert.ok(r.risks.some((x) => x.code === "rounding_unstated" && /22°C/.test(x.note)));
});

// ---------------------------------------------------------------- fetching, caching, fallbacks

function fakeUpstream(opts: { metarFails?: boolean; gammaHangs?: boolean } = {}) {
  const calls: string[] = [];
  const f = (async (input: any, init?: any) => {
    const url = String(input);
    calls.push(url);
    const u = new URL(url);
    if (u.hostname === "gamma-api.polymarket.com" && u.searchParams.get("tag_slug") === "weather") {
      if (opts.gammaHangs) return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout"))));
      return Response.json(Number(u.searchParams.get("offset")) === 0 ? EVENTS : []);
    }
    if (u.hostname === "gamma-api.polymarket.com" && u.searchParams.has("slug")) {
      const slug = u.searchParams.get("slug")!;
      const city = /^highest-temperature-in-(.+)-on-/.exec(slug)?.[1];
      const base = EVENTS.find((e) => e.slug.startsWith(`highest-temperature-in-${city}-on-`));
      return Response.json(base ? [{ ...structuredClone(base), slug }] : []);
    }
    if (u.hostname === "aviationweather.gov") {
      if (opts.metarFails) return new Response("down", { status: 503 });
      const ids = u.searchParams.get("ids")!.split(",");
      return Response.json(METAR.filter((m) => ids.includes(m.icaoId)));
    }
    if (u.hostname === "mesonet.agron.iastate.edu") {
      const st = u.searchParams.get("station")!;
      const lines = METAR.filter((m) => m.icaoId === st && m.metarType === "METAR").map((m) => `${st.slice(1)},${new Date(m.obsTime * 1000).toISOString().slice(0, 16).replace("T", " ")},${m.rawOb.replace(/^METAR /, "")}`);
      return new Response(["station,valid,metar", ...lines].join("\n"));
    }
    if (u.hostname === "data.weather.gov.hk") return new Response(HKO_CSV);
    throw new Error(`unexpected url ${url}`);
  }) as typeof fetch;
  return { f, calls };
}

test("today's report: every market dated today in its station's local time, METAR batched, HKO read, results cached", async () => {
  S.clearSettlementCache();
  S.clearSettlementToday();
  const { f, calls } = fakeUpstream();
  const now = () => FIXTURE_NOW;
  const r = await S.settlementToday({ fetch: f, now });
  // Fixture events dated 2026-12-15: NYC, Chicago, London, Wellington, Hong Kong (Jinan is May).
  assert.deepEqual(r.markets.map((m) => m.city).sort(), ["Chicago", "Hong Kong", "London", "NYC", "Wellington"]);
  assert.equal(r.count, 5);
  assert.deepEqual(r.coverage.byType, { metar: 4, hko: 1 });
  const awc = calls.filter((u) => new URL(u).hostname === "aviationweather.gov");
  // Chunked so that no request can reach the source's 400-row cap
  // (stations x hours x 2.5 <= 300), and every station asked exactly once.
  // Chunked under the source's 400-row cap: the recorded fixture answers 400
  // rows for all four stations (it was itself cut at the cap), so that request
  // is split and each half asked again. Every station is covered.
  assert.deepEqual(new URL(awc[0]).searchParams.get("ids"), "EGLC,KLGA,KORD,NZWN");
  assert.deepEqual(awc.slice(1).map((u) => new URL(u).searchParams.get("ids")), ["EGLC,KLGA", "KORD,NZWN"]);
  const wellington = r.markets.find((m) => m.city === "Wellington")!;
  assert.equal(wellington.localDay.hoursLeft, 1.5);
  assert.ok(r.markets.every((m) => m.observed !== null));
  assert.match(r.disclaimer, /not financial advice/i);
  const before = calls.length;
  await S.settlementToday({ fetch: f, now });
  assert.equal(calls.length, before, "second call served from cache");
});

test("one market by city alias, station id or slug; past dates fetched by slug; unknown city is SettlementNotFound", async () => {
  S.clearSettlementCache();
  const { f } = fakeUpstream();
  const deps = { fetch: f, now: () => FIXTURE_NOW };
  const a = await S.settlementFor({ city: "new york" }, deps);
  assert.equal(a.report.marketId, "highest-temperature-in-nyc-on-december-15-2026");
  const b = await S.settlementFor({ city: "EGLC" }, deps);
  assert.equal(b.report.city, "London");
  const c = await S.settlementFor({ city: "NYC", date: "2026-12-14" }, deps);
  assert.equal(c.report.observedBracket, "62-63°F");
  await assert.rejects(() => S.settlementFor({ city: "Atlantis" }, deps), S.SettlementNotFound);
  await assert.rejects(() => S.settlementFor({ market: "not-a-market" }, deps), S.SettlementNotFound);
});

test("aviationweather.gov down: Iowa Environmental Mesonet fallback, flagged in risks", async () => {
  S.clearSettlementCache();
  const { f, calls } = fakeUpstream({ metarFails: true });
  const r = (await S.settlementFor({ city: "NYC", date: "2026-12-14" }, { fetch: f, now: () => FIXTURE_NOW })).report;
  assert.ok(calls.some((u) => new URL(u).hostname === "mesonet.agron.iastate.edu" && new URL(u).searchParams.get("report_type") === "3"));
  assert.equal(r.observedBracket, "62-63°F");
  assert.ok(r.risks.some((x) => x.code === "fallback_source"));
});

test("a hung upstream times out instead of hanging the request", async () => {
  S.clearSettlementCache();
  S.clearSettlementToday();
  const { f } = fakeUpstream({ gammaHangs: true });
  const t = Date.now();
  // AbortSignal.timeout timers do not hold the event loop open; a live server does.
  const keepAlive = setInterval(() => {}, 50);
  try {
    await assert.rejects(() => S.settlementToday({ fetch: f, now: () => FIXTURE_NOW }));
  } finally {
    clearInterval(keepAlive);
  }
  assert.ok(Date.now() - t < 3000);
});

test("city list: stations, units, open dates, stale markets marked", async () => {
  S.clearSettlementCache();
  const { f } = fakeUpstream();
  const r = await S.settlementCities({ fetch: f, now: () => FIXTURE_NOW });
  const jinan = r.cities.find((c) => c.slug === "jinan")!;
  assert.equal(jinan.stale, true);
  assert.equal(jinan.type, "wunderground");
  const nyc = r.cities.find((c) => c.slug === "nyc")!;
  assert.deepEqual([nyc.station, nyc.unit, nyc.timezone, nyc.stale], ["KLGA", "F", "America/New_York", false]);
});

// ---------------------------------------------------------------- 400-row cap (regression)

test("METAR chunking: chunk size from hours, split again when an answer hits the 400-row cap, foreign rows dropped", async () => {
  const { metarChunkSize, metarChunks, fetchMetarChunk, METAR_ROW_CAP } = await import("../src/market.js");
  assert.equal(METAR_ROW_CAP, 400);
  assert.equal(metarChunkSize(24), 5);
  assert.equal(metarChunkSize(30), 4);
  assert.equal(metarChunkSize(168), 1);
  assert.deepEqual(metarChunks(["A", "B", "C", "D", "E"], 30), [["A", "B", "C", "D"], ["E"]]);
  // A source that caps at 400 rows, newest first, 60 rows per station.
  const calls: string[][] = [];
  const load = async (ids: string[]) => {
    calls.push(ids);
    const rows = ids.flatMap((id) => Array.from({ length: 250 }, (_, i) => ({ icaoId: id, obsTime: 1_000_000 - i * 1800 })));
    rows.sort((a, b) => b.obsTime - a.obsTime);
    return [...rows.slice(0, 400), { icaoId: "XXXX", obsTime: 1 }];
  };
  const rows = await fetchMetarChunk(load, ["AAAA", "BBBB"]);
  assert.deepEqual(calls, [["AAAA", "BBBB"], ["AAAA"], ["BBBB"]]);
  assert.equal(rows.filter((r) => r.icaoId === "AAAA").length, 250, "no report lost");
  assert.equal(rows.filter((r) => r.icaoId === "BBBB").length, 250);
  assert.ok(!rows.some((r) => r.icaoId === "XXXX"), "rows for stations not asked are dropped");
  await assert.rejects(fetchMetarChunk(async () => ({ error: "x" }), ["AAAA"]), /other than a list/);
});

test("settlementToday with a source that caps at 400 rows: the early-morning max still counts", async () => {
  S.clearSettlementCache();
  S.clearSettlementToday();
  const { f } = fakeUpstream();
  // Same upstream, but /metar answers at most 400 rows, newest first, and
  // every station reports every 5 minutes, so one request for all four
  // stations would lose the start of the local day.
  const capped = (async (input: any, init?: any) => {
    const u = new URL(String(input));
    if (u.hostname !== "aviationweather.gov") return f(input, init);
    const ids = u.searchParams.get("ids")!.split(",");
    const base = METAR.filter((m) => ids.includes(m.icaoId) && m.metarType === "METAR");
    const dense = base.flatMap((m) => Array.from({ length: 12 }, (_, i) => ({ ...m, obsTime: m.obsTime - i * 300 })));
    dense.sort((a, b) => b.obsTime - a.obsTime);
    return Response.json(dense.slice(0, 400));
  }) as typeof fetch;
  const r = await S.settlementToday({ fetch: capped, now: () => FIXTURE_NOW });
  S.clearSettlementCache();
  S.clearSettlementToday();
  const full = await S.settlementToday({ fetch: f, now: () => FIXTURE_NOW });
  for (const m of full.markets.filter((x) => x.settlement.type === "metar")) {
    const got = r.markets.find((x) => x.marketId === m.marketId)!;
    assert.equal(got.observed?.maxCelsius, m.observed?.maxCelsius, m.city);
  }
  S.clearSettlementCache();
  S.clearSettlementToday();
});
