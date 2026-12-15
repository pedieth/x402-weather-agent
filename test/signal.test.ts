// Weather Agent vs Market: probability math, forecast parsing, market ids and
// the signal built from mocked upstreams (offline, no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const S = await import("../src/signal.js");
const { polymarketEventSlug } = await import("../src/stations.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b} (eps ${eps})`);

test("normalCdf matches reference values", () => {
  close(S.normalCdf(0), 0.5, 1e-7);
  close(S.normalCdf(1), 0.8413447, 2e-7);
  close(S.normalCdf(-1), 0.1586553, 2e-7);
  close(S.normalCdf(1.959964), 0.975, 2e-7);
  close(S.normalCdf(-3), 0.0013499, 2e-7);
  assert.equal(S.normalCdf(Infinity), 1);
  assert.equal(S.normalCdf(-Infinity), 0);
  // Monotone and symmetric.
  for (let z = -5; z <= 5; z += 0.25) {
    close(S.normalCdf(z) + S.normalCdf(-z), 1, 3e-7);
    assert.ok(S.normalCdf(z + 0.25) >= S.normalCdf(z));
  }
});

const ladderF = [
  { low: null, high: 57 },
  { low: 58, high: 59 },
  { low: 60, high: 61 },
  { low: 62, high: 63 },
  { low: 64, high: 65 },
  { low: 66, high: null },
];

test("whole-degree edges: a 2-degree bracket covers [low-0.5, high+0.5)", () => {
  assert.deepEqual(S.edges({ low: 62, high: 63 }), [61.5, 63.5]);
  assert.deepEqual(S.edges({ low: null, high: 57 }), [-Infinity, 57.5]);
  assert.deepEqual(S.edges({ low: 66, high: null }), [65.5, Infinity]);
  assert.deepEqual(S.edges({ low: 6, high: 6 }), [5.5, 6.5]);
});

test("bucket probabilities of a full ladder sum to 1 and match the normal CDF", () => {
  const ps = S.bucketProbabilities([{ value: 62.5, weight: 1 }], ladderF, 2);
  close(ps.reduce((a, b) => a + b, 0), 1, 1e-9);
  // P(61.5 <= X < 63.5) for N(62.5, 2): 2*Phi(0.5) - 1
  close(ps[3], 2 * S.normalCdf(0.5) - 1, 1e-9);
  // Symmetric around 62.5: [59.5, 61.5) and [63.5, 65.5) are equal.
  close(ps[2], ps[4], 1e-9);
  // Open-ended tails.
  close(ps[0], S.normalCdf((57.5 - 62.5) / 2), 1e-9);
  close(ps[5], 1 - S.normalCdf((65.5 - 62.5) / 2), 1e-9);
});

test("members are a weighted mixture; weights are normalised", () => {
  const a = S.bucketProbabilities([{ value: 58.5, weight: 1 }], ladderF, 1.5);
  const b = S.bucketProbabilities([{ value: 64.5, weight: 1 }], ladderF, 1.5);
  const mix = S.bucketProbabilities([{ value: 58.5, weight: 3 }, { value: 64.5, weight: 1 }], ladderF, 1.5);
  mix.forEach((p, i) => close(p, 0.75 * a[i] + 0.25 * b[i], 1e-12));
  // Non-finite values and zero weights are ignored.
  const clean = S.bucketProbabilities([{ value: 58.5, weight: 1 }, { value: NaN, weight: 1 }, { value: 70, weight: 0 }], ladderF, 1.5);
  clean.forEach((p, i) => close(p, a[i], 1e-12));
  // No usable member: all zeros (no NaN).
  assert.deepEqual(S.bucketProbabilities([], ladderF, 1.5), [0, 0, 0, 0, 0, 0]);
  assert.throws(() => S.bucketProbabilities([{ value: 1, weight: 1 }], ladderF, 0));
});

test("observed high truncates: outcomes below it get zero, the rest still sum to 1", () => {
  const ps = S.bucketProbabilities([{ value: 62, weight: 1 }], ladderF, 2, 62);
  assert.equal(ps[0], 0);
  assert.equal(ps[1], 0);
  assert.equal(ps[2], 0);
  close(ps.reduce((a, b) => a + b, 0), 1, 1e-9);
  // P(bucket | X >= 61.5)
  const tail = 1 - S.normalCdf((61.5 - 62) / 2);
  close(ps[3], (S.normalCdf((63.5 - 62) / 2) - S.normalCdf((61.5 - 62) / 2)) / tail, 1e-9);
  // Observed 61 sits in 60-61: that bracket keeps only its part at or above 60.5.
  const p61 = S.bucketProbabilities([{ value: 62, weight: 1 }], ladderF, 2, 61);
  assert.equal(p61[1], 0);
  close(p61[2], (S.normalCdf((61.5 - 62) / 2) - S.normalCdf((60.5 - 62) / 2)) / (1 - S.normalCdf((60.5 - 62) / 2)), 1e-9);
});

test("a member entirely below the observed high puts its weight on the observed bracket", () => {
  const ps = S.bucketProbabilities([{ value: 40, weight: 1 }], ladderF, 1, 64);
  assert.deepEqual(ps.map((p) => Math.round(p * 1e6) / 1e6), [0, 0, 0, 0, 1, 0]);
  // Half the mixture below, half well above.
  const mix = S.bucketProbabilities([{ value: 40, weight: 1 }, { value: 80, weight: 1 }], ladderF, 1, 64);
  close(mix[4], 0.5, 1e-9);
  close(mix[5], 0.5, 1e-9);
});

test("normalize floors at 0.1% and sums to 1; impliedProbabilities removes the overround", () => {
  const n = S.normalize([0.5, 0.5, 0, 0]);
  close(n.reduce((a, b) => a + b, 0), 1, 1e-12);
  assert.ok(n[2] > 0 && n[2] < 0.0011);
  assert.ok(n.every((p) => p > 0));
  const m = S.impliedProbabilities([0.55, 0.38, 0.06, 0.03]);
  assert.ok(m);
  close(m!.reduce((a, b) => a + b, 0), 1, 1e-12);
  close(m![0], 0.55 / 1.02, 1e-12);
  assert.equal(S.impliedProbabilities([0.5, null]), null);
  assert.equal(S.impliedProbabilities([0, 0]), null);
  assert.equal(S.impliedProbabilities([]), null);
  assert.equal(S.impliedProbabilities([0.5, -0.1]), null);
});

test("Brier score: multi-category, 0 perfect, 2 worst", () => {
  assert.equal(S.brierScore([0, 1, 0], 1), 0);
  assert.equal(S.brierScore([1, 0, 0], 1), 2);
  close(S.brierScore([0.25, 0.25, 0.25, 0.25], 0), 0.75, 1e-12);
  close(S.brierScore([0.2, 0.7, 0.1], 1), 0.04 + 0.09 + 0.01, 1e-12);
  assert.throws(() => S.brierScore([0.5, 0.5], 2));
  assert.throws(() => S.brierScore([0.5, 0.5], -1));
});

test("sigma grows with lead and scales to Fahrenheit", () => {
  close(S.sigmaFor(0, "C"), 1.0, 1e-12);
  close(S.sigmaFor(1, "C"), 1.6, 1e-12);
  close(S.sigmaFor(1, "F"), 2.88, 1e-12);
  close(S.sigmaFor(9, "C"), S.SIGMA_C[S.SIGMA_C.length - 1], 1e-12);
  close(S.sigmaFor(-1, "C"), 1.0, 1e-12);
  for (let i = 1; i < S.SIGMA_C.length; i++) assert.ok(S.SIGMA_C[i] > S.SIGMA_C[i - 1]);
});

test("MET Norway daily highs per local date use instant and period maxima", () => {
  const body = {
    properties: {
      timeseries: [
        { time: "2026-12-14T15:00:00Z", data: { instant: { details: { air_temperature: 15.2 } }, next_1_hours: { details: { air_temperature_max: 15.9 } } } },
        { time: "2026-12-14T18:00:00Z", data: { instant: { details: { air_temperature: 16.1 } }, next_6_hours: { details: { air_temperature_max: 16.8 } } } },
        // 03:00 UTC on the 15th is 22:00 on the 14th in New York.
        { time: "2026-12-15T03:00:00Z", data: { instant: { details: { air_temperature: 17.5 } } } },
        { time: "2026-12-15T18:00:00Z", data: { instant: { details: { air_temperature: 9 } }, next_6_hours: { details: { air_temperature_max: 9.4 } } } },
        { time: "bad", data: { instant: { details: { air_temperature: 99 } } } },
        { time: "2026-12-16T18:00:00Z", data: { instant: { details: { air_temperature: 999 } } } },
      ],
    },
  };
  assert.deepEqual(S.metDailyHighs(body, "America/New_York"), { "2026-12-14": 17.5, "2026-12-15": 9.4 });
  assert.deepEqual(S.metDailyHighs({}, "UTC"), {});
});

test("NWS daily highs come from daytime periods only, in C", () => {
  const body = {
    properties: {
      periods: [
        { startTime: "2026-12-14T06:00:00-05:00", isDaytime: true, temperature: 64, temperatureUnit: "F" },
        { startTime: "2026-12-14T18:00:00-05:00", isDaytime: false, temperature: 70, temperatureUnit: "F" },
        { startTime: "2026-12-15T06:00:00-05:00", isDaytime: true, temperature: 18, temperatureUnit: "C" },
      ],
    },
  };
  const h = S.nwsDailyHighs(body);
  close(h["2026-12-14"], ((64 - 32) * 5) / 9, 1e-12);
  assert.equal(h["2026-12-15"], 18);
  assert.equal(Object.keys(h).length, 2);
});

test("forecastMembers: one equal-weight member per source with a high that day, in the market unit", () => {
  const sources: import("../src/signal.js").SourceHighs[] = [
    { source: "MET Norway" as const, highs: { "2026-12-14": 16 }, updatedAt: null },
    { source: "NWS" as const, highs: { "2026-12-14": 18, "2026-12-15": 10 }, updatedAt: null },
  ];
  const m = S.forecastMembers(sources, "2026-12-14", "F");
  assert.equal(m.length, 2);
  close(m[0].value, 60.8, 1e-9);
  close(m[1].value, 64.4, 1e-9);
  assert.deepEqual(m.map((x) => x.weight), [0.5, 0.5]);
  assert.deepEqual(S.forecastMembers(sources, "2026-12-15", "C"), [{ value: 10, weight: 1 }]);
  assert.deepEqual(S.forecastMembers(sources, "2026-12-16", "C"), []);
});

test("localDayEnd is the next local midnight, across time zones and DST", () => {
  assert.equal(new Date(S.localDayEnd("2026-12-14", "America/New_York")).toISOString(), "2026-12-15T05:00:00.000Z");
  assert.equal(new Date(S.localDayEnd("2026-12-14", "Asia/Tokyo")).toISOString(), "2026-12-14T15:00:00.000Z");
  assert.equal(new Date(S.localDayEnd("2026-12-14", "Europe/London")).toISOString(), "2026-12-15T00:00:00.000Z");
  // US DST starts 2027-03-14: the 13th ends at 05:00Z, the 14th at 04:00Z.
  assert.equal(new Date(S.localDayEnd("2027-03-13", "America/New_York")).toISOString(), "2027-03-14T05:00:00.000Z");
  assert.equal(new Date(S.localDayEnd("2027-03-14", "America/New_York")).toISOString(), "2027-03-15T04:00:00.000Z");
  assert.equal(S.addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(S.addDays("2028-02-28", 1), "2028-02-29");
});

test("market ids parse to city and date; anything else is rejected", () => {
  assert.deepEqual(S.parseMarketId("highest-temperature-in-nyc-on-december-14-2026"), { city: "NYC", date: "2026-12-14" });
  assert.deepEqual(S.parseMarketId("highest-temperature-in-los-angeles-on-january-2-2027"), { city: "LA", date: "2027-01-02" });
  for (const bad of [
    "highest-temperature-in-boston-on-december-14-2026", // no market city
    "highest-temperature-in-nyc-on-february-30-2027", // no such date
    "highest-temperature-in-nyc-on-december-014-2026", // not the canonical slug
    "Highest-temperature-in-nyc-on-december-14-2026",
    "highest-temperature-in-nyc-on-december-14-2026/x",
    "weather-markets",
    "",
    "../etc/passwd",
  ])
    assert.equal(S.parseMarketId(bad), undefined, bad);
  for (const k of S.activeMarketKeys(Date.parse("2026-12-13T19:30:00Z"))) assert.deepEqual(S.parseMarketId(k.marketId), { city: k.city, date: k.date });
});

test("active markets: every market city, local today and the next two days", () => {
  const keys = S.activeMarketKeys(Date.parse("2026-12-13T19:30:00Z"));
  assert.equal(keys.length, 14 * 3);
  // 04:30 on the 14th in Tokyo, 14:30 on the 13th in New York.
  assert.ok(keys.some((k) => k.marketId === "highest-temperature-in-tokyo-on-december-14-2026" && k.lead === 0));
  assert.ok(keys.some((k) => k.marketId === "highest-temperature-in-nyc-on-december-13-2026" && k.lead === 0));
  assert.ok(!keys.some((k) => k.marketId === "highest-temperature-in-tokyo-on-december-13-2026"));
});

// ---- the signal from mocked upstreams

const NOW = Date.parse("2026-12-13T19:30:00Z"); // 14:30 in New York
function event(city: string, date: string, labels: [string, number][], extra: Record<string, unknown> = {}) {
  return {
    slug: polymarketEventSlug(city, date),
    title: `Highest temperature in ${city} on ${date}?`,
    closed: false,
    resolutionSource: "",
    markets: labels.map(([label, p]) => ({ groupItemTitle: label, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(p), String(1 - p)]), bestBid: p - 0.01, bestAsk: p + 0.01, active: true, closed: false })),
    ...extra,
  };
}
const NYC_LADDER: [string, number][] = [["59°F or below", 0.01], ["60-61°F", 0.06], ["62-63°F", 0.55], ["64-65°F", 0.38], ["66°F or higher", 0.02]];

