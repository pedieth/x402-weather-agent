// Historical data for offline calibration and backtesting only. Nothing here is
// used by the live service (src/), and nothing fetched here is resold: the
// scripts reduce it to a handful of per-station error statistics
// (data/calibration.json) and to backtest numbers.
//
//   Observed highs: Iowa Environmental Mesonet ASOS/METAR archive
//     (mesonet.agron.iastate.edu), routine reports, read with the same rules
//     as the live service (src/market.ts readMetar).
//   Historical forecasts: Open-Meteo previous-runs and single-runs APIs
//     (ECMWF IFS 0.25 as a stand-in for MET Norway, whose forecast is
//     ECMWF-based; NCEP NBM CONUS as a stand-in for the NWS forecast, which is
//     NBM-based). Neither MET Norway nor NWS publish an archive of their own
//     point forecasts. Open-Meteo's free API is for non-commercial use, which
//     is why it is used here, offline, and never under src/.
//
// Responses are cached on disk (HISTORY_CACHE, default .cache/history) so
// re-runs do not hit the upstreams again.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localDate } from "../src/briefing.js";
import { readMetar } from "../src/market.js";

const CACHE = process.env.HISTORY_CACHE ?? join(process.cwd(), ".cache", "history");
const UA = "x402-weather-agent-calibration/1.0 (github.com/pedieth/x402-weather-agent)";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let lastIem = 0;
export async function cachedGet(url: string, opts: { text?: boolean; minGapMs?: number } = {}): Promise<any> {
  mkdirSync(CACHE, { recursive: true });
  const file = join(CACHE, createHash("sha256").update(url).digest("hex").slice(0, 32) + (opts.text ? ".txt" : ".json"));
  try {
    const raw = readFileSync(file, "utf8");
    return opts.text ? raw : JSON.parse(raw);
  } catch {
    // Not cached yet.
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    if (opts.minGapMs) {
      const wait = lastIem + opts.minGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastIem = Date.now();
    }
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(90_000) }).catch((e) => e as Error);
    if (res instanceof Error || res.status === 429 || res.status >= 500 || (opts.text && res.ok && /Too many requests/i.test(await res.clone().text()))) {
      await sleep(4000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const body = opts.text ? await res.text() : await res.json();
    writeFileSync(file, opts.text ? body : JSON.stringify(body));
    return body;
  }
  throw new Error(`gave up on ${url}`);
}

// ---------------------------------------------------------------- observations

export interface ObsReport {
  at: number;
  tenthsC: number;
}

// Routine METARs for a station between two UTC dates (inclusive), from the
// IEM archive.
export async function iemReports(icao: string, start: string, end: string): Promise<ObsReport[]> {
  const [y1, m1, d1] = start.split("-").map(Number);
  const [y2, m2, d2] = end.split("-").map(Number);
  const url =
    `https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?station=${icao}&data=metar` +
    `&year1=${y1}&month1=${m1}&day1=${d1}&year2=${y2}&month2=${m2}&day2=${d2}&tz=Etc/UTC&format=onlycomma&latlon=no&missing=M&trace=T&report_type=3&report_type=4`;
  const text: string = await cachedGet(url, { text: true, minGapMs: 3000 });
  const out: ObsReport[] = [];
  for (const line of text.split("\n").slice(1)) {
    const i1 = line.indexOf(",");
    const i2 = line.indexOf(",", i1 + 1);
    if (i1 < 0 || i2 < 0) continue;
    const valid = line.slice(i1 + 1, i2);
    const raw = line.slice(i2 + 1).trim();
    const at = Date.parse(valid.replace(" ", "T") + ":00Z");
    if (!Number.isFinite(at) || /^SPECI\b/.test(raw)) continue;
    // Routine and special reports are requested (some non-US stations are
    // archived only under one type); readMetar drops SPECI-prefixed ones.
    const v = readMetar(raw);
    if (v) out.push({ at, tenthsC: v.tenthsC });
  }
  return out.sort((a, b) => a.at - b.at);
}

