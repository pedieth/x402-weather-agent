// Market brief: settlement stations, METAR reading per the market rules,
// bracket parsing, and the brief built from mocked upstreams (offline).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { parseBracket, inBracket, marketDegrees, readMetar, buildMarketBrief, clearMarketCache, bracketsFromEvent, roundHalfUp } = await import("../src/market.js");
const { SETTLEMENT_STATIONS, MARKET_CITIES, stationFromRules, polymarketEventSlug, resolveMarketCity } = await import("../src/stations.js");
const { CITIES, localDate } = await import("../src/briefing.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

test("settlement stations: the markets' stations, every market city is a briefing city", () => {
  const expected: Record<string, string> = {
    NYC: "KLGA", London: "EGLC", Chicago: "KORD", Denver: "KDEN", Miami: "KMIA", Houston: "KHOU", LA: "KLAX",
    SF: "KSFO", Seattle: "KSEA", Atlanta: "KATL", Toronto: "CYYZ", Paris: "LFPB", Tokyo: "RJTT", Istanbul: "LTFM",
  };
  for (const [city, icao] of Object.entries(expected)) assert.equal(SETTLEMENT_STATIONS[city].icao, icao, city);
  for (const c of MARKET_CITIES) assert.ok(CITIES[c], `${c} must be a briefing city`);
  assert.equal(resolveMarketCity("Boston"), undefined);
  assert.equal(resolveMarketCity("Dubai"), undefined);
  assert.equal(resolveMarketCity("nyc"), "NYC");
  // NYC settles at LaGuardia, not Central Park; London at London City, not Heathrow.
  assert.ok(Math.abs(SETTLEMENT_STATIONS.NYC.lon - -73.88) < 0.01);
  assert.ok(Math.abs(SETTLEMENT_STATIONS.London.lon - 0.055) < 0.01);
});

test("station is read from the market rules: resolution source first, then the description", () => {
  assert.equal(stationFromRules({ resolutionSource: "https://aviationweather.gov/api/data/metar?ids=KLGA&format=raw&hours=30" }), "KLGA");
  assert.equal(stationFromRules({ resolutionSource: "", description: "highest temperature reported at London City Airport (EGLC) on 13 Dec" }), "EGLC");
  assert.equal(stationFromRules({ description: "no station here" }), undefined);
  assert.equal(stationFromRules(null), undefined);
});

test("event slug for a city's local date", () => {
  assert.equal(polymarketEventSlug("NYC", "2026-12-13"), "highest-temperature-in-nyc-on-december-13-2026");
  assert.equal(polymarketEventSlug("LA", "2027-01-02"), "highest-temperature-in-los-angeles-on-january-2-2027");
  assert.throws(() => polymarketEventSlug("Boston", "2026-12-13"));
});

test("market rounding: the rules' own examples", () => {
  // Fahrenheit markets: F = C*9/5+32, half rounds up.
  assert.equal(marketDegrees(183, "F"), 65); // 18.3 C = 64.94 F
  assert.equal(marketDegrees(178, "F"), 64); // 17.8 C = 64.04 F
  assert.equal(marketDegrees(190, "F"), 66); // 19 C = 66.2 F
  assert.equal(marketDegrees(-225, "F"), -8); // -22.5 C = -8.5 F
  assert.equal(marketDegrees(67, "F"), 44); // 6.7 C = 44.06 F
  // Celsius markets: half rounds up.
  assert.equal(marketDegrees(139, "C"), 14);
  assert.equal(marketDegrees(174, "C"), 17);
  assert.equal(marketDegrees(165, "C"), 17);
  assert.equal(marketDegrees(-17, "C"), -2);
  assert.equal(marketDegrees(-85, "C"), -8);
  assert.equal(roundHalfUp(54.5), 55);
  assert.equal(roundHalfUp(54.49), 54);
});

test("METAR reading: T-group remark, body fallback, SPECI ignored", () => {
  assert.deepEqual(readMetar("METAR KLGA 130751Z 21006KT 10SM FEW250 07/M02 A3037 RMK AO2 SLP285 T00671022 $"), { tenthsC: 67, fromRemark: true });
  assert.deepEqual(readMetar("KLGA 130751Z 21006KT 10SM FEW250 M01/M05 A3037 RMK AO2 T10171022"), { tenthsC: -17, fromRemark: true });
  assert.deepEqual(readMetar("METAR EGLC 130720Z AUTO 22008KT 9999 NCD 12/09 Q1021"), { tenthsC: 120, fromRemark: false });
  assert.deepEqual(readMetar("METAR CYYZ 130700Z 27010KT 15SM M11/M17 A3001 RMK SC2"), { tenthsC: -110, fromRemark: false });
  assert.equal(readMetar("SPECI KLGA 130812Z 21006KT 10SM 09/M02 A3037 RMK AO2 T00891022"), undefined);
  assert.equal(readMetar("METAR KLGA 130751Z 21006KT 10SM FEW250 A3037 RMK AO2"), undefined);
  assert.equal(readMetar(""), undefined);
});

test("brackets: titles parse, open ends work, bracket membership", () => {
  assert.deepEqual(parseBracket("45°F or below"), { label: "45°F or below", low: null, high: 45, unit: "F" });
  assert.deepEqual(parseBracket("46-47°F"), { label: "46-47°F", low: 46, high: 47, unit: "F" });
  assert.deepEqual(parseBracket("64°F or higher"), { label: "64°F or higher", low: 64, high: null, unit: "F" });
  assert.deepEqual(parseBracket("6°C"), { label: "6°C", low: 6, high: 6, unit: "C" });
  assert.deepEqual(parseBracket("-3°C or below"), { label: "-3°C or below", low: null, high: -3, unit: "C" });
  assert.equal(parseBracket("Will it snow?"), undefined);
  assert.ok(inBracket({ low: null, high: 45 }, 44));
  assert.ok(!inBracket({ low: 46, high: 47 }, 45));
  assert.ok(inBracket({ low: 64, high: null }, 70));
});

test("bracketsFromEvent reads the Yes price and sorts by range", () => {
  const b = bracketsFromEvent({
    markets: [
      { groupItemTitle: "48-49°F", outcomes: '["Yes","No"]', outcomePrices: '["0.2","0.8"]', bestBid: 0.19, bestAsk: 0.21 },
      { groupItemTitle: "47°F or below", outcomes: '["Yes","No"]', outcomePrices: '["0.7","0.3"]' },
      { groupItemTitle: "not a bracket" },
    ],
  });
  assert.deepEqual(b.map((x) => x.label), ["47°F or below", "48-49°F"]);
  assert.equal(b[1].yesPrice, 0.2);
  assert.equal(b[1].bestAsk, 0.21);
});

// ---------------------------------------------------------------------------
// buildMarketBrief with mocked gamma API, METAR and forecast.
const NOW = Date.parse("2026-12-13T17:00:00Z"); // 12:00 in New York
const obs = (iso: string, raw: string, type = "METAR") => ({ obsTime: Date.parse(iso) / 1000, rawOb: raw, metarType: type });
const event = (station = "KLGA") => ({
  title: "Highest temperature in NYC on December 13?",
  active: true,
  closed: false,
  endDate: "2026-12-13T12:00:00Z",
  volume: "19688.69",
  liquidity: 21714.4,
  resolutionSource: `https://aviationweather.gov/api/data/metar?ids=${station}&format=raw&date=2026-12-14T08:00:00Z&hours=30`,
  description: `highest temperature reported at LaGuardia Airport (${station})`,
  markets: [
    { groupItemTitle: "45°F or below", outcomes: '["Yes","No"]', outcomePrices: '["0.01","0.99"]' },
    { groupItemTitle: "46-47°F", outcomes: '["Yes","No"]', outcomePrices: '["0.04","0.96"]' },
    { groupItemTitle: "48-49°F", outcomes: '["Yes","No"]', outcomePrices: '["0.15","0.85"]' },
    { groupItemTitle: "50-51°F", outcomes: '["Yes","No"]', outcomePrices: '["0.6","0.4"]' },
    { groupItemTitle: "52°F or higher", outcomes: '["Yes","No"]', outcomePrices: '["0.2","0.8"]' },
  ],
});
const metars = [
  obs("2026-12-13T04:51:00Z", "METAR KLGA 130451Z 00000KT 10SM CLR 03/M04 A3040 RMK AO2 T00281039"), // 23:51 on the 12th locally: not today
  obs("2026-12-13T05:51:00Z", "METAR KLGA 130551Z 00000KT 10SM CLR 02/M04 A3040 RMK AO2 T00221039"),
  obs("2026-12-13T14:51:00Z", "METAR KLGA 131451Z 21006KT 10SM FEW250 07/M02 A3037 RMK AO2 T00721022"), // 7.2 C = 44.96 -> 45 F
  obs("2026-12-13T15:20:00Z", "SPECI KLGA 131520Z 21006KT 10SM FEW250 12/M02 A3037 RMK AO2 T01221022", "SPECI"), // ignored
  obs("2026-12-13T15:51:00Z", "METAR KLGA 131551Z 21006KT 10SM FEW250 08/M02 A3037 RMK AO2 T00831022"), // 8.3 C = 46.94 -> 47 F
];

function deps(opts: { gamma?: any; metar?: any; stationinfo?: any; forecastFail?: boolean; urls?: string[] } = {}) {
  const urls = opts.urls ?? [];
  const json = (v: any, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  return {
    now: () => NOW,
    fetch: (async (u: any) => {
      const url = String(u);
      urls.push(url);
      if (url.startsWith("https://gamma-api.polymarket.com/events?slug=")) {
        if (opts.gamma instanceof Error) throw opts.gamma;
        return json(opts.gamma ?? [event()]);
      }
      if (url.startsWith("https://aviationweather.gov/api/data/metar?")) {
        if (opts.metar instanceof Error) throw opts.metar;
        return json(opts.metar ?? metars);
      }
      if (url.startsWith("https://aviationweather.gov/api/data/stationinfo?")) return json(opts.stationinfo ?? []);
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch,
    forecast: async (city: string, point: any) => {
      if (opts.forecastFail) throw new Error("forecast down");
      return { city, unit: "F", generatedAt: new Date(NOW).toISOString(), currentTemp: 47, todayMax: 50.4, todayMin: 38, tomorrowMax: 52, tomorrowMin: 40, precipChanceToday: 0, precipChanceTomorrow: 10, source: "US National Weather Service", note: "", point } as any;
    },
  };
}

test("brief: observed high from routine METARs of the local day, forecast, brackets and placement", async () => {
  clearMarketCache();
  const urls: string[] = [];
  const b = await buildMarketBrief("nyc", deps({ urls }));
  assert.equal(b.city, "NYC");
  assert.equal(b.date, "2026-12-13");
  assert.equal(b.station.icao, "KLGA");
  assert.equal(b.station.source, "market rules");
  assert.equal(b.observed!.high, 47); // 8.3 C; the SPECI 12.2 C does not count, nor yesterday's report
  assert.equal(b.observed!.highCelsius, 8.3);
  assert.equal(b.observed!.reports, 3);
  assert.equal(b.forecast!.high, 50);
  assert.equal(b.projectedHigh, 50);
  assert.equal(b.observedBracket, "46-47°F");
  assert.equal(b.forecastBracket, "50-51°F");
  assert.equal(b.projectedBracket, "50-51°F");
  assert.equal(b.market!.brackets.find((x) => x.label === "45°F or below")!.status, "eliminated");
  assert.equal(b.market!.brackets.find((x) => x.label === "46-47°F")!.status, "open");
  assert.equal(b.market!.brackets.find((x) => x.label === "50-51°F")!.yesPrice, 0.6);
  assert.equal(b.market!.url, "https://polymarket.com/event/highest-temperature-in-nyc-on-december-13-2026");
  assert.match(b.disclaimer, /not financial advice/i);
  assert.deepEqual(b.warnings, []);
  assert.ok(urls.some((u) => u.includes("ids=KLGA")));
  assert.ok(urls.some((u) => u.includes("slug=highest-temperature-in-nyc-on-december-13-2026")));
});

test("brief: the forecast is made for the settlement station", async () => {
  clearMarketCache();
  let point: any;
  const d = deps();
  const orig = d.forecast;
  d.forecast = async (city: string, p: any) => ((point = p), orig(city, p));
  await buildMarketBrief("London", { ...d, fetch: deps({ gamma: [] }).fetch });
  assert.equal(point.station, "EGLC");
  assert.equal(point.lat, SETTLEMENT_STATIONS.London.lat);
});

test("brief: a station named in the rules that differs from the map is used, with its coordinates", async () => {
  clearMarketCache();
  const urls: string[] = [];
  const b = await buildMarketBrief("NYC", deps({ gamma: [event("KJFK")], metar: [], stationinfo: [{ icaoId: "KJFK", lat: 40.64, lon: -73.76, site: "New York/JF Kennedy Intl" }], urls }));
  assert.equal(b.station.icao, "KJFK");
  assert.equal(b.station.lat, 40.64);
  assert.ok(urls.some((u) => u.includes("metar?ids=KJFK")));
});

test("brief degrades: gamma down -> fallback station, market null, warning", async () => {
  clearMarketCache();
  const b = await buildMarketBrief("NYC", deps({ gamma: new Error("timeout") }));
  assert.equal(b.market, null);
  assert.equal(b.station.icao, "KLGA");
  assert.equal(b.station.source, "fallback map");
  assert.equal(b.observed!.high, 47);
  assert.equal(b.observedBracket, null);
  assert.ok(b.warnings.some((w) => /gamma API unavailable/.test(w)));
});

test("brief degrades: METAR down or forecast down still returns the rest", async () => {
  clearMarketCache();
  const a = await buildMarketBrief("NYC", deps({ metar: new Error("boom") }));
  assert.equal(a.observed, null);
  assert.equal(a.projectedHigh, 50);
  assert.ok(a.warnings.some((w) => /METAR unavailable/.test(w)));
  clearMarketCache();
  const b = await buildMarketBrief("NYC", deps({ forecastFail: true }));
  assert.equal(b.forecast, null);
  assert.equal(b.projectedHigh, 47);
  assert.ok(b.warnings.some((w) => /forecast unavailable/.test(w)));
});

test("brief fails when neither the market nor any observation is available", async () => {
  clearMarketCache();
  await assert.rejects(() => buildMarketBrief("NYC", deps({ gamma: new Error("down"), metar: new Error("down") })), /both unavailable/);
  await assert.rejects(() => buildMarketBrief("Boston", deps()), /no Polymarket/);
});

test("brief is cached per city and local date, and refetched after the cache window", async () => {
  clearMarketCache();
  const urls: string[] = [];
  let now = NOW;
  const d = { ...deps({ urls }), now: () => now };
  await buildMarketBrief("NYC", d);
  const n = urls.length;
  await buildMarketBrief("NYC", d);
  assert.equal(urls.length, n, "second call within the window is served from cache");
  now += 3 * 60_000;
  await buildMarketBrief("NYC", d);
  assert.ok(urls.length > n, "refetched after the window");
  assert.equal(localDate(NOW, "America/New_York"), "2026-12-13");
});