function mockUpstreams(opts: { metFails?: boolean; gammaFails?: boolean; events?: any[]; metar?: any[] } = {}) {
  const calls: string[] = [];
  const f = (async (u: any) => {
    const url = String(u);
    calls.push(url);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://gamma-api.polymarket.com/events")) {
      if (opts.gammaFails) return json({ error: "down" }, 503);
      const want = new URL(url).searchParams.getAll("slug");
      return json((opts.events ?? []).filter((e) => want.includes(e.slug)));
    }
    if (url.startsWith("https://api.met.no/")) {
      if (opts.metFails) return json({}, 500);
      // 63 F = 17.2 C at 18:00Z on the 14th for every location.
      return json({ properties: { meta: { updated_at: "2026-12-13T18:00:00Z" }, timeseries: [{ time: "2026-12-14T18:00:00Z", data: { instant: { details: { air_temperature: 17.2222 } } } }, { time: "2026-12-13T19:00:00Z", data: { instant: { details: { air_temperature: 12 } } } }] } });
    }
    if (url.startsWith("https://api.weather.gov/points/")) return json({ properties: { forecast: "https://api.weather.gov/gridpoints/OKX/1,1/forecast" } });
    if (url.startsWith("https://api.weather.gov/gridpoints/")) return json({ properties: { updateTime: new Date(NOW - 3600_000).toISOString(), periods: [{ startTime: "2026-12-14T06:00:00-05:00", isDaytime: true, temperature: 63, temperatureUnit: "F" }] } });
    if (url.startsWith("https://aviationweather.gov/api/data/metar")) return json(opts.metar ?? []);
    throw new Error(`unexpected url ${url}`);
  }) as typeof fetch;
  return { fetch: f, calls };
}

