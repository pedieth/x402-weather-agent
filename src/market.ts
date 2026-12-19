// Market brief: the data a Polymarket "Highest temperature in <city> on <date>"
// trader needs in one call, for the station the market actually settles on.
//
//   - observed: running high so far today from the station's routine METAR
//     reports (aviationweather.gov), read the way the market rules read them
//     (hourly T-group remark in tenths of a degree C, else the body
//     temperature; SPECI reports ignored; local calendar day of the station;
//     converted and rounded half-up to whole degrees of the market's unit)
//   - forecast: today's forecast high at the station (NWS for US stations,
//     MET Norway otherwise, as in /briefing)
//   - market: the day's temperature brackets from the Polymarket gamma API
//     with current prices, and which bracket the observed, forecast and
//     projected highs fall in
//
// Every upstream call has a timeout and a failure in one source degrades the
// brief (null section + a warning) instead of failing it. Results are cached
// per city and local date for a short time. Informational only, not financial
// advice.
import { buildBriefing, CITIES, localDate, UPSTREAM_TIMEOUT_MS, USER_AGENT, type Briefing, type ForecastPoint, type Unit } from "./briefing.js";
import { SETTLEMENT_STATIONS, resolveMarketCity, stationFromRules, polymarketEventSlug } from "./stations.js";

export const GAMMA_API = "https://gamma-api.polymarket.com";
export const METAR_API = "https://aviationweather.gov/api/data";
export const MARKET_BRIEF_CACHE_MS = 2 * 60 * 1000;
export const DISCLAIMER =
  "Informational only, not financial advice. Observations are provisional and can be corrected; the market resolves on its own rules and resolution source, linked in market.resolutionSource.";

export interface Bracket {
  label: string;
  // Inclusive whole-degree bounds; null means open-ended.
  low: number | null;
  high: number | null;
  unit: Unit;
}

// Parses a bracket title such as "45°F or below", "46-47°F", "46°F to 47°F",
// "56°F or higher", "6°C" or "-3°C or below". Returns undefined for anything
// else. Polymarket switched its US range titles from "46-47°F" to
// "46°F to 47°F" with the December 19, 2026 markets; both forms are read.
export function parseBracket(label: string): Bracket | undefined {
  const t = String(label ?? "").trim().replace(/−/g, "-").replace(/\s+/g, " ");
  let m = /^(-?\d+)\s?°\s?([FC]) or (below|lower|less)$/i.exec(t);
  if (m) return { label, low: null, high: Number(m[1]), unit: m[2].toUpperCase() as Unit };
  m = /^(-?\d+)\s?°\s?([FC]) or (higher|above|more)$/i.exec(t);
  if (m) return { label, low: Number(m[1]), high: null, unit: m[2].toUpperCase() as Unit };
  m = /^(-?\d+)\s?(?:°\s?([FC]))?\s?(?:-|–|to)\s?(-?\d+)\s?°\s?([FC])$/i.exec(t);
  // A unit on both ends must be the same unit ("46°F to 47°C" is not a bracket).
  if (m && (!m[2] || m[2].toUpperCase() === m[4].toUpperCase())) return { label, low: Number(m[1]), high: Number(m[3]), unit: m[4].toUpperCase() as Unit };
  m = /^(-?\d+)\s?°\s?([FC])$/i.exec(t);
  if (m) return { label, low: Number(m[1]), high: Number(m[1]), unit: m[2].toUpperCase() as Unit };
  return undefined;
}

export const inBracket = (b: Pick<Bracket, "low" | "high">, v: number) => (b.low === null || v >= b.low) && (b.high === null || v <= b.high);

// Market rounding: a value ending in exactly .5 rounds up. Integer arithmetic
// on tenths of a degree C so 18.3 C -> 64.94 F -> 65 never meets float error.
export function marketDegrees(tenthsC: number, unit: Unit): number {
  if (unit === "F") return Math.floor((tenthsC * 9 + 1625) / 50); // floor(C*9/5 + 32 + 0.5)
  return Math.floor((tenthsC + 5) / 10);
}

