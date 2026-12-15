// Model v2: bracket math for the final high max(observed, rest of day),
// rounding of the observed high, same-day sigma shrink, the rest-of-day
// centre, calibration lookup and the assembled same-day signal (offline).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const M = await import("../src/model-v2.js");
const S = await import("../src/signal.js");
const { marketDegrees } = await import("../src/market.js");
const { polymarketEventSlug } = await import("../src/stations.js");

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b} (eps ${eps})`);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const LADDER = [
  { low: null, high: 77 },
  { low: 78, high: 79 },
  { low: 80, high: 81 },
  { low: 82, high: 83 },
  { low: 84, high: 85 },
  { low: 86, high: null },
];
const H = 3600_000;

test("no observation: plain normal integration over whole-degree edges, sums to 1", () => {
  const ps = M.maxBucketProbabilities([{ mu: 81, sigma: 2, weight: 1 }], LADDER);
  close(sum(ps), 1, 1e-9);
  close(ps[2], M.phi((81.5 - 81) / 2) - M.phi((79.5 - 81) / 2));
  close(ps[0], M.phi((77.5 - 81) / 2));
  close(ps[5], 1 - M.phi((85.5 - 81) / 2));
  // Same as v1 with no observation.
  const v1 = S.bucketProbabilities([{ value: 81, weight: 1 }], LADDER, 2);
  ps.forEach((p, i) => close(p, v1[i], 1e-12));
});

test("observed high: brackets below are 0, the holding bracket gets P(R < its top), the rest P(R in bracket)", () => {
  const floor = 80.96; // 27.2 C
  const c = { mu: 82, sigma: 1.5, weight: 1 };
  const ps = M.maxBucketProbabilities([c], LADDER, floor);
  assert.equal(ps[0], 0);
  assert.equal(ps[1], 0);
  close(ps[2], M.phi((81.5 - 82) / 1.5));
  close(ps[3], M.phi((83.5 - 82) / 1.5) - M.phi((81.5 - 82) / 1.5));
  close(sum(ps), 1, 1e-9);
  // Rest of day far below the observed high: all on the observed bracket.
  const done = M.maxBucketProbabilities([{ mu: 70, sigma: 1, weight: 1 }], LADDER, floor);
  close(done[2], 1, 1e-9);
  close(sum(done), 1, 1e-9);
  // Mixture weights are normalised; unusable components are ignored.
  const mix = M.maxBucketProbabilities([{ mu: 70, sigma: 1, weight: 3 }, { mu: 90, sigma: 1, weight: 1 }, { mu: NaN, sigma: 1, weight: 1 }, { mu: 80, sigma: 0, weight: 1 }], LADDER, floor);
  close(mix[2], 0.75, 1e-6);
  close(mix[5], 0.25, 1e-3);
  assert.deepEqual(M.maxBucketProbabilities([], LADDER, floor), [0, 0, 0, 0, 0, 0]);
});

test("observed floor stays in the whole-degree bin the market's half-up rounding gives", () => {
  close(M.observedFloor(183, "F"), 64.94, 1e-9); // 18.3 C -> 64.94 F -> 65
  close(M.observedFloor(25, "F"), 36.5, 1e-9); // 2.5 C = 36.5 F exactly -> 37
  close(M.observedFloor(25, "C"), 2.5, 1e-9); // -> 3
  close(M.observedFloor(-5, "C"), -0.5, 1e-9); // -0.5 C -> 0
  for (const unit of ["F", "C"] as const)
    for (let t = -300; t <= 450; t++) {
      const f = M.observedFloor(t, unit);
      const d = marketDegrees(t, unit);
      assert.ok(f >= d - 0.5 && f < d + 0.5, `${t} ${unit}: ${f} not in bin of ${d}`);
    }
});

test("an observed high exactly on a bracket edge counts in the upper bracket", () => {
  // 26.4 C = 79.52 F -> 80: bracket 80-81 holds it, 78-79 is impossible.
  const ps = M.maxBucketProbabilities([{ mu: 70, sigma: 1, weight: 1 }], LADDER, M.observedFloor(264, "F"));
  assert.equal(ps[1], 0);
  close(ps[2], 1, 1e-9);
});

test("same-day sigma shrinks through the afternoon and is floored in the evening", () => {
  assert.equal(M.sameDaySigmaFactor(6), 1);
  assert.equal(M.sameDaySigmaFactor(9), 1);
  close(M.sameDaySigmaFactor(15), 0.5);
  assert.equal(M.sameDaySigmaFactor(17), M.SHRINK_MIN);
  assert.equal(M.sameDaySigmaFactor(22), M.SHRINK_MIN);
  for (let h = 0; h < 23.5; h += 0.5) assert.ok(M.sameDaySigmaFactor(h + 0.5) <= M.sameDaySigmaFactor(h));
});

test("rest-of-day centre: only hours left in the day, nudged by the latest obs gap, bias elsewhere", () => {
  const t0 = Date.parse("2026-12-13T20:00:00Z");
  const hourly = [-2, -1, 0, 1, 2, 3, 4].map((k, i) => ({ at: t0 + k * H, value: [70, 72, 74, 73, 71, 69, 68][i] }));
  const dayEnd = t0 + 3.5 * H;
  // No observation: max of hours in (now, dayEnd) minus bias.
  close(M.restOfDayCentre({ hourly, now: t0, dayEnd, bias: -1 })!, 74);
  // Latest observation 2 below the forecast at that hour: the gap fades with tau.
  const latest = { at: t0, value: 72 };
  const w = Math.exp(-1 / M.NOWCAST_TAU_H);
  close(M.restOfDayCentre({ hourly, now: t0, dayEnd, bias: 0, latest })!, Math.max(73 - 2 * w, 71 - 2 * Math.exp(-2 / M.NOWCAST_TAU_H), 69 - 2 * Math.exp(-3 / M.NOWCAST_TAU_H)));
  // Hours after the local day ends never count; none left -> null.
  assert.equal(M.restOfDayCentre({ hourly, now: t0 + 4 * H, dayEnd: t0 + 4.5 * H, bias: 0 }), null);
  close(M.interpolate(hourly, t0 + 0.5 * H)!, 73.5);
  assert.equal(M.interpolate(hourly, t0 + 10 * H), null);
});

const CAL: import("../src/model-v2.js").Calibration = {
  version: 1,
  model: "station-blend-gauss-v2",
  generatedAt: "",
  window: { start: "", end: "" },
  method: "test",
  minDays: 20,
  defaults: { sigmaC: [1.1, 1.4, 1.5, 1.7] },
  stations: {
    KMIA: { "MET Norway": [{ bias: -0.5, sigma: 0.8, n: 60 }, { bias: -1, sigma: 1, n: 60 }, null], NWS: [{ bias: 0, sigma: 0.9, n: 5 }, null, null] },
  },
};

test("calibration lookup: station entry in the market unit, defaults when thin or missing", () => {
  assert.deepEqual(M.calibrationFor(CAL, "KMIA", "MET Norway", 1, "C"), { bias: -1, sigma: 1, calibrated: true });
  const f = M.calibrationFor(CAL, "KMIA", "MET Norway", 0, "F");
  close(f.bias, -0.9);
  close(f.sigma, 1.44);
  // n below minDays, null entry, unknown station: global default, no bias.
  assert.deepEqual(M.calibrationFor(CAL, "KMIA", "NWS", 0, "C"), { bias: 0, sigma: 1.1, calibrated: false });
  assert.deepEqual(M.calibrationFor(CAL, "KMIA", "MET Norway", 2, "C"), { bias: 0, sigma: 1.5, calibrated: false });
  assert.deepEqual(M.calibrationFor(CAL, "XXXX", "MET Norway", 7, "C"), { bias: 0, sigma: 1.7, calibrated: false });
  // The committed file loads and has every settlement station.
  const real = M.loadCalibration();
  assert.equal(real.version, 1);
  for (const icao of ["KLGA", "KMIA", "EGLC", "RJTT"]) assert.ok(real.stations[icao]?.["MET Norway"], icao);
  assert.equal(M.loadCalibration(new URL("file:///nonexistent/calibration.json")).method.startsWith("none"), true);
});

test("full day: the bias shifts the centre (not for NWS's official high), sigma from the calibration", () => {
  const base = { icao: "KMIA", unit: "F" as const, lead: 1, now: 0, dayEnd: 1, localHour: 12, calibration: CAL };
  const out = M.v2Probabilities({ ...base, sources: [{ source: "MET Norway", high: 80 }] }, LADDER)!;
  assert.equal(out.mode, "full-day");
  close(out.components[0].mu, 81.8);
  close(out.components[0].sigma, 1.8);
  const nws = M.v2Probabilities({ ...base, lead: 0, sources: [{ source: "MET Norway", high: null }, { source: "NWS", high: 80, dailyBias: false }] }, LADDER)!;
  close(nws.components[0].mu, 80);
  assert.equal(M.v2Probabilities({ ...base, sources: [{ source: "MET Norway", high: null }] }, LADDER), null);
});

test("same day after the peak: the observed bracket dominates (the Miami case)", () => {
  // 15:00 in Miami, high so far 27.2 C (81 F), forecast cooling off.
  const now = Date.parse("2026-12-13T20:00:00Z");
  const dayEnd = Date.parse("2026-12-14T05:00:00Z");
  const hourly = Array.from({ length: 12 }, (_, i) => ({ at: now - 2 * H + i * H, value: 81 - i * 0.6 }));
  const input = { icao: "KMIA", unit: "F" as const, lead: 0, now, dayEnd, localHour: 15, calibration: CAL, sources: [{ source: "MET Norway", high: 83, hourly }], observed: { maxTenthsC: 272, latestAt: now - 0.15 * H, latestTenthsC: 267 } };
  const out = M.v2Probabilities(input, LADDER)!;
  assert.equal(out.mode, "same-day-observed");
  assert.equal(out.probabilities[0], 0);
  assert.equal(out.probabilities[1], 0);
  assert.ok(out.probabilities[2] > 0.95, String(out.probabilities[2]));
  close(sum(out.probabilities), 1, 1e-9);
  // In the morning, with the same observation, much more stays above it.
  const morning = M.v2Probabilities({ ...input, localHour: 9, sources: [{ source: "MET Norway", high: 83, hourly: hourly.map((p, i) => ({ ...p, value: 80 + i * 0.4 })) }] }, LADDER)!;
  assert.ok(morning.probabilities[2] < 0.6, String(morning.probabilities[2]));
  // No hourly forecast: v1's truncation rule with the calibrated sigma.
  const fb = M.v2Probabilities({ ...input, sources: [{ source: "MET Norway", high: 83 }] }, LADDER)!;
  assert.equal(fb.mode, "same-day-fallback");
  assert.equal(fb.probabilities[1], 0);
  close(sum(fb.probabilities), 1, 1e-9);
  // Day over in the forecast (no hour left): everything on the observed bracket.
  const late = M.v2Probabilities({ ...input, now: dayEnd - 600_000, localHour: 23.8 }, LADDER)!;
  close(late.probabilities[2], 1, 1e-9);
});

test("signalForMarket: same-day market uses METAR max and latest reading; model id is v2; JSON shape unchanged", () => {
  const now = Date.parse("2026-12-13T20:00:00Z"); // 15:00 in Miami
  const labels = ["77°F or below", "78-79°F", "80-81°F", "82-83°F", "84-85°F", "86°F or higher"];
  const event = {
    slug: polymarketEventSlug("Miami", "2026-12-13"),
    title: "Highest temperature in Miami on December 13?",
    closed: false,
    resolutionSource: "",
    markets: labels.map((l, i) => ({ groupItemTitle: l, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String([0.01, 0.02, 0.9, 0.05, 0.01, 0.01][i]), "0.5"]) })),
  };
  const hourly = Array.from({ length: 12 }, (_, i) => ({ at: now - 2 * H + i * H, c: 27 - i * 0.35 }));
  const metars = [
    { icaoId: "KMIA", metarType: "METAR", obsTime: (now - 2.15 * H) / 1000, rawOb: "KMIA 131753Z 09010KT 10SM FEW030 27/19 A3010 RMK AO2 T02720189" },
    { icaoId: "KMIA", metarType: "METAR", obsTime: (now - 0.15 * H) / 1000, rawOb: "KMIA 131953Z 09010KT 10SM FEW030 27/19 A3010 RMK AO2 T02670189" },
    { icaoId: "KMIA", metarType: "SPECI", obsTime: (now - 0.5 * H) / 1000, rawOb: "SPECI KMIA 131930Z 09010KT 10SM 30/19 A3010" },
  ];
  const obs = S.observationsFrom(metars, "KMIA", "2026-12-13", "America/New_York", now)!;
  assert.deepEqual(obs, { maxTenthsC: 272, latestAt: now - 0.15 * H, latestTenthsC: 267 });
  const r = S.signalForMarket({ city: "Miami", date: "2026-12-13", event, sources: [{ source: "MET Norway", highs: { "2026-12-13": 28.3 }, updatedAt: null, hourly }], observedHigh: 81, observations: obs, calibration: CAL, now });
  const sig = r.signal!;
  assert.deepEqual(Object.keys(sig).sort(), ["bestEdge", "largest_difference", "city", "closesAt", "date", "forecast", "leadHours", "marketId", "observedHigh", "outcomes", "question", "station", "timezone", "unit", "url", "warnings"].sort());
  assert.deepEqual(Object.keys(sig.forecast).sort(), ["high", "lead", "sigma", "sources", "unit"]);
  assert.equal(sig.observedHigh, 81);
  const p = Object.fromEntries(sig.outcomes.map((o) => [o.label, o.agentProbability]));
  assert.ok(p["80-81°F"] > 0.9, String(p["80-81°F"]));
  assert.ok(p["78-79°F"] <= 0.0011 && p["77°F or below"] <= 0.0011);
  close(sum(sig.outcomes.map((o) => o.agentProbability)), 1, 1e-3);
  assert.equal(S.MODEL_ID, "station-blend-gauss-v2");
});

test("NWS hourly and MET hourly parsing", () => {
  const n = S.nwsHourly({ properties: { periods: [{ startTime: "2026-12-13T15:00:00-05:00", temperature: 68, temperatureUnit: "F" }, { startTime: "bad", temperature: 1 }] } });
  assert.equal(n.length, 1);
  close(n[0].c, 20);
  assert.equal(n[0].at, Date.parse("2026-12-13T20:00:00Z"));
  const m = S.metHourly({ properties: { timeseries: [{ time: "2026-12-13T20:00:00Z", data: { instant: { details: { air_temperature: 21.5 } } } }, { time: "2026-12-13T21:00:00Z", data: { instant: { details: { air_temperature: 999 } } } }] } });
  assert.deepEqual(m, [{ at: Date.parse("2026-12-13T20:00:00Z"), c: 21.5 }]);
});