test("signal for one market: probabilities sum to 1, model_minus_market = agent - market, disclaimers", async () => {
  S.clearSignalCache();
  const up = mockUpstreams({ events: [event("NYC", "2026-12-14", NYC_LADDER)] });
  const r = await S.buildSignals({ fetch: up.fetch, now: () => NOW }, { city: "NYC", date: "2026-12-14" });
  assert.equal(r.markets.length, 1);
  const m = r.markets[0];
  assert.equal(m.marketId, "highest-temperature-in-nyc-on-december-14-2026");
  assert.equal(m.unit, "F");
  assert.equal(m.forecast.lead, 1);
  assert.deepEqual(m.forecast.sources, { "MET Norway": 63, NWS: 63 });
  // v2: the mixture's sigma is KLGA's calibrated lead-1 sigma per source
  // (data/calibration.json), averaged over the two sources, in F.
  const { calibrationFor } = await import("../src/model-v2.js");
  const cal = S.calibration();
  close(m.forecast.sigma, Math.round(((calibrationFor(cal, "KLGA", "MET Norway", 1, "F").sigma + calibrationFor(cal, "KLGA", "NWS", 1, "F").sigma) / 2) * 100) / 100, 1e-9);
  assert.equal(r.model, "station-blend-gauss-v2");
  close(m.outcomes.reduce((a, o) => a + o.agentProbability, 0), 1, 1e-3);
  close(m.outcomes.reduce((a, o) => a + o.marketProbability!, 0), 1, 1e-3);
  for (const o of m.outcomes) { close(o.model_minus_market!, o.agentProbability - o.marketProbability!, 2e-4); assert.equal(o.edge, o.model_minus_market); }
  // Both sources say 63 F. v2 corrects MET Norway by KLGA's calibrated bias
  // (its hourly-model max runs cool) and keeps NWS's official high as is, so
  // the favourite is 62-63 or 64-65 and nothing further out.
  const fav = m.outcomes.reduce((a, o) => (o.agentProbability > a.agentProbability ? o : a));
  assert.ok(["62-63°F", "64-65°F"].includes(fav.label), fav.label);
  const p = Object.fromEntries(m.outcomes.map((o) => [o.label, o.agentProbability]));
  assert.ok(p["62-63°F"] + p["64-65°F"] > 0.5);
  assert.equal(m.closesAt, "2026-12-15T05:00:00.000Z");
  assert.ok(m.largest_difference === null || m.largest_difference.model_minus_market > 0);
  assert.equal(r.model_track_record.kind, "backtest");
  assert.equal(r.model_track_record.backtest_period, "2026-12-01 to 2026-12-14");
  assert.equal(r.model_track_record.model_brier, 0.543);
  assert.equal(r.model_track_record.market_brier, 0.4236);
  assert.equal(r.model_track_record.cases, 772);
  assert.equal(r.model_track_record.markets, 193);
  assert.equal(r.model_track_record.cities, 14);
  assert.equal(r.model_track_record.snapshot_times.length, 4);
  assert.equal(r.model_track_record.cases, r.model_track_record.markets * r.model_track_record.snapshot_times.length);
  assert.equal(r.model_track_record.lower_is_better, true);
  // The market is better (lower Brier), and the record says so.
  assert.ok(r.model_track_record.market_brier < r.model_track_record.model_brier);
  assert.equal(r.model_track_record.better, "market");
  assert.equal(r.model_track_record.model, r.model);
  assert.match(r.model_track_record.note, /Backtest only/);
  assert.match(r.model_track_record.note, /market \(0\.4236\) scored better than the model \(0\.5430\)/);
  assert.match(r.model_track_record.note, /Not a trading signal/);
  assert.match(r.disclaimer, /Not financial advice/);
  assert.match(r.disclaimer, /Not affiliated with Polymarket/);
  assert.ok(!up.calls.some((u) => /meteo/i.test(u)), "no non-commercial source");
});