// Half-up rounding of a forecast value already in the market unit.
export const roundHalfUp = (x: number) => Math.floor(x + 0.5 + 1e-9);

export interface MetarReading {
  at: number; // ms since epoch
  tenthsC: number;
  fromRemark: boolean;
  raw: string;
}

// The temperature a routine METAR counts for, per the market rules, or
// undefined when the report is a SPECI or carries no temperature.
export function readMetar(raw: string): { tenthsC: number; fromRemark: boolean } | undefined {
  const text = String(raw ?? "").trim();
  if (!text || /^SPECI\b/.test(text)) return undefined;
  const rmk = text.indexOf(" RMK ");
  const remarks = rmk >= 0 ? text.slice(rmk) : "";
  const t = /\sT([01])(\d{3})([01])(\d{3})(?=\s|$)/.exec(remarks);
  if (t) return { tenthsC: (t[1] === "1" ? -1 : 1) * Number(t[2]), fromRemark: true };
  const body = rmk >= 0 ? text.slice(0, rmk) : text;
  const b = /\s(M?)(\d{2})\/(M?\d{2})?(?=\s|$)/.exec(body);
  if (b) return { tenthsC: (b[1] === "M" ? -1 : 1) * Number(b[2]) * 10, fromRemark: false };
  return undefined;
}

export interface RoutineReading extends MetarReading {}

// Routine METAR readings of one station on its local day, oldest first, read
// the way the market rules read them: SPECI reports (by metarType or by the
// line itself) are skipped, the hourly T-group remark in tenths of a degree C
// is used when present, else the whole-degree body temperature, and a report
// counts when its time in the station's time zone falls on `date`. Rows are
// aviationweather.gov JSON (icaoId, obsTime, rawOb, metarType); rows of other
// stations are ignored. Shared by /market-brief, /signal and /settlement.
export function routineReadings(rows: any[], icao: string, date: string, tz: string, now: number): RoutineReading[] {
  const out: RoutineReading[] = [];
  const seen = new Set<number>();
  for (const r of rows ?? []) {
    if (String(r?.icaoId ?? r?.stationId ?? "").toUpperCase() !== icao) continue;
    if (String(r?.metarType ?? "").toUpperCase() === "SPECI") continue;
    const at = typeof r?.obsTime === "number" ? r.obsTime * 1000 : Date.parse(String(r?.reportTime ?? ""));
    if (!Number.isFinite(at) || at > now + 3600_000 || localDate(at, tz) !== date) continue;
    const raw = typeof r?.rawOb === "string" ? r.rawOb : "";
    const v = readMetar(raw);
    if (!v || seen.has(at)) continue;
    seen.add(at);
    out.push({ at, raw, ...v });
  }
  return out.sort((a, b) => a.at - b.at);
}

export interface Deps {
  fetch?: typeof fetch;
  forecast?: (city: string, point: ForecastPoint) => Promise<Briefing>;
  now?: () => number;
}

const headers = { "User-Agent": USER_AGENT, Accept: "application/json" };

