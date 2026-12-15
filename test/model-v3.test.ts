// Model v3: intraday table lookup, the observed max as a hard floor, whole-
// degree rounding of the floor, v2 unchanged before the market's day, the
// market blend and the SIGNAL_MODEL / SIGNAL_MARKET_BLEND config (offline).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const M2 = await import("../src/model-v2.js");
const M3 = await import("../src/model-v3.js");
const S = await import("../src/signal.js");
const { polymarketEventSlug } = await import("../src/stations.js");

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b} (eps ${eps})`);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const H = 3600_000;
const LADDER = [
  { low: null, high: 77 },
  { low: 78, high: 79 },
  { low: 80, high: 81 },
  { low: 82, high: 83 },
  { low: 84, high: 85 },
  { low: 86, high: null },
];
const CAL: import("../src/model-v2.js").Calibration = {
  version: 1,
  model: "station-blend-gauss-v2",
  generatedAt: "",
  window: { start: "", end: "" },
  method: "test",
  minDays: 20,
  defaults: { sigmaC: [1.1, 1.4, 1.5, 1.7] },
  stations: { KMIA: { "MET Norway": [{ bias: -0.5, sigma: 0.8, n: 60 }, { bias: -1, sigma: 1, n: 60 }, null] } },
};
const INTRA: import("../src/model-v3.js").IntradayCalibration = {
  version: 1,
  model: "station-intraday-v3",
  generatedAt: "",
  window: { start: "", end: "" },
  method: "test",
  hours: [0, 12, 18],
  sources: {
    "MET Norway": { bias: [0.4, 0.3, 0.5], sigma: [1.2, 0.8, 0.6], n: [100, 100, 100] },
    default: { bias: [0, 0, 0], sigma: [1, 1, 1], n: [0, 0, 0] },
  },
};

test("intraday table: bucket by local hour, F scales bias and sigma by 1.8, unknown source uses default", () => {
  assert.deepEqual(M3.intradayFor(INTRA, "MET Norway", 11.9, "C"), { bias: 0.4, sigma: 1.2 });
  assert.deepEqual(M3.intradayFor(INTRA, "MET Norway", 12, "C"), { bias: 0.3, sigma: 0.8 });
  const f = M3.intradayFor(INTRA, "MET Norway", 20, "F");
  close(f.bias, 0.9);
  close(f.sigma, 1.08);
  assert.deepEqual(M3.intradayFor(INTRA, "NWS", 13, "C"), { bias: 0, sigma: 1 });
});

test("committed intraday calibration loads and is well formed; a missing file gives the flat fallback", () => {
  const real = M3.loadIntradayCalibration();
  assert.equal(real.version, 1);
  assert.equal(real.hours[0], 0);
  for (const s of ["MET Norway", "NWS", "default"]) {
    assert.ok(real.sources[s], s);
    assert.equal(real.sources[s].sigma.length, real.hours.length);
    assert.ok(real.sources[s].sigma.every((x) => x > 0.2 && x < 3), s);
  }
  assert.equal(M3.loadIntradayCalibration(new URL("file:///nonexistent/intraday.json")), M3.FALLBACK_INTRADAY);
});

test("before the market's day v3 is exactly v2", () => {
  const base = { icao: "KMIA", unit: "F" as const, lead: 1, now: 0, dayEnd: 1, localHour: 12, calibration: CAL, sources: [{ source: "MET Norway", high: 80 }] };
  const v2 = M2.v2Probabilities(base, LADDER)!;
  const v3 = M3.v3Probabilities({ ...base, intraday: INTRA }, LADDER)!;
  assert.deepEqual(v3, v2);
});

// 15:00 in Miami: high so far 27.2 C (80.96 F, bracket 80-81), forecast cooling.
const now = Date.UTC(2026, 11, 13, 20, 0);
const dayEnd = Date.UTC(2026, 11, 14, 5, 0);
const hourly = Array.from({ length: 12 }, (_, i) => ({ at: now - 2 * H + i * H, value: 81 - i * 0.6 }));
const sameDay = {
  icao: "KMIA",
  unit: "F" as const,
  lead: 0,
  now,
  dayEnd,
  localHour: 15,
  calibration: CAL,
  intraday: INTRA,
  sources: [{ source: "MET Norway", high: 83, hourly }],
  observed: { maxTenthsC: 272, latestAt: now - 0.15 * H, latestTenthsC: 267 },
};

test("same day: observed max is a hard floor, sigma and bias come from the table", () => {
  const out = M3.v3Probabilities(sameDay, LADDER)!;
  assert.equal(out.mode, "same-day-observed");
  assert.equal(out.probabilities[0], 0);
  assert.equal(out.probabilities[1], 0);
  close(sum(out.probabilities), 1, 1e-9);
  close(out.components[0].sigma, 0.8 * 1.8);
  const centre = M2.restOfDayCentre({ hourly, now, dayEnd, bias: -0.9, latest: { at: now - 0.15 * H, value: (267 * 9) / 50 + 32 } })!;
  close(out.components[0].mu, centre + 0.3 * 1.8);
  assert.ok(out.probabilities[2] > 0.8, String(out.probabilities[2]));
  // No forecast hour left: everything on the bracket holding the observed max.
  const late = M3.v3Probabilities({ ...sameDay, now: dayEnd - 600_000, localHour: 23.8 }, LADDER)!;
  close(late.probabilities[2], 1, 1e-9);
  // No hourly forecast at all: falls back to v2.
  const noHourly = { ...sameDay, sources: [{ source: "MET Norway", high: 83 }] };
  assert.deepEqual(M3.v3Probabilities(noHourly, LADDER), M2.v2Probabilities(noHourly, LADDER));
});

test("same day: the floor uses the market's half-up rounding of tenths of C", () => {
  // 18.3 C = 64.94 F rounds to 65: bracket 64-65 holds it, 62-63 is impossible.
  const ladder = [{ low: null, high: 61 }, { low: 62, high: 63 }, { low: 64, high: 65 }, { low: 66, high: null }];
  const cold = hourly.map((p) => ({ ...p, value: 55 }));
  const out = M3.v3Probabilities({ ...sameDay, sources: [{ source: "MET Norway", high: 60, hourly: cold }], observed: { maxTenthsC: 183, latestAt: now - H, latestTenthsC: 150 } }, ladder)!;
  assert.equal(out.probabilities[1], 0);
  close(out.probabilities[2], 1, 1e-6);
  // Celsius ladder: 2.5 C rounds up to 3.
  const c = [{ low: null, high: 2 }, { low: 3, high: 3 }, { low: 4, high: null }];
  const outC = M3.v3Probabilities({ ...sameDay, unit: "C", sources: [{ source: "MET Norway", high: 0, hourly: cold.map((p) => ({ ...p, value: -5 })) }], observed: { maxTenthsC: 25, latestAt: now - H, latestTenthsC: 0 } }, c)!;
  assert.equal(outC.probabilities[0], 0);
  close(outC.probabilities[1], 1, 1e-6);
});

test("market blend: convex mix, identity at w = 0 or without a market", () => {
  const m = [0.2, 0.8];
  const k = [0.6, 0.4];
  assert.deepEqual(M3.marketBlend(m, k, 0), m);
  assert.deepEqual(M3.marketBlend(m, null, 0.5), m);
  assert.deepEqual(M3.marketBlend(m, [1], 0.5), m);
  M3.marketBlend(m, k, 0.25).forEach((p, i) => close(p, 0.75 * m[i] + 0.25 * k[i]));
  assert.deepEqual(M3.marketBlend(m, k, 3), k);
});

test("model config from the environment: v2 by default, v3 and the blend on request", () => {
  assert.deepEqual(S.modelConfig({}), { model: "station-blend-gauss-v2", blend: 0, stationBias: false, id: "station-blend-gauss-v2" });
  assert.deepEqual(S.modelConfig({ SIGNAL_MODEL: "station-intraday-v3" }), { model: "station-intraday-v3", blend: 0, stationBias: false, id: "station-intraday-v3" });
  assert.deepEqual(S.modelConfig({ SIGNAL_MODEL: "station-intraday-v3", SIGNAL_MARKET_BLEND: "0.5" }), { model: "station-intraday-v3", blend: 0.5, stationBias: false, id: "station-intraday-v3+market0.5" });
  assert.deepEqual(S.modelConfig({ SIGNAL_MODEL: "nope", SIGNAL_MARKET_BLEND: "abc" }), { model: "station-blend-gauss-v2", blend: 0, stationBias: false, id: "station-blend-gauss-v2" });
  assert.equal(S.modelConfig({ SIGNAL_MARKET_BLEND: "7" }).blend, 1);
  assert.ok(S.methodFor(S.modelConfig({ SIGNAL_MODEL: "station-intraday-v3", SIGNAL_MARKET_BLEND: "0.25" })).includes("0.75 x model + 0.25 x market"));
});

test("signalForMarket routes to v3 and applies the blend when configured", () => {
  const labels = ["77°F or below", "78-79°F", "80-81°F", "82-83°F", "84-85°F", "86°F or higher"];
  const prices = [0.01, 0.02, 0.5, 0.45, 0.01, 0.01];
  const event = {
    slug: polymarketEventSlug("Miami", "2026-12-13"),
    title: "Highest temperature in Miami on December 13?",
    closed: false,
    resolutionSource: "",
    markets: labels.map((l, i) => ({ groupItemTitle: l, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(prices[i]), "0.5"]) })),
  };
  const hourlyC = hourly.map((p) => ({ at: p.at, c: ((p.value - 32) * 5) / 9 }));
  const args = { city: "Miami", date: "2026-12-13", event, sources: [{ source: "MET Norway" as const, highs: { "2026-12-13": 28.3 }, updatedAt: null, hourly: hourlyC }], observedHigh: 81, observations: sameDay.observed, calibration: CAL, intraday: INTRA, now };
  const v2 = S.signalForMarket({ ...args, model: S.modelConfig({}) }).signal!;
  const v3 = S.signalForMarket({ ...args, model: S.modelConfig({ SIGNAL_MODEL: "station-intraday-v3" }) }).signal!;
  const blended = S.signalForMarket({ ...args, model: S.modelConfig({ SIGNAL_MODEL: "station-intraday-v3", SIGNAL_MARKET_BLEND: "0.5" }) }).signal!;
  assert.notDeepEqual(v2.outcomes.map((o) => o.agentProbability), v3.outcomes.map((o) => o.agentProbability));
  for (const s of [v2, v3, blended]) close(sum(s.outcomes.map((o) => o.agentProbability)), 1, 1e-3);
  // Blend sits halfway between v3 and the market (up to the 0.1% floor and rounding).
  blended.outcomes.forEach((o, i) => close(o.agentProbability, 0.5 * v3.outcomes[i].agentProbability + 0.5 * o.marketProbability!, 2e-3));
  assert.equal(v3.outcomes[0].agentProbability <= 0.0011, true);
});
