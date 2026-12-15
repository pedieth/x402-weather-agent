// Regenerates data/intraday-calibration.json for model v3 (src/model-v3.ts):
// per forecast source and station local hour, the bias and sd of the
// rest-of-day high R (the max routine METAR reading still to come in the
// station's local day) around v2's nudged forecast centre for it
// (restOfDayCentre: max of the hourly forecast over the hours left, with the
// latest observation's gap blended in and the station's lead-0 bias removed).
//
//   npx tsx scripts/calibrate-intraday.ts [start YYYY-MM-DD] [end YYYY-MM-DD]
//
// Default window: 2026-11-01 to 2026-11-30 (before the backtest's market
// window, which starts 2026-12-01). Samples: every 2 hours (UTC) through each
// day, for each settlement station whose local day is in progress, with the
// forecast run that was public at that moment (Open-Meteo single-runs: ECMWF
// IFS 0.25 for MET Norway, NCEP NBM for the NWS; same lags as the backtest).
// Errors are winsorised at +-6 C. Data sources and their limits:
// scripts/history.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CITIES } from "../src/briefing.js";
import { SETTLEMENT_STATIONS, MARKET_CITIES } from "../src/stations.js";
import { US_CITIES, addDays, localDayEnd } from "../src/signal.js";
import { calibrationFor, loadCalibration, localHourOf, restOfDayCentre, type HourlyPoint } from "../src/model-v2.js";
import { MODEL_V3_ID, type IntradayCalibration } from "../src/model-v3.js";
import { LAG_H, runBefore } from "./backtest.js";
import { PROXY_MODEL, datesBetween, iemReports, singleRun, type HourlySeries } from "./history.js";

export const BUCKETS = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22];
const CLIP_C = 6;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

const runs = new Map<string, Promise<HourlySeries>>();
export function cachedRun(lat: number, lon: number, model: string, run: string): Promise<HourlySeries> {
  const k = `${lat}|${lon}|${model}|${run}`;
  if (!runs.has(k)) runs.set(k, singleRun(lat, lon, model, run, 5));
  return runs.get(k)!;
}

export const hourlyC = (s: HourlySeries): HourlyPoint[] => {
  const v = s.cols.temperature_2m ?? [];
  return s.times.map((at, i) => ({ at, value: v[i] as number })).filter((p) => typeof p.value === "number" && Number.isFinite(p.value));
};

export async function collectResiduals(start: string, end: string) {
  const cal = loadCalibration();
  // residuals[source][bucket] = observed R minus centre, C
  const out: Record<string, number[][]> = {};
  for (const city of MARKET_CITIES) {
    const st = SETTLEMENT_STATIONS[city];
    const tz = CITIES[city].tz;
    const obs = await iemReports(st.icao, addDays(start, -1), addDays(end, 2));
    const sources = US_CITIES.has(city) ? ["MET Norway", "NWS"] : ["MET Norway"];
    for (const date of datesBetween(start, end)) {
      const dayStart = localDayEnd(addDays(date, -1), tz);
      const dayEnd = localDayEnd(date, tz);
      const day = obs.filter((r) => r.at >= dayStart && r.at < dayEnd);
      if (day.length < 18) continue;
      for (let t = Math.ceil(dayStart / 7200_000) * 7200_000; t < dayEnd; t += 7200_000) {
        const sofar = day.filter((r) => r.at <= t);
        const after = day.filter((r) => r.at > t);
        if (!after.length) continue;
        const rTrue = Math.max(...after.map((r) => r.tenthsC)) / 10;
        const last = sofar.length ? sofar[sofar.length - 1] : null;
        const latest = last ? { at: last.at, value: last.tenthsC / 10 } : null;
        const bucket = BUCKETS.reduce((b, h, i) => (h <= localHourOf(t, tz) ? i : b), 0);
        for (const source of sources) {
          let series: HourlySeries;
          try {
            series = await cachedRun(st.lat, st.lon, PROXY_MODEL[source], runBefore(t, LAG_H[source]));
          } catch {
            continue;
          }
          const bias = calibrationFor(cal, st.icao, source, 0, "C").bias;
          const centre = restOfDayCentre({ hourly: hourlyC(series), now: t, dayEnd, bias, latest });
          if (centre === null) continue;
          ((out[source] ??= BUCKETS.map(() => []))[bucket]).push(Math.max(-CLIP_C, Math.min(CLIP_C, rTrue - centre)));
        }
      }
    }
    process.stderr.write(`${city} `);
  }
  process.stderr.write("\n");
  return out;
}