// aviationweather.gov answers at most 400 rows per /metar request, newest
// first, so a request for many stations over many hours silently loses its
// oldest reports (12 stations x 24 h came back as 400 rows, about 19 h each,
// on 2026-12-15). Requests are therefore split so that each expects well under
// the cap (about 2 reports an hour per station, half-hourly stations included,
// plus SPECIs), and a request that still comes back at the cap is split again.
export const METAR_ROW_CAP = 400;
const METAR_ROWS_PER_STATION_HOUR = 2.5;
const METAR_ROWS_TARGET = 300;
export function metarChunkSize(hours: number): number {
  return Math.max(1, Math.floor(METAR_ROWS_TARGET / (Math.max(1, hours) * METAR_ROWS_PER_STATION_HOUR)));
}
export function metarChunks(ids: string[], hours: number): string[][] {
  const size = metarChunkSize(hours);
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}
// One chunk: `load` fetches the JSON for some ids. Rows for stations that were
// not asked for are dropped. Throws when the answer is not a list.
export async function fetchMetarChunk(load: (ids: string[]) => Promise<unknown>, ids: string[]): Promise<any[]> {
  const body = await load(ids);
  if (!Array.isArray(body)) throw new Error("aviationweather.gov answered something other than a list");
  if (body.length >= METAR_ROW_CAP && ids.length > 1) {
    const mid = Math.ceil(ids.length / 2);
    const [a, b] = await Promise.all([fetchMetarChunk(load, ids.slice(0, mid)), fetchMetarChunk(load, ids.slice(mid))]);
    return [...a, ...b];
  }
  const want = new Set(ids.map((x) => x.toUpperCase()));
  return body.filter((r) => want.has(String(r?.icaoId ?? "").toUpperCase()));
}
// Runs fn over items, at most `limit` at a time, keeping order.
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { status: "fulfilled", value: await fn(items[i]) };
      } catch (reason) {
        out[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function getJson(doFetch: typeof fetch, url: string): Promise<any> {
  const res = await doFetch(url, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

function parseList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p : [];
    } catch {
      return [];
    }
  }
  return [];
}

export interface MarketBracket extends Bracket {
  question: string | null;
  yesPrice: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  lastTradePrice: number | null;
  volume: number | null;
  active: boolean | null;
  closed: boolean | null;
  // "eliminated" once the observed high is already above the bracket.
  status: "open" | "eliminated";
}

// Outcome markets of an event that carry a title but whose title is not a
// bracket this code can read. Non-zero means the ladder read from the event is
// incomplete, so probabilities over it (or a "winner" among it) would be wrong.
export function unreadableOutcomes(event: any): string[] {
  return ((event?.markets ?? []) as any[])
    .map((m) => (typeof m?.groupItemTitle === "string" ? m.groupItemTitle.trim() : ""))
    .filter((t) => t && !parseBracket(t));
}

export function bracketsFromEvent(event: any): MarketBracket[] {
  const out: MarketBracket[] = [];
  for (const m of (event?.markets ?? []) as any[]) {
    const b = parseBracket(m?.groupItemTitle ?? "");
    if (!b) continue;
    const outcomes = parseList(m?.outcomes).map(String);
    const prices = parseList(m?.outcomePrices).map(num);
    const yesIdx = outcomes.findIndex((o) => o.toLowerCase() === "yes");
    out.push({
      ...b,
      question: typeof m?.question === "string" ? m.question : null,
      yesPrice: prices[yesIdx >= 0 ? yesIdx : 0] ?? null,
      bestBid: num(m?.bestBid),
      bestAsk: num(m?.bestAsk),
      lastTradePrice: num(m?.lastTradePrice),
      volume: num(m?.volume ?? m?.volumeNum),
      active: typeof m?.active === "boolean" ? m.active : null,
      closed: typeof m?.closed === "boolean" ? m.closed : null,
      status: "open",
    });
  }
  return out.sort((a, b) => (a.low ?? -Infinity) - (b.low ?? -Infinity));
}

export interface MarketBrief {
  city: string;
  date: string;
  timezone: string;
  unit: Unit;
  generatedAt: string;
  station: { icao: string; name: string | null; lat: number; lon: number; source: "market rules" | "fallback map" };
  observed: {
    high: number;
    highCelsius: number;
    highAt: string;
    reports: number;
    latestReportAt: string;
    source: string;
  } | null;
  forecast: { high: number | null; low: number | null; source: string; generatedAt: string | null; attribution?: string } | null;
  projectedHigh: number | null;
  market: {
    eventSlug: string;
    title: string | null;
    url: string;
    active: boolean | null;
    closed: boolean | null;
    endDate: string | null;
    volume: number | null;
    liquidity: number | null;
    resolutionSource: string | null;
    brackets: MarketBracket[];
  } | null;
  observedBracket: string | null;
  forecastBracket: string | null;
  projectedBracket: string | null;
  warnings: string[];
  sources: string[];
  disclaimer: string;
  note: string;
}

const cache = new Map<string, { at: number; value: MarketBrief }>();
const inflight = new Map<string, Promise<MarketBrief>>();
const stationCoords = new Map<string, { lat: number; lon: number; name: string | null }>();
export function clearMarketCache() {
  cache.clear();
  inflight.clear();
  stationCoords.clear();
}

export async function buildMarketBrief(name: string, deps: Deps = {}): Promise<MarketBrief> {
  const city = resolveMarketCity(name);
  if (!city) throw new Error(`no Polymarket temperature market for: ${name}`);
  const now = (deps.now ?? Date.now)();
  const date = localDate(now, CITIES[city].tz);
  const key = `${city}|${date}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < MARKET_BRIEF_CACHE_MS) return hit.value;
  const pending = inflight.get(key);
  if (pending) return pending;
  const request = fetchMarketBrief(city, date, now, deps)
    .then((value) => {
      cache.set(key, { at: now, value });
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, request);
  return request;
}

async function fetchMarketBrief(city: string, date: string, now: number, deps: Deps): Promise<MarketBrief> {
  const doFetch = deps.fetch ?? fetch;
  const forecastFn = deps.forecast ?? ((c: string, p: ForecastPoint) => buildBriefing(c, p));
  const meta = CITIES[city];
  const fallback = SETTLEMENT_STATIONS[city];
  const warnings: string[] = [];
  const slug = polymarketEventSlug(city, date);

  // 1. The day's market: brackets, prices and the station its rules name.
  let event: any = null;
  try {
    const list = await getJson(doFetch, `${GAMMA_API}/events?slug=${encodeURIComponent(slug)}`);
    event = Array.isArray(list) ? (list[0] ?? null) : null;
    if (!event) warnings.push(`no Polymarket event found for ${slug}`);
  } catch (e: any) {
    warnings.push(`Polymarket gamma API unavailable (${String(e?.message ?? e).slice(0, 120)})`);
  }

  // 2. Settlement station: from the rules when stated, else the verified map.
  const ruled = stationFromRules(event);
  let station: MarketBrief["station"] = { icao: fallback.icao, name: fallback.name, lat: fallback.lat, lon: fallback.lon, source: "fallback map" };
  if (ruled && ruled === fallback.icao) station = { ...station, source: "market rules" };
  else if (ruled) {
    let coords = stationCoords.get(ruled);
    if (!coords) {
      try {
        const info = await getJson(doFetch, `${METAR_API}/stationinfo?ids=${ruled}&format=json`);
        const s = Array.isArray(info) ? info[0] : null;
        if (num(s?.lat) !== null && num(s?.lon) !== null) {
          coords = { lat: num(s.lat)!, lon: num(s.lon)!, name: typeof s?.site === "string" ? s.site : null };
          stationCoords.set(ruled, coords);
        }
      } catch {}
    }
    if (coords) station = { icao: ruled, name: coords.name, lat: coords.lat, lon: coords.lon, source: "market rules" };
    else {
      station = { icao: ruled, name: null, lat: fallback.lat, lon: fallback.lon, source: "market rules" };
      warnings.push(`market rules name ${ruled} (not ${fallback.icao}); its coordinates could not be read, so the forecast uses ${fallback.icao}'s`);
    }
  }

  const brackets = event ? bracketsFromEvent(event) : [];
  const unit: Unit = brackets[0]?.unit ?? meta.unit;

  // 3. Observations and forecast in parallel.
  const [obsR, fcR] = await Promise.allSettled([
    getJson(doFetch, `${METAR_API}/metar?ids=${station.icao}&format=json&hours=30`),
    forecastFn(city, { lat: station.lat, lon: station.lon, station: station.icao }),
  ]);

  let observed: MarketBrief["observed"] = null;
  if (obsR.status === "fulfilled" && Array.isArray(obsR.value)) {
    const readings: MetarReading[] = [];
    for (const r of obsR.value as any[]) {
      const raw = typeof r?.rawOb === "string" ? r.rawOb : "";
      if (String(r?.metarType ?? "").toUpperCase() === "SPECI") continue;
      const at = num(r?.obsTime) !== null ? num(r.obsTime)! * 1000 : Date.parse(String(r?.reportTime ?? ""));
      if (!Number.isFinite(at) || at > now + 3600_000) continue;
      if (localDate(at, meta.tz) !== date) continue;
      const v = readMetar(raw);
      if (v) readings.push({ at, raw, ...v });
    }
    if (readings.length) {
      const best = readings.reduce((a, b) => (b.tenthsC > a.tenthsC ? b : a));
      const latest = readings.reduce((a, b) => (b.at > a.at ? b : a));
      observed = {
        high: marketDegrees(best.tenthsC, unit),
        highCelsius: best.tenthsC / 10,
        highAt: new Date(best.at).toISOString(),
        reports: readings.length,
        latestReportAt: new Date(latest.at).toISOString(),
        source: `aviationweather.gov METAR for ${station.icao}, routine reports only (SPECI excluded), local day ${date}`,
      };
    } else warnings.push(`no routine ${station.icao} report with a temperature yet for ${date}`);
  } else {
    const why = obsR.status === "rejected" ? String((obsR.reason as any)?.message ?? obsR.reason).slice(0, 120) : "unexpected response";
    warnings.push(`aviationweather.gov METAR unavailable (${why})`);
  }

  let forecast: MarketBrief["forecast"] = null;
  if (fcR.status === "fulfilled" && fcR.value) {
    const f = fcR.value;
    // Convert when the briefing's unit differs from the market's (not expected).
    const conv = (x: number | undefined) =>
      typeof x !== "number" ? null : f.unit === unit ? x : unit === "F" ? (x * 9) / 5 + 32 : ((x - 32) * 5) / 9;
    const hi = conv(f.todayMax);
    const lo = conv(f.todayMin);
    forecast = {
      high: hi === null ? null : roundHalfUp(hi),
      low: lo === null ? null : roundHalfUp(lo),
      source: f.source,
      generatedAt: f.generatedAt ?? null,
      ...(f.attribution ? { attribution: f.attribution } : {}),
    };
    if (forecast.high === null) warnings.push("forecast has no high left for today");
  } else {
    warnings.push(`forecast unavailable (${String((fcR as PromiseRejectedResult).reason?.message ?? "no data").slice(0, 120)})`);
  }

  if (!event && !observed) throw new Error(`market and observations both unavailable for ${city}: ${warnings.join("; ")}`);

  const fHigh = forecast?.high ?? null;
  const projectedHigh = observed && fHigh !== null ? Math.max(observed.high, fHigh) : (observed?.high ?? fHigh);
  if (observed) for (const b of brackets) if (b.high !== null && b.high < observed.high) b.status = "eliminated";
  const labelFor = (v: number | null) => (v === null ? null : (brackets.find((b) => inBracket(b, v))?.label ?? null));

  const sources = ["Polymarket gamma API (market rules and prices)", `aviationweather.gov METAR (${station.icao})`];
  if (forecast) sources.push(forecast.source);

  return {
    city,
    date,
    timezone: meta.tz,
    unit,
    generatedAt: new Date(now).toISOString(),
    station,
    observed,
    forecast,
    projectedHigh,
    market: event
      ? {
          eventSlug: slug,
          title: typeof event.title === "string" ? event.title : null,
          url: `https://polymarket.com/event/${slug}`,
          active: typeof event.active === "boolean" ? event.active : null,
          closed: typeof event.closed === "boolean" ? event.closed : null,
          endDate: typeof event.endDate === "string" ? event.endDate : null,
          volume: num(event.volume),
          liquidity: num(event.liquidity),
          resolutionSource: typeof event.resolutionSource === "string" ? event.resolutionSource : null,
          brackets,
        }
      : null,
    observedBracket: labelFor(observed?.high ?? null),
    forecastBracket: labelFor(fHigh),
    projectedBracket: labelFor(projectedHigh),
    warnings,
    sources,
    disclaimer: DISCLAIMER,
    note: "Paid market brief from the x402 weather agent. projectedHigh is the larger of the observed high so far and the forecast high; it is not a prediction of the outcome.",
  };
}
