// Rolling per-station bias correction (optional, off by default).
//
// data/calibration.json removes each station's average forecast error over a
// fixed window (2026-10-01..11-30). That average drifts: in December v2 ran
// about one outcome too cold at LA, Denver and Tokyo (CHANGES.md). This adds
// a second, rolling correction on top: for each settlement station, forecast
// source and lead, the mean of the last `days` daily residuals
//
//   residual = (forecast max - calibrated bias) - observed METAR max   (C)
//
// shrunk toward 0 as sum / (n + shrink), so a few days barely move it.
// The model subtracts it from the source's forecast exactly where it removes
// the calibrated bias (model-v2.ts, model-v3.ts).
//
// The table is built offline by scripts/station-bias.ts (same archive and
// reading rules as scripts/calibrate.ts) and read from data/station-bias.json
// when SIGNAL_BIAS=station, for the cities in SIGNAL_BIAS_CITIES. Result of the walk-forward backtest that decided
// whether it is on by default: CHANGES.md.
import { readFileSync } from "node:fs";
import type { Calibration } from "./model-v2.js";

export const STATION_BIAS_DAYS = 14;
export const STATION_BIAS_SHRINK = 7;
export const STATION_BIAS_CLIP_C = 8;

// One day's residual for a station, source and lead, C.
export interface DailyResidual {
  date: string; // station local date of the observed high
  residual: number;
}

// Shrunk mean of the residuals of the last `days` local dates strictly before
// `before` (no lookahead: a day counts only once it is over). Residuals are
// clipped to +-STATION_BIAS_CLIP_C so one bad observation cannot swing it.
export function rollingBias(residuals: DailyResidual[], before: string, days = STATION_BIAS_DAYS, shrink = STATION_BIAS_SHRINK): { bias: number; n: number } {
  const startMs = Date.parse(`${before}T00:00:00Z`) - days * 86400_000;
  const xs = residuals
    .filter((r) => r.date < before && Date.parse(`${r.date}T00:00:00Z`) >= startMs && Number.isFinite(r.residual))
    .map((r) => Math.max(-STATION_BIAS_CLIP_C, Math.min(STATION_BIAS_CLIP_C, r.residual)));
  const n = xs.length;
  if (!n) return { bias: 0, n: 0 };
  return { bias: xs.reduce((a, b) => a + b, 0) / (n + Math.max(0, shrink)), n };
}

// Residual of one day: the forecast max with the calibrated bias removed,
// minus the observed max, C. `calBiasC` is the calibration's bias for that
// station, source and lead (0 when it has no entry).
export function residualOf(forecastMaxC: number, observedMaxC: number, calBiasC: number): number {
  return forecastMaxC - calBiasC - observedMaxC;
}

// Calibrated bias in C for a station, source and lead (0 without an entry),
// the same lookup calibrationFor() makes, before unit conversion.
export function calBiasC(cal: Calibration, icao: string, source: string, lead: number): number {
  const e = cal.stations[icao]?.[source]?.[Math.min(Math.max(lead, 0), 2)] ?? null;
  return e && e.n >= cal.minDays && e.sigma > 0 ? e.bias : 0;
}

// Extra bias per source for one station, by lead (index 0 = the market's own
// day, 1 = the day before; later leads use the last entry), C.
export type StationBias = Record<string, number[]>;

export interface StationBiasTable {
  version: 1;
  generatedAt: string;
  asOf: string; // residuals of local dates before this one
  days: number;
  shrink: number;
  method: string;
  // icao -> source -> [{ bias, n } per lead]
  stations: Record<string, Record<string, { bias: number; n: number }[]>>;
}

export function loadStationBias(path: URL = new URL("../data/station-bias.json", import.meta.url)): StationBiasTable | null {
  try {
    const t = JSON.parse(readFileSync(path, "utf8"));
    return t?.version === 1 && t?.stations && typeof t.stations === "object" ? (t as StationBiasTable) : null;
  } catch {
    return null;
  }
}

export function stationBiasFor(table: StationBiasTable | null, icao: string): StationBias | undefined {
  const s = table?.stations[icao];
  if (!s) return undefined;
  const out: StationBias = {};
  for (const [source, leads] of Object.entries(s)) out[source] = leads.map((l) => (Number.isFinite(l?.bias) ? l.bias : 0));
  return out;
}

// The extra bias for a source and lead in the market unit (a temperature
// difference, so F = 1.8 x C). 0 when there is none.
export function extraBias(bias: StationBias | undefined, source: string, lead: number, unit: "C" | "F"): number {
  const v = bias?.[source];
  if (!v?.length) return 0;
  const x = v[Math.min(Math.max(lead, 0), v.length - 1)];
  return Number.isFinite(x) ? x * (unit === "F" ? 1.8 : 1) : 0;
}