export function buildIntraday(res: Record<string, number[][]>, start: string, end: string): IntradayCalibration {
  // Robust centre and spread (median, 1.4826 x median absolute deviation):
  // the error has heavier tails than a normal, and the plain sd let a few
  // outliers widen every bucket (the backtest's v3 came out underconfident).
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const k = s.length >> 1;
    return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
  };
  const stat = (xs: number[]) => {
    const m = median(xs);
    return { m, sd: 1.4826 * median(xs.map((x) => Math.abs(x - m))) };
  };
  const sources: IntradayCalibration["sources"] = {};
  const all: number[][] = BUCKETS.map(() => []);
  for (const [source, perBucket] of Object.entries(res)) {
    perBucket.forEach((xs, i) => all[i].push(...xs));
    sources[source] = { bias: [], sigma: [], n: [] };
    perBucket.forEach((xs) => {
      const s = xs.length >= 20 ? stat(xs) : { m: NaN, sd: NaN };
      sources[source].bias.push(r3(s.m));
      sources[source].sigma.push(r3(s.sd));
      sources[source].n.push(xs.length);
    });
  }
  const pooled = all.map((xs) => stat(xs));
  sources.default = { bias: pooled.map((p) => r3(p.m)), sigma: pooled.map((p) => r3(p.sd)), n: all.map((xs) => xs.length) };
  // Thin buckets fall back to the pooled value.
  for (const s of Object.values(sources))
    s.bias.forEach((b, i) => {
      if (!Number.isFinite(b) || !Number.isFinite(s.sigma[i])) {
        s.bias[i] = sources.default.bias[i];
        s.sigma[i] = sources.default.sigma[i];
      }
    });
  return {
    version: 1,
    model: MODEL_V3_ID,
    generatedAt: new Date().toISOString(),
    window: { start, end },
    method:
      "Rest-of-day high error (observed minus forecast centre, C) per forecast source and 2-hour bucket of station local time. Observed: max routine METAR reading after the sample time in the station's local day (IEM ASOS archive, live reading rules). Centre: model v2's restOfDayCentre on the run public at the sample time (Open-Meteo single-runs: ECMWF IFS 0.25 for MET Norway, NCEP NBM for NWS), station lead-0 bias removed, latest-observation gap blended in. Samples every 2 h UTC, winsorised at +-6 C; bias = median, sigma = 1.4826 x median absolute deviation; buckets with fewer than 20 samples use the pooled value. Regenerate with scripts/calibrate-intraday.ts.",
    hours: BUCKETS,
    sources,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const start = process.argv[2] ?? "2026-11-01";
  const end = process.argv[3] ?? "2026-11-30";
  const cal = buildIntraday(await collectResiduals(start, end), start, end);
  mkdirSync("data", { recursive: true });
  writeFileSync("data/intraday-calibration.json", JSON.stringify(cal, null, 1) + "\n");
  console.log(`wrote data/intraday-calibration.json (window ${start}..${end})`);
  for (const [s, v] of Object.entries(cal.sources)) console.log(s.padEnd(11), cal.hours.map((h, i) => `${h}h b${v.bias[i]}/s${v.sigma[i]}/n${v.n[i]}`).join("  "));
}