test("same-day signal applies the observed METAR high", async () => {
  S.clearSignalCache();
  const up = mockUpstreams({
    events: [event("NYC", "2026-12-13", NYC_LADDER)],
    // 18.3 C -> 65 F, routine report at 18:51Z (13:51 in New York).
    metar: [{ icaoId: "KLGA", metarType: "METAR", obsTime: Math.floor(Date.parse("2026-12-13T18:51:00Z") / 1000), rawOb: "KLGA 131851Z 20010KT 10SM FEW250 18/04 A3002 RMK AO2 SLP165 T01830039" }],
  });
  const r = await S.buildSignals({ fetch: up.fetch, now: () => NOW }, { city: "NYC", date: "2026-12-13" });
  const m = r.markets[0];
  assert.equal(m.observedHigh, 65);
  assert.equal(m.forecast.lead, 0);
  const p = Object.fromEntries(m.outcomes.map((o) => [o.label, o.agentProbability]));
  // Everything below 64.5 F is impossible (floored at 0.1%).
  for (const l of ["59°F or below", "60-61°F", "62-63°F"]) assert.ok(p[l] <= 0.0011, `${l} ${p[l]}`);
  close(p["64-65°F"] + p["66°F or higher"], 1, 0.005);
});

test("markets that cannot be priced are skipped with a reason, not failed", async () => {
  S.clearSignalCache();
  const closed = event("NYC", "2026-12-14", NYC_LADDER, { closed: true });
  const up = mockUpstreams({ events: [closed] });
  const r = await S.buildSignals({ fetch: up.fetch, now: () => NOW });
  assert.equal(r.markets.length, 0);
  assert.equal(r.skipped.length, 42);
  assert.ok(r.skipped.some((s) => s.reason === "market closed"));
  assert.ok(r.skipped.some((s) => s.reason === "no Polymarket event"));
});

