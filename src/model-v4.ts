// Model "station-blend-gauss-v4": v2 (src/model-v2.ts) with a per-station
// bias correction and a spread check learned from the service's own resolved
// markets. Pure functions only (no network), so the live signal and the
// backtest (scripts/backtest-live.ts) run the same math. ("v3" is taken by
// station-intraday-v3, src/model-v3.ts.)
//
// What it adds to v2:
//   1. Live bias. For every resolved market on the scoreboard-data branch
//      (snapshot inputs + the station's observed max from the settlement
//      archive), residual = v2's forecast centre - observed max, C. Per
//      station: the mean residual shrunk toward the global mean,
//        b_station = (sum_station + K * b_global) / (n_station + K),
//        b_global  = sum_all / (n_all + K0),
//      so a station with few markets mostly gets the global bias. Every
//      source's forecast is moved by -b_station (lead 1 and later, and the
//      same-day hourly centre, exactly where v2 removes its calibrated bias).
//   2. Spread. z = (observed - corrected centre) / sigma over the same
//      markets; when the mean z^2 says the distribution is too narrow, every
//      component's sigma is multiplied by sqrt(mean z^2), shrunk toward 1 and
//      capped at 2. It never narrows.
// The table is data/live-bias.json, rebuilt by scripts/backtest-live.ts
// --write from the data branch; only markets resolved before its asOf date
// are in it.
//
// Not financial advice. Not affiliated with Polymarket.
import { readFileSync } from "node:fs";
import { maxBucketProbabilities, truncatedProbabilities, v2Probabilities, type Outcome, type V2Input, type V2Output } from "./model-v2.js";
import type { StationBias } from "./station-bias.js";

export const MODEL_V4_ID = "station-blend-gauss-v4";
export const LIVE_BIAS_K = 5; // pseudo-markets pulling a station toward the global bias
export const LIVE_BIAS_K0 = 5; // pseudo-markets pulling the global bias toward 0
export const LIVE_SIGMA_K = 10; // pseudo-markets pulling the spread scale toward 1
export const LIVE_SIGMA_MAX = 2;
export const LIVE_RESID_CLIP_C = 6;

export interface LiveResidual {
  icao: string;
  date: string; // market date (station-local)
  residC: number; // v2 centre - observed max, C
  z?: number; // (observed - corrected centre) / sigma, for the spread check
}

export interface LiveBiasTable {
  version: 1;
  model: typeof MODEL_V4_ID;
  generatedAt: string;
  asOf: string; // only markets dated before this
  method: string;
  k: number;
  k0: number;
  global: { biasC: number; n: number };
  sigmaScale: number;
  sigmaN: number;
  stations: Record<string, { biasC: number; meanC: number; n: number }>;
}

const clip = (x: number) => Math.max(-LIVE_RESID_CLIP_C, Math.min(LIVE_RESID_CLIP_C, x));

// Fit the table from residuals (only those dated before asOf are used).
export function fitLiveBias(rows: LiveResidual[], asOf: string, now = Date.now()): LiveBiasTable {
  const use = rows.filter((r) => r.date < asOf && Number.isFinite(r.residC));
  const sumAll = use.reduce((a, r) => a + clip(r.residC), 0);
  const bGlobal = use.length ? sumAll / (use.length + LIVE_BIAS_K0) : 0;
  const stations: LiveBiasTable["stations"] = {};
  for (const icao of [...new Set(use.map((r) => r.icao))].sort()) {
    const xs = use.filter((r) => r.icao === icao).map((r) => clip(r.residC));
    const sum = xs.reduce((a, b) => a + b, 0);
    stations[icao] = { biasC: r4((sum + LIVE_BIAS_K * bGlobal) / (xs.length + LIVE_BIAS_K)), meanC: r4(sum / xs.length), n: xs.length };
  }
  const zs = use.map((r) => r.z).filter((z): z is number => typeof z === "number" && Number.isFinite(z)).map((z) => Math.max(-6, Math.min(6, z)));
  const msz = zs.length ? zs.reduce((a, z) => a + z * z, 0) : 0;
  const scale = Math.min(LIVE_SIGMA_MAX, Math.max(1, Math.sqrt((msz + LIVE_SIGMA_K) / (zs.length + LIVE_SIGMA_K))));
  return {
    version: 1,
    model: MODEL_V4_ID,
    generatedAt: new Date(now).toISOString(),
    asOf,
    method: `residual = v2 forecast centre - observed station max (C), clipped to +-${LIVE_RESID_CLIP_C}, over resolved scoreboard markets dated before asOf; station bias = (sum + ${LIVE_BIAS_K} x global) / (n + ${LIVE_BIAS_K}), global = sum / (n + ${LIVE_BIAS_K0}); sigma scale = sqrt((sum z^2 + ${LIVE_SIGMA_K}) / (n + ${LIVE_SIGMA_K})), between 1 and ${LIVE_SIGMA_MAX}.`,
    k: LIVE_BIAS_K,
    k0: LIVE_BIAS_K0,
    global: { biasC: r4(bGlobal), n: use.length },
    sigmaScale: r4(scale),
    sigmaN: zs.length,
    stations,
  };
}