// Max routine reading per local date, in tenths of a degree C, for days with
// enough reports to trust (>= 18 hourly or >= 36 half-hourly slots).
export function dailyMaxTenths(reports: ObsReport[], tz: string): Map<string, { max: number; count: number }> {
  const m = new Map<string, { max: number; count: number }>();
  for (const r of reports) {
    const d = localDate(r.at, tz);
    const cur = m.get(d);
    m.set(d, { max: cur ? Math.max(cur.max, r.tenthsC) : r.tenthsC, count: (cur?.count ?? 0) + 1 });
  }
  for (const [d, v] of m) if (v.count < 18) m.delete(d);
  return m;
}

// ---------------------------------------------------------------- forecasts

export const PROXY_MODEL: Record<string, string> = { "MET Norway": "ecmwf_ifs025", NWS: "ncep_nbm_conus" };

export interface HourlySeries {
  times: number[];
  cols: Record<string, (number | null)[]>;
}

const parseHourly = (body: any): HourlySeries => {
  const h = body?.hourly ?? {};
  const times = (h.time ?? []).map((t: string) => Date.parse(t + ":00Z"));
  const cols: Record<string, (number | null)[]> = {};
  for (const [k, v] of Object.entries(h)) if (k !== "time") cols[k] = v as (number | null)[];
  return { times, cols };
};

// Hourly 2 m temperature (C) from the previous-runs archive: temperature_2m is
// the latest run for each hour, _previous_dayN the run about N days earlier.
export async function previousRuns(lat: number, lon: number, model: string, start: string, end: string): Promise<HourlySeries> {
  const url =
    `https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&hourly=temperature_2m,temperature_2m_previous_day1,temperature_2m_previous_day2,temperature_2m_previous_day3` +
    `&models=${model}&start_date=${start}&end_date=${end}&timezone=GMT`;
  return parseHourly(await cachedGet(url));
}

// Hourly 2 m temperature (C) of one model run (init time "YYYY-MM-DDTHH:00").
export async function singleRun(lat: number, lon: number, model: string, run: string, days = 4): Promise<HourlySeries> {
  const url = `https://single-runs-api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=temperature_2m&models=${model}&run=${run}&forecast_days=${days}&timezone=GMT`;
  return parseHourly(await cachedGet(url));
}

// Max of each hourly column per local date (dates with >= 20 hours present).
export function dailyMaxByDate(series: HourlySeries, tz: string): Record<string, Map<string, number>> {
  const dates = series.times.map((t) => localDate(t, tz));
  const out: Record<string, Map<string, number>> = {};
  for (const [col, v] of Object.entries(series.cols)) {
    const best = new Map<string, number>();
    const n = new Map<string, number>();
    v.forEach((x, i) => {
      if (typeof x !== "number") return;
      const d = dates[i];
      n.set(d, (n.get(d) ?? 0) + 1);
      best.set(d, Math.max(best.get(d) ?? -Infinity, x));
    });
    for (const [d, c] of n) if (c < 20) best.delete(d);
    out[col] = best;
  }
  return out;
}

export function datesBetween(start: string, end: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(start + "T00:00:00Z"); t <= Date.parse(end + "T00:00:00Z"); t += 86400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

// ---------------------------------------------------------------- market prices

// A Polymarket gamma event by slug (outcomes, token ids, settled prices).
export async function gammaEvent(slug: string): Promise<any | null> {
  const list = await cachedGet(`https://gamma-api.polymarket.com/events?slug=${encodeURIComponent(slug)}`);
  return Array.isArray(list) ? (list[0] ?? null) : null;
}

export interface PricePoint {
  at: number; // ms, start of the bucket
  price: number;
}

// Hourly YES price history of one outcome token between two instants (Polymarket
// data API, at most 15 days per request; hourly buckets for about 30 days back).
export async function priceHistory(tokenId: string, start: number, end: number): Promise<PricePoint[]> {
  const url = `https://data-api.polymarket.com/v2/prices-history?token_id=${tokenId}&start=${Math.floor(start / 1000)}&end=${Math.floor(end / 1000)}&bucket_seconds=3600`;
  const body = await cachedGet(url);
  return (body?.data ?? [])
    .map((p: any) => ({ at: Number(p.timestamp) * 1000, price: Number(p.price) }))
    .filter((p: PricePoint) => Number.isFinite(p.at) && Number.isFinite(p.price))
    .sort((a: PricePoint, b: PricePoint) => a.at - b.at);
}