test("a day that has already ended locally is not priced (outcome may be known)", async () => {
  S.clearSignalCache();
  const up = mockUpstreams({ events: [event("Tokyo", "2026-12-13", [["8°C or below", 0.5], ["9°C or higher", 0.5]])] });
  const r = await S.buildSignals({ fetch: up.fetch, now: () => NOW }, { city: "Tokyo", date: "2026-12-13" });
  assert.equal(r.markets.length, 0);
  assert.match(r.skipped[0].reason, /local day already over/);
});

test("upstream failures: gamma down throws; MET down falls back to NWS; no source skips", async () => {
  S.clearSignalCache();
  await assert.rejects(S.buildSignals({ fetch: mockUpstreams({ gammaFails: true }).fetch, now: () => NOW }), /gamma/);
  S.clearSignalCache();
  const r = await S.buildSignals({ fetch: mockUpstreams({ metFails: true, events: [event("NYC", "2026-12-14", NYC_LADDER), event("London", "2026-12-14", [["11°C or below", 0.5], ["12°C or higher", 0.5]])] }).fetch, now: () => NOW });
  const nyc = r.markets.find((m) => m.city === "NYC")!;
  assert.deepEqual(nyc.forecast.sources, { NWS: 63 });
  assert.ok(nyc.warnings.some((w) => /MET Norway unavailable/.test(w)));
  // London has only MET Norway: skipped, not a crash.
  assert.ok(r.skipped.some((s) => s.marketId === "highest-temperature-in-london-on-december-14-2026" && /no forecast source/.test(s.reason)));
});

