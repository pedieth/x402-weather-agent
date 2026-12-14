// Regenerates data/calibration.json: per settlement station, per forecast
// source and per lead, the mean forecast-minus-observed error of the daily
// high (bias) and the error sd after removing it (sigma), in C.
//
//   npx tsx scripts/calibrate.ts [start YYYY-MM-DD] [end YYYY-MM-DD]
//
// Default window: 2026-10-01 to 2026-11-30. The backtest (scripts/backtest.ts)
// evaluates on days after the window, so calibration and evaluation do not
// overlap. Data sources and their limits: scripts/history.ts.
//
// Lead mapping (Open-Meteo previous-runs columns):
//   lead 0 (the market's own day)  <- temperature_2m (latest run for each hour)
//   lead 1 (tomorrow)              <- temperature_2m_previous_day1
//   lead 2                          <- temperature_2m_previous_day2
//   default for lead 3+            <- temperature_2m_previous_day3 (pooled)
//
// Shrinkage: with n days, bias = mean * n / (n + K) and
// sigma^2 = (n * s^2 + K * g^2) / (n + K), where s is the station's error sd
// around the shrunk bias and g the pooled sd for that source and lead
// (K = 10). Stations with fewer than MIN_DAYS days get no entry and use the
// global defaults at run time.
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CITIES } from "../src/briefing.js";
import { SETTLEMENT_STATIONS, MARKET_CITIES } from "../src/stations.js";
import { MODEL_V2_ID, type CalEntry, type Calibration } from "../src/model-v2.js";
import { US_CITIES } from "../src/signal.js";
import { PROXY_MODEL, dailyMaxByDate, dailyMaxTenths, datesBetween, iemReports, previousRuns } from "./history.js";

const K = 10;
const MIN_DAYS = 20;
const CLIP_C = 8; // winsorise single-day errors (observation glitches)
const LEAD_COLS = ["temperature_2m", "temperature_2m_previous_day1", "temperature_2m_previous_day2", "temperature_2m_previous_day3"];
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export async function collectErrors(start: string, end: string) {
  // errors[icao][source][lead] = list of (forecast - observed) daily highs, C
  const errors: Record<string, Record<string, number[][]>> = {};
  for (const city of MARKET_CITIES) {
    const st = SETTLEMENT_STATIONS[city];
    const tz = CITIES[city].tz;
    // The IEM end date is exclusive; one extra day covers western local days.
    const obs = dailyMaxTenths(await iemReports(st.icao, start, nextDay(nextDay(end))), tz);
    const sources = US_CITIES.has(city) ? ["MET Norway", "NWS"] : ["MET Norway"];
    errors[st.icao] = {};
    for (const source of sources) {
      const series = await previousRuns(st.lat, st.lon, PROXY_MODEL[source], prevDay(start), nextDay(end));
      const daily = dailyMaxByDate(series, tz);
      const perLead: number[][] = LEAD_COLS.map(() => []);
      for (const date of datesBetween(start, end)) {
        const o = obs.get(date);
        if (!o) continue;
        LEAD_COLS.forEach((col, lead) => {
          const f = daily[col]?.get(date);
          if (f === undefined) return;
          perLead[lead].push(Math.max(-CLIP_C, Math.min(CLIP_C, f - o.max / 10)));
        });
      }
      errors[st.icao][source] = perLead;
    }
    process.stderr.write(`${st.icao}: ${Object.entries(errors[st.icao]).map(([s, l]) => `${s} n=${l[1].length}`).join(", ")}\n`);
  }
  return errors;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const rms = (xs: number[], c: number) => Math.sqrt(xs.reduce((a, b) => a + (b - c) ** 2, 0) / Math.max(1, xs.length - 1));
function prevDay(d: string) {
  return new Date(Date.parse(d + "T00:00:00Z") - 86400_000).toISOString().slice(0, 10);
}
function nextDay(d: string) {
  return new Date(Date.parse(d + "T00:00:00Z") + 86400_000).toISOString().slice(0, 10);
}

export function buildCalibration(errors: Record<string, Record<string, number[][]>>, start: string, end: string): Calibration {
  // Pooled sd per source and lead, each station's errors centred on its own mean.
  const pooledAll: number[][] = LEAD_COLS.map(() => []);
  for (const bySource of Object.values(errors))
    for (const perLead of Object.values(bySource)) {
      perLead.forEach((xs, lead) => {
        if (xs.length < 2) return;
        const m = mean(xs);
        for (const x of xs) pooledAll[lead].push(x - m);
      });
    }
  const pooledSd = (source: string, lead: number) => {
    const xs: number[] = [];
    for (const bySource of Object.values(errors)) {
      const v = bySource[source]?.[lead];
      if (v && v.length >= 2) {
        const m = mean(v);
        for (const x of v) xs.push(x - m);
      }
    }
    return xs.length >= 2 ? rms(xs, 0) : NaN;
  };
  const defaults = pooledAll.map((xs) => (xs.length >= 2 ? r3(rms(xs, 0)) : NaN));
  // Monotone non-decreasing by lead.
  for (let i = 1; i < defaults.length; i++) defaults[i] = Math.max(defaults[i], defaults[i - 1]);
  const stations: Calibration["stations"] = {};
  for (const [icao, bySource] of Object.entries(errors)) {
    stations[icao] = {};
    for (const [source, perLead] of Object.entries(bySource)) {
      stations[icao][source] = perLead.slice(0, 3).map((xs, lead): CalEntry | null => {
        const n = xs.length;
        if (n < MIN_DAYS) return null;
        const g = pooledSd(source, lead);
        const bias = (mean(xs) * n) / (n + K);
        const s = rms(xs, bias);
        const sigma = Math.sqrt((n * s * s + K * g * g) / (n + K));
        return { bias: r3(bias), sigma: r3(sigma), n };
      });
    }
  }
  return {
    version: 1,
    model: MODEL_V2_ID,
    generatedAt: new Date().toISOString(),
    window: { start, end },
    method:
      "Daily high error (forecast minus observed, C) per settlement station, source and lead. Observed: max routine METAR temperature in the station's local day (IEM ASOS archive, same reading rules as the live service). Forecast: max hourly 2 m temperature in the local day from the Open-Meteo previous-runs archive, ECMWF IFS 0.25 standing in for MET Norway and NCEP NBM CONUS for the NWS. Lead 0/1/2 = latest run / about 1 / about 2 days earlier. Bias shrunk by n/(n+10); sigma pooled with the all-station sd (weight 10). Fewer than 20 days: no entry. Regenerate with scripts/calibrate.ts.",
    minDays: MIN_DAYS,
    defaults: { sigmaC: defaults },
    stations,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const start = process.argv[2] ?? "2026-10-01";
  const end = process.argv[3] ?? "2026-11-30";
  const errors = await collectErrors(start, end);
  const cal = buildCalibration(errors, start, end);
  mkdirSync("data", { recursive: true });
  writeFileSync("data/calibration.json", JSON.stringify(cal, null, 1) + "\n");
  console.log(`wrote data/calibration.json (window ${start}..${end}); default sigma C by lead: ${cal.defaults.sigmaC.join(", ")}`);
  for (const [icao, s] of Object.entries(cal.stations))
    console.log(icao, Object.entries(s).map(([src, l]) => `${src}: ${l.map((e) => (e ? `b${e.bias}/s${e.sigma}/n${e.n}` : "-")).join(" ")}`).join(" | "));
}
