// Model "station-intraday-v3": v2 (src/model-v2.ts) with an empirically
// calibrated same-day step. Pure functions only (no network), so the live
// signal and the offline backtest run the same math.
//
// What changed from v2 (why: scripts/calibrate-intraday.ts measured v2's
// same-day assumptions against a month of METARs and archived model runs):
//   1. Same-day spread is measured, not assumed. v2 dressed the rest-of-day
//      high R with the station's full-day lead-0 sigma times an ad hoc
//      sqrt(heating hours left / 8) factor (floor 0.35). Measured, the error of
//      R around its nudged forecast centre barely depends on the station's
//      full-day sigma (LA: calibrated 2.0 C, measured 1.1 C) and does not
//      collapse after the peak (about 0.8 C in the evening, where v2 used
//      about 0.4 C). v3 reads R's bias and sigma from a table by forecast
//      source and station local hour (data/intraday-calibration.json).
//   2. Same-day bias. The hourly model max for the hours left runs about
//      0.3 C colder than the METAR max that follows for the MET Norway
//      (ECMWF) series even after v2's daily bias removal, and close to 0 for
//      the NWS (NBM) series. The table carries that per source.
//   3. The observed max so far is a hard floor, as in v2: the final high is
//      max(O, R), outcomes entirely below O get 0 before the 0.1% floor, and
//      the outcome holding O gets P(R < its upper edge). O keeps METAR's
//      tenths of a degree C and the market's half-up whole-degree rounding.
//   4. Before the market's day (lead >= 1) v3 is v2: the full-day model is
//      unchanged (it is calibrated out of sample, just less sharp than the
//      market; see CHANGES.md).
//   5. Optional market blend: p = (1 - w) * model + w * market, off unless a
//      weight is given (marketBlend). Reported by the backtest, not used by
//      the live signal unless configured.
//
// Result (scripts/backtest.ts --markets, CHANGES.md): on 2026-12 Polymarket
// markets v3 is not significantly better than v2 on the day, so v2 stays the
// default; v3 is selected with SIGNAL_MODEL=station-intraday-v3.
//
// Not financial advice. Not affiliated with Polymarket.
import { readFileSync } from "node:fs";
import type { Unit } from "./briefing.js";
import { extraBias } from "./station-bias.js";
import { calibrationFor, maxBucketProbabilities, observedFloor, restOfDayCentre, v2Probabilities, type Component, type Outcome, type V2Input, type V2Output } from "./model-v2.js";

export const MODEL_V3_ID = "station-intraday-v3";

export interface IntradayCalibration {
  version: 1;
  model: string;
  generatedAt: string;
  window: { start: string; end: string };
  method: string;
  // Start hours (station local time) of the table's buckets, ascending, the
  // first 0. A local hour h uses the last bucket starting at or before h.
  hours: number[];
  // source -> bias (C, observed rest-of-day max minus the nudged forecast
  // centre) and sigma (C) per bucket. "default" covers unknown sources.
  sources: Record<string, { bias: number[]; sigma: number[]; n: number[] }>;
}

// Used when data/intraday-calibration.json is missing: flat values close to
// the fitted ones (2026-11 window).
export const FALLBACK_INTRADAY: IntradayCalibration = {
  version: 1,
  model: MODEL_V3_ID,
  generatedAt: "",
  window: { start: "", end: "" },
  method: "none (no intraday calibration file); flat defaults",
  hours: [0],
  sources: { default: { bias: [0.2], sigma: [1.0], n: [0] } },
};

export function loadIntradayCalibration(path: URL = new URL("../data/intraday-calibration.json", import.meta.url)): IntradayCalibration {
  try {
    const c = JSON.parse(readFileSync(path, "utf8"));
    const ok =
      c?.version === 1 &&
      Array.isArray(c?.hours) &&
      c.hours[0] === 0 &&
      c?.sources &&
      Object.values(c.sources).every((s: any) => Array.isArray(s?.bias) && Array.isArray(s?.sigma) && s.bias.length === c.hours.length && s.sigma.length === c.hours.length && s.sigma.every((x: number) => x > 0));
    return ok ? (c as IntradayCalibration) : FALLBACK_INTRADAY;
  } catch {
    return FALLBACK_INTRADAY;
  }
}

// Bias and sigma of the rest-of-day high for one source at a local hour, in
// the market unit (the bias is a temperature difference, so F = 1.8 x C).
export function intradayFor(cal: IntradayCalibration, source: string, localHour: number, unit: Unit): { bias: number; sigma: number } {
  const row = cal.sources[source] ?? cal.sources.default ?? Object.values(cal.sources)[0];
  let i = 0;
  for (let k = 0; k < cal.hours.length; k++) if (cal.hours[k] <= localHour) i = k;
  const f = unit === "F" ? 1.8 : 1;
  return { bias: row.bias[i] * f, sigma: Math.max(row.sigma[i], 0.1) * f };
}

export interface V3Input extends V2Input {
  intraday: IntradayCalibration;
}

export function v3Probabilities(input: V3Input, outcomes: Outcome[]): V2Output | null {
  const { icao, unit, lead, now, dayEnd, localHour, sources, observed, calibration, intraday, stationBias } = input;
  if (lead !== 0) return v2Probabilities(input, outcomes);
  const withHourly = sources.filter((s) => s.hourly?.length);
  if (!withHourly.length) return v2Probabilities(input, outcomes);
  const toUnit = (tenthsC: number) => (unit === "F" ? (tenthsC * 9) / 50 + 32 : tenthsC / 10);
  const hasObs = !!observed && Number.isFinite(observed.maxTenthsC);
  const floor = hasObs ? observedFloor(observed!.maxTenthsC, unit) : -Infinity;
  const latest = hasObs && observed!.latestAt !== null && observed!.latestTenthsC !== null ? { at: observed!.latestAt, value: toUnit(observed!.latestTenthsC) } : null;
  const comps: Component[] = [];
  for (const s of withHourly) {
    const cal = calibrationFor(calibration, icao, s.source, 0, unit);
    const t = intradayFor(intraday, s.source, localHour, unit);
    const mu = restOfDayCentre({ hourly: s.hourly!, now, dayEnd, bias: cal.bias + extraBias(stationBias, s.source, 0, unit), latest });
    // No forecast hour left today: nothing can beat the observed high.
    if (mu === null) {
      if (!hasObs) continue;
      comps.push({ mu: floor - 50 * t.sigma, sigma: t.sigma, weight: 1 });
    } else comps.push({ mu: mu + t.bias, sigma: t.sigma, weight: 1 });
  }
  if (!comps.length) return v2Probabilities(input, outcomes);
  const w = comps.reduce((a, c) => a + c.weight, 0);
  return {
    probabilities: maxBucketProbabilities(comps, outcomes, floor),
    components: comps,
    mode: hasObs ? "same-day-observed" : "same-day-fallback",
    floor: hasObs ? floor : null,
    sigma: comps.reduce((a, c) => a + c.sigma * c.weight, 0) / w,
    high: Math.max(hasObs ? floor : -Infinity, comps.reduce((a, c) => a + c.mu * c.weight, 0) / w),
  };
}

// Shrink model probabilities toward the market's: (1 - w) * model + w * market.
// Returns the model unchanged when w is 0 or the market is missing.
export function marketBlend(model: number[], market: number[] | null, w: number): number[] {
  if (!market || market.length !== model.length || !(w > 0)) return model;
  const k = Math.min(1, w);
  return model.map((p, i) => (1 - k) * p + k * market[i]);
}