test("incomplete market prices: agent probabilities still served, difference null", async () => {
  S.clearSignalCache();
  const ev = event("NYC", "2026-12-14", NYC_LADDER);
  ev.markets[1].outcomePrices = "[]";
  const r = await S.buildSignals({ fetch: mockUpstreams({ events: [ev] }).fetch, now: () => NOW }, { city: "NYC", date: "2026-12-14" });
  const m = r.markets[0];
  assert.ok(m.outcomes.every((o) => o.model_minus_market === null && o.edge === null && o.marketProbability === null));
  assert.equal(m.bestEdge, null);
  assert.ok(m.warnings.some((w) => /prices incomplete/.test(w)));
});

test("forecasts are cached and a failed fetch is not cached", async () => {
  S.clearSignalCache();
  let metOk = false;
  const base = mockUpstreams({ events: [event("London", "2026-12-14", [["11°C or below", 0.5], ["12°C or higher", 0.5]])] });
  let metCalls = 0;
  const f = (async (u: any, i: any) => {
    if (String(u).startsWith("https://api.met.no/")) {
      metCalls++;
      if (!metOk) return new Response("{}", { status: 500 });
    }
    return base.fetch(u, i);
  }) as typeof fetch;
  const only = { city: "London", date: "2026-12-14" };
  // Every forecast failed: the whole call fails (the route answers 502, unsettled).
  await assert.rejects(S.buildSignals({ fetch: f, now: () => NOW }, only), /forecast sources unavailable/);
  metOk = true;
  const r2 = await S.buildSignals({ fetch: f, now: () => NOW + 1000 }, only);
  assert.equal(r2.markets.length, 1, "failure was not cached");
  const before = metCalls;
  await S.buildSignals({ fetch: f, now: () => NOW + 2000 }, only);
  assert.equal(metCalls, before, "success was cached");
  await S.buildSignals({ fetch: f, now: () => NOW + S.FORECAST_CACHE_MS + 5000 }, only);
  assert.equal(metCalls, before + 1, "cache expires");
});