function r4(x: number) {
  return Math.round(x * 1e4) / 1e4;
}

// The correction for one station: its own entry, else the global bias.
export function liveBiasFor(table: LiveBiasTable | null, icao: string): { biasC: number; sigmaScale: number } {
  if (!table) return { biasC: 0, sigmaScale: 1 };
  const s = table.stations[icao];
  return { biasC: s ? s.biasC : table.global.biasC, sigmaScale: table.sigmaScale };
}

export function loadLiveBias(path: URL = new URL("../data/live-bias.json", import.meta.url)): LiveBiasTable | null {
  try {
    const t = JSON.parse(readFileSync(path, "utf8"));
    const ok = t?.version === 1 && t?.model === MODEL_V4_ID && Number.isFinite(t?.global?.biasC) && Number.isFinite(t?.sigmaScale) && t.sigmaScale >= 1 && t.sigmaScale <= LIVE_SIGMA_MAX && t?.stations && typeof t.stations === "object";
    return ok ? (t as LiveBiasTable) : null;
  } catch {
    return null;
  }
}

export interface V4Input extends V2Input {
  live: { biasC: number; sigmaScale: number };
}

export function v4Probabilities(input: V4Input, outcomes: Outcome[]): V2Output | null {
  const { live } = input;
  // The live bias rides on v2's stationBias hook (subtracted from every
  // source where v2 removes its calibrated bias), added to any configured
  // rolling bias.
  const merged: StationBias = {};
  for (const src of new Set([...input.sources.map((s) => s.source), ...Object.keys(input.stationBias ?? {})])) {
    const base = input.stationBias?.[src] ?? [0, 0];
    merged[src] = [0, 1].map((i) => (base[Math.min(i, base.length - 1)] ?? 0) + live.biasC);
  }
  const out = v2Probabilities({ ...input, stationBias: merged }, outcomes);
  if (!out || !(live.sigmaScale > 1)) return out;
  const comps = out.components.map((c) => ({ ...c, sigma: c.sigma * live.sigmaScale }));
  const probabilities =
    out.mode === "same-day-fallback" && out.floor !== null
      ? truncatedProbabilities(comps, outcomes, out.floor)
      : maxBucketProbabilities(comps, outcomes, out.floor ?? -Infinity);
  return { ...out, components: comps, probabilities, sigma: out.sigma * live.sigmaScale };
}

// ---------------------------------------------------------------- market blend

// Agent and market probabilities combined, for the optional blended field of
// /signal (src/signal.ts). Log-linear pool: p_i proportional to
// agent_i^(1-w) * market_i^w, renormalised (a product of experts: it keeps
// both views' sharpness where they agree). Linear: (1-w) * agent + w * market.
export type BlendKind = "log-linear" | "linear";
export function blendProbabilities(agent: number[], market: number[] | null, w: number, kind: BlendKind = "log-linear", floor = 0.001): number[] | null {
  if (!market || market.length !== agent.length || !(w >= 0 && w <= 1)) return null;
  const a = agent.map((p) => Math.max(p, floor));
  const m = market.map((p) => Math.max(p, floor));
  const raw = kind === "linear" ? a.map((p, i) => (1 - w) * p + w * m[i]) : a.map((p, i) => Math.exp((1 - w) * Math.log(p) + w * Math.log(m[i])));
  const s = raw.reduce((x, y) => x + y, 0);
  return raw.map((p) => p / s);
}
