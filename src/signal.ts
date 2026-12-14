// Weather Agent vs Market: the agent's own probability for every outcome of the
// active Polymarket "Highest temperature in <city> on <date>" markets, next to
// the market's implied probability, and the edge between them.
//
// Model ("station-blend-gauss-v1"):
//   1. Forecast: the day's high at the settlement station from every source
//      cleared for commercial resale (test/data-sources.test.ts): MET Norway
//      Locationforecast "complete" (ECMWF-based, all cities) and, for US
//      stations, the US National Weather Service forecast (NDFD/NBM based,
//      daytime-period high). Sources whose free tier is non-commercial are
//      not used, since the signal is sold.
//   2. Distribution: an equal-weight mixture of normals, one per source,
//      centred on that source's high, with a lead-dependent sigma for
//      point-forecast error (SIGMA_C). Where the sources disagree the mixture
//      widens on its own.
//   3. Whole-degree reporting: the market resolves on the station's high in
//      whole degrees, so an outcome "62-63F" is the probability that the true
//      high lies in [61.5, 63.5).
//   4. Same day: when routine METAR reports already show a high for the local
//      day, the final high cannot be lower, so each component is truncated
//      below the observed high (all of its weight goes to the observed bracket
//      when it lies entirely below).
//   5. Every probability is floored at 0.1% and the outcomes renormalised.
//
// Learned from open-source Polymarket weather projects (see README
// "Probability engine"): Gaussian bucket probabilities around blended point
// forecasts (MihirM9/polymarket-weather-bot, bochorno-bot), whole-degree
// bucket edges and spread from model disagreement
// (amirmohamadazimi/Poly-Weather-Bot, MIT), and its finding that the market
// price is often the better forecast. No code was copied. v1 is neither
// bias-corrected per station nor calibrated; the public /scoreboard measures it.
//
// Market implied probability: each outcome's YES price from the gamma API,
// normalised so the outcomes sum to 1 (removes the book's overround).
//
// Not financial advice. Not affiliated with Polymarket.
import { CITIES, localDate, UPSTREAM_TIMEOUT_MS, USER_AGENT, type Unit } from "./briefing.js";
import { GAMMA_API, METAR_API, bracketsFromEvent, marketDegrees, readMetar, type MarketBracket } from "./market.js";
import { MARKET_CITIES, SETTLEMENT_STATIONS, stationFromRules, polymarketEventSlug } from "./stations.js";

export const MET_COMPLETE_API = "https://api.met.no/weatherapi/locationforecast/2.0/complete";
export const NWS_API = "https://api.weather.gov";
export const MODEL_ID = "station-blend-gauss-v1";
// Point-forecast error of a day's high, in C, by lead (0 = the market's own
// local day, rest of day; 1 = tomorrow; 2+ = later). Typical day-1 max-temp
// MAE of NWS/ECMWF guidance is about 1.2-1.4 C, i.e. sigma ~1.6 C.
export const SIGMA_C = [1.0, 1.6, 1.9, 2.2];
export const sigmaFor = (lead: number, unit: Unit) => SIGMA_C[Math.min(Math.max(lead, 0), SIGMA_C.length - 1)] * (unit === "F" ? 1.8 : 1);
export const US_CITIES = new Set(["NYC", "Chicago", "Miami", "Houston", "LA", "SF", "Denver", "Seattle", "Atlanta"]);
export const PROB_FLOOR = 0.001;
export const SIGNAL_DISCLAIMER =
  "Not financial advice. Not affiliated with Polymarket. Model probabilities are experimental and uncalibrated; markets resolve on their own rules and resolution source.";

// ---------------------------------------------------------------- math

// Standard normal CDF via erf (Abramowitz & Stegun 7.1.26, |error| < 1.5e-7).
export function normalCdf(z: number): number {
  if (z === Infinity) return 1;
  if (z === -Infinity) return 0;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

export interface Member {
  value: number; // daily max, in the market unit
  weight: number;
}

export interface Interval {
  low: number | null; // inclusive whole degrees, null = open
  high: number | null;
}

// Continuous bounds of a whole-degree outcome: [low - 0.5, high + 0.5).
export const edges = (b: Interval): [number, number] => [b.low === null ? -Infinity : b.low - 0.5, b.high === null ? Infinity : b.high + 0.5];

// Probability of each outcome for kernel-dressed members, optionally truncated
// below an observed whole-degree high. Returns raw probabilities (sum may be
// below 1 only if the outcomes do not cover the line).
export function bucketProbabilities(members: Member[], outcomes: Interval[], sigma: number, observedHigh?: number | null): number[] {
  if (!(sigma > 0)) throw new Error("sigma must be positive");
  const total = members.reduce((s, m) => s + (Number.isFinite(m.value) && m.weight > 0 ? m.weight : 0), 0);
  const out = outcomes.map(() => 0);
  if (!(total > 0)) return out;
  const floor = typeof observedHigh === "number" && Number.isFinite(observedHigh) ? observedHigh - 0.5 : -Infinity;
  const observedIdx = floor === -Infinity ? -1 : outcomes.findIndex((o) => (o.low === null || observedHigh! >= o.low) && (o.high === null || observedHigh! <= o.high));
  for (const m of members) {
    if (!Number.isFinite(m.value) || !(m.weight > 0)) continue;
    const w = m.weight / total;
    const cdf = (x: number) => normalCdf((x - m.value) / sigma);
    const below = cdf(floor);
    const mass = 1 - below;
    if (mass < 1e-9) {
      // The whole kernel sits below what was already observed.
      if (observedIdx >= 0) out[observedIdx] += w;
      continue;
    }
    outcomes.forEach((o, i) => {
      const [a, b] = edges(o);
      const lo = Math.max(a, floor);
      if (b <= lo) return;
      out[i] += (w * (cdf(b) - cdf(lo))) / mass;
    });
  }
  return out;
}

// Floor every probability and renormalise to sum 1.
export function normalize(ps: number[], floor = PROB_FLOOR): number[] {
  const f = ps.map((p) => (Number.isFinite(p) ? Math.max(p, floor) : floor));
  const s = f.reduce((a, b) => a + b, 0);
  return f.map((p) => p / s);
}

// Market implied probabilities: YES prices normalised to sum 1. Null when any
// outcome has no price or the prices sum to zero.
export function impliedProbabilities(prices: (number | null)[]): number[] | null {
  if (!prices.length || prices.some((p) => p === null || !Number.isFinite(p) || p < 0)) return null;
  const s = (prices as number[]).reduce((a, b) => a + b, 0);
  if (!(s > 0)) return null;
  return (prices as number[]).map((p) => p / s);
}

// Multi-category Brier score: sum over outcomes of (p - o)^2, 0 (perfect) to 2.
export function brierScore(ps: number[], winner: number): number {
  if (!Number.isInteger(winner) || winner < 0 || winner >= ps.length) throw new Error("winner index out of range");
  return ps.reduce((s, p, i) => s + (p - (i === winner ? 1 : 0)) ** 2, 0);
}

export const cToF = (c: number) => (c * 9) / 5 + 32;
export const round4 = (x: number) => Math.round(x * 1e4) / 1e4;

// ---------------------------------------------------------------- forecasts

export interface SourceHighs {
  source: "MET Norway" | "NWS";
  // Local date -> forecast high in C.
  highs: Record<string, number>;
  updatedAt: string | null;
}

// Day highs per local date from a MET Norway "complete" response: the larger of
// the instant temperatures in the local day and the 1 h / 6 h period maxima
// whose period starts in that day. Celsius.
export function metDailyHighs(body: any, tz: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const step of body?.properties?.timeseries ?? []) {
    const t = Date.parse(step?.time);
    if (!Number.isFinite(t)) continue;
    const day = localDate(t, tz);
    const cands = [step?.data?.instant?.details?.air_temperature, step?.data?.next_1_hours?.details?.air_temperature_max, step?.data?.next_6_hours?.details?.air_temperature_max];
    for (const v of cands) if (typeof v === "number" && Number.isFinite(v) && v > -90 && v < 65) out[day] = Math.max(out[day] ?? -Infinity, v);
  }
  return out;
}

// Day highs per local date from an NWS forecast: the daytime period's
// temperature (NWS's forecast high), converted to C. The period's startTime
// carries the local offset, so its date part is the local date. Days with no
// daytime period left (after about 6 pm local) are left out.
export function nwsDailyHighs(body: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of body?.properties?.periods ?? []) {
    if (p?.isDaytime !== true || typeof p?.startTime !== "string" || typeof p?.temperature !== "number") continue;
    const c = p.temperatureUnit === "C" ? p.temperature : ((p.temperature - 32) * 5) / 9;
    const day = p.startTime.slice(0, 10);
    out[day] = Math.max(out[day] ?? -Infinity, c);
  }
  return out;
}

export function forecastMembers(sources: SourceHighs[], date: string, unit: Unit): Member[] {
  const vals = sources.map((s) => s.highs[date]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return vals.map((v) => ({ value: unit === "F" ? cToF(v) : v, weight: 1 / vals.length }));
}

// ---------------------------------------------------------------- time

// UTC instant at which a local calendar day ends (the next local midnight).
export function localDayEnd(date: string, tz: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const target = Date.UTC(y, m - 1, d + 1); // the wall-clock instant 00:00 of the next day
  const offsetAt = (t: number) => {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(t);
    const g = (k: string) => Number(p.find((x) => x.type === k)!.value);
    return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"), g("second")) - t;
  };
  let t = target - offsetAt(target);
  t = target - offsetAt(t);
  return t;
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- market ids

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const SLUG_RE = /^highest-temperature-in-([a-z-]+)-on-([a-z]+)-(\d{1,2})-(\d{4})$/;

// Parse a market id (the Polymarket event slug) into city and local date.
export function parseMarketId(id: string): { city: string; date: string } | undefined {
  const m = SLUG_RE.exec(String(id ?? ""));
  if (!m) return undefined;
  const city = MARKET_CITIES.find((c) => SETTLEMENT_STATIONS[c].polymarketSlug === m[1]);
  const month = MONTHS.indexOf(m[2]);
  const day = Number(m[3]);
  const year = Number(m[4]);
  if (!city || month < 0 || day < 1 || day > 31) return undefined;
  const date = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  if (new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return undefined; // e.g. february-30
  if (polymarketEventSlug(city, date) !== id) return undefined;
  return { city, date };
}

// Market ids the engine covers right now: each market city's local today and
// the next two local days.
export function activeMarketKeys(now: number, days = 3): { city: string; date: string; marketId: string; lead: number }[] {
  const out: { city: string; date: string; marketId: string; lead: number }[] = [];
  for (const city of MARKET_CITIES) {
    const today = localDate(now, CITIES[city].tz);
    for (let lead = 0; lead < days; lead++) {
      const date = addDays(today, lead);
      out.push({ city, date, marketId: polymarketEventSlug(city, date), lead });
    }
  }
  return out;
}

// ---------------------------------------------------------------- signals

export interface OutcomeSignal {
  label: string;
  low: number | null;
  high: number | null;
  agentProbability: number;
  marketProbability: number | null;
  yesPrice: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  edge: number | null; // agentProbability - marketProbability
}

export interface MarketSignal {
  marketId: string;
  city: string;
  date: string;
  timezone: string;
  unit: Unit;
  url: string;
  question: string | null;
  station: { icao: string; lat: number; lon: number };
  closesAt: string; // end of the local day (UTC)
  leadHours: number; // from generatedAt to closesAt
  observedHigh: number | null;
  // Blended forecast high, each source's high, the error sigma and the lead in
  // local days (0 = the market's own day), all in the market unit.
  forecast: { high: number; sources: Record<string, number>; sigma: number; lead: number; unit: Unit };
  outcomes: OutcomeSignal[];
  bestEdge: { label: string; edge: number; agentProbability: number; marketProbability: number } | null;
  warnings: string[];
}

export interface SignalReport {
  generatedAt: string;
  model: string;
  method: string;
  markets: MarketSignal[];
  skipped: { marketId: string; reason: string }[];
  sources: string[];
  attribution: string;
  disclaimer: string;
}

export interface SignalDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

const headers = { "User-Agent": USER_AGENT, Accept: "application/json" };
async function getJson(doFetch: typeof fetch, url: string, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<any> {
  const res = await doFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

const metUrlFor = (lat: number, lon: number) => `${MET_COMPLETE_API}?lat=${Number(lat.toFixed(4))}&lon=${Number(lon.toFixed(4))}`;
// NWS /points (lat/lon -> forecast URL) does not change; kept for the process.
const nwsForecastUrls = new Map<string, string>();

async function fetchSources(doFetch: typeof fetch, city: string, now: number = Date.now()): Promise<{ sources: SourceHighs[]; warnings: string[] }> {
  const st = SETTLEMENT_STATIONS[city];
  const tz = CITIES[city].tz;
  const warnings: string[] = [];
  const met = getJson(doFetch, metUrlFor(st.lat, st.lon)).then((b) => ({ source: "MET Norway" as const, highs: metDailyHighs(b, tz), updatedAt: typeof b?.properties?.meta?.updated_at === "string" ? b.properties.meta.updated_at : null }));
  const nws = US_CITIES.has(city)
    ? (async () => {
        let url = nwsForecastUrls.get(city);
        if (!url) {
          const pt = await getJson(doFetch, `${NWS_API}/points/${st.lat.toFixed(4)},${st.lon.toFixed(4)}`);
          url = pt?.properties?.forecast;
          if (typeof url !== "string" || !url.startsWith(`${NWS_API}/`)) throw new Error("nws points: no forecast url");
          nwsForecastUrls.set(city, url);
        }
        const f = await getJson(doFetch, url);
        const updated = Date.parse(String(f?.properties?.updateTime ?? f?.properties?.generatedAt ?? ""));
        if (Number.isFinite(updated) && now - updated > 12 * 3600_000) throw new Error("nws forecast is stale");
        return { source: "NWS" as const, highs: nwsDailyHighs(f), updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : null };
      })()
    : null;
  const [m, n] = await Promise.allSettled([met, nws ?? Promise.resolve(null)]);
  const sources: SourceHighs[] = [];
  if (m.status === "fulfilled") sources.push(m.value);
  else warnings.push(`MET Norway unavailable (${String((m.reason as any)?.message ?? m.reason).slice(0, 80)})`);
  if (n.status === "fulfilled" && n.value) sources.push(n.value);
  else if (n.status === "rejected") warnings.push(`NWS unavailable (${String((n.reason as any)?.message ?? n.reason).slice(0, 80)})`);
  if (!sources.length) throw new Error(`no forecast source available for ${city}: ${warnings.join("; ")}`);
  return { sources, warnings };
}

// Short caches: forecasts change a few times a day, prices by the minute.
export const FORECAST_CACHE_MS = 20 * 60_000;
export const EVENTS_CACHE_MS = 60_000;
export const METAR_CACHE_MS = 5 * 60_000;
const caches = new Map<string, { at: number; value: Promise<any> }>();
export function clearSignalCache() {
  caches.clear();
  nwsForecastUrls.clear();
}
function cached<T>(key: string, ttl: number, now: number, make: () => Promise<T>): Promise<T> {
  const hit = caches.get(key);
  if (hit && now - hit.at < ttl) return hit.value;
  const value = make();
  caches.set(key, { at: now, value });
  // A failed fetch is not cached.
  value.catch(() => caches.get(key)?.value === value && caches.delete(key));
  return value;
}

async function fetchEvents(doFetch: typeof fetch, slugs: string[]): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  for (let i = 0; i < slugs.length; i += 20) {
    const qs = slugs.slice(i, i + 20).map((s) => `slug=${encodeURIComponent(s)}`).join("&");
    const list = await getJson(doFetch, `${GAMMA_API}/events?${qs}`);
    for (const e of Array.isArray(list) ? list : []) if (typeof e?.slug === "string") out.set(e.slug, e);
  }
  return out;
}

// Observed whole-degree high so far on a station's local day from routine
// METARs (same reading rules as /market-brief).
export function observedHighFrom(rows: any[], icao: string, date: string, tz: string, unit: Unit, now: number): number | null {
  let best: number | null = null;
  for (const r of rows ?? []) {
    if (String(r?.icaoId ?? r?.stationId ?? "").toUpperCase() !== icao) continue;
    if (String(r?.metarType ?? "").toUpperCase() === "SPECI") continue;
    const at = typeof r?.obsTime === "number" ? r.obsTime * 1000 : Date.parse(String(r?.reportTime ?? ""));
    if (!Number.isFinite(at) || at > now + 3600_000 || localDate(at, tz) !== date) continue;
    const v = readMetar(typeof r?.rawOb === "string" ? r.rawOb : "");
    if (v && (best === null || v.tenthsC > best)) best = v.tenthsC;
  }
  return best === null ? null : marketDegrees(best, unit);
}

export function signalForMarket(args: {
  city: string;
  date: string;
  event: any;
  sources: SourceHighs[];
  observedHigh: number | null;
  now: number;
}): { signal?: MarketSignal; skip?: string } {
  const { city, date, event, sources, now } = args;
  const marketId = polymarketEventSlug(city, date);
  if (!event) return { skip: "no Polymarket event" };
  if (event.closed === true) return { skip: "market closed" };
  const tz = CITIES[city].tz;
  const closesAt = localDayEnd(date, tz);
  if (now >= closesAt) return { skip: "local day already over (awaiting resolution)" };
  const brackets: MarketBracket[] = bracketsFromEvent(event);
  if (brackets.length < 2) return { skip: "market outcomes could not be read" };
  const unit = brackets[0].unit;
  if (brackets.some((b) => b.unit !== unit)) return { skip: "mixed units in market outcomes" };
  const members = forecastMembers(sources, date, unit);
  if (!members.length) return { skip: "no forecast high for this date" };
  const warnings: string[] = [];
  const station = SETTLEMENT_STATIONS[city];
  const ruled = stationFromRules(event);
  let observedHigh = localDate(now, tz) === date ? args.observedHigh : null;
  if (ruled && ruled !== station.icao) {
    warnings.push(`market rules name ${ruled}, not ${station.icao}; forecast uses ${station.icao}'s location and the observed high is not applied`);
    observedHigh = null;
  }
  const lead = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${localDate(now, tz)}T00:00:00Z`)) / 86400_000);
  const sigma = sigmaFor(lead, unit);
  const agent = normalize(bucketProbabilities(members, brackets, sigma, observedHigh));
  const market = impliedProbabilities(brackets.map((b) => b.yesPrice));
  if (!market) warnings.push("market prices incomplete; no edge computed");
  const outcomes: OutcomeSignal[] = brackets.map((b, i) => ({
    label: b.label,
    low: b.low,
    high: b.high,
    agentProbability: round4(agent[i]),
    marketProbability: market ? round4(market[i]) : null,
    yesPrice: b.yesPrice,
    bestBid: b.bestBid,
    bestAsk: b.bestAsk,
    edge: market ? round4(agent[i] - market[i]) : null,
  }));
  let bestEdge: MarketSignal["bestEdge"] = null;
  for (const o of outcomes) if (o.edge !== null && o.edge > 0 && (!bestEdge || o.edge > bestEdge.edge)) bestEdge = { label: o.label, edge: o.edge, agentProbability: o.agentProbability, marketProbability: o.marketProbability! };
  const mean = members.reduce((s, m) => s + m.value * m.weight, 0) / members.reduce((s, m) => s + m.weight, 0);
  const perSource = Object.fromEntries(sources.filter((s) => typeof s.highs[date] === "number").map((s) => [s.source, Math.round((unit === "F" ? cToF(s.highs[date]) : s.highs[date]) * 10) / 10]));
  return {
    signal: {
      marketId,
      city,
      date,
      timezone: tz,
      unit,
      url: `https://polymarket.com/event/${marketId}`,
      question: typeof event.title === "string" ? event.title : null,
      station: { icao: station.icao, lat: station.lat, lon: station.lon },
      closesAt: new Date(closesAt).toISOString(),
      leadHours: Math.round(((closesAt - now) / 3600_000) * 10) / 10,
      observedHigh,
      forecast: { high: Math.round(mean * 10) / 10, sources: perSource, sigma: Math.round(sigma * 100) / 100, lead, unit },
      outcomes,
      bestEdge,
      warnings,
    },
  };
}

export const METHOD =
  "Equal-weight mixture of normals around each source's forecast high at the settlement station (MET Norway for every city, plus the US National Weather Service for US stations), sigma 1.0/1.6/1.9/2.2 C for the market's own day / 1 / 2 / 3+ days ahead; whole-degree outcomes integrated over [low-0.5, high+0.5); same-day components truncated below the observed METAR high; probabilities floored at 0.1% and renormalised. Market probability = YES prices normalised to sum 1. edge = agent - market.";

export async function buildSignals(deps: SignalDeps = {}, only?: { city: string; date: string }): Promise<SignalReport> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? Date.now)();
  const keys = only ? [{ ...only, marketId: polymarketEventSlug(only.city, only.date), lead: 0 }] : activeMarketKeys(now);
  const cities = [...new Set(keys.map((k) => k.city))];
  const slugs = keys.map((k) => k.marketId);
  const icaos = cities.map((c) => SETTLEMENT_STATIONS[c].icao);
  const [evR, ensR, metR] = await Promise.allSettled([
    cached(`events|${slugs.join(",")}`, EVENTS_CACHE_MS, now, () => fetchEvents(doFetch, slugs)),
    Promise.allSettled(cities.map((c) => cached(`fc|${c}`, FORECAST_CACHE_MS, now, () => fetchSources(doFetch, c, now)))),
    cached(`metar|${icaos.join(",")}`, METAR_CACHE_MS, now, () => getJson(doFetch, `${METAR_API}/metar?ids=${icaos.join(",")}&format=json&hours=30`)),
  ]);
  if (evR.status === "rejected") throw new Error(`Polymarket gamma API unavailable (${String(evR.reason?.message ?? evR.reason).slice(0, 120)})`);
  if (ensR.status === "rejected") throw new Error("forecast sources unavailable");
  const events = evR.value as Map<string, any>;
  const forecasts = ensR.value;
  if (forecasts.every((f) => f.status === "rejected")) throw new Error(`forecast sources unavailable (${String((forecasts[0] as PromiseRejectedResult)?.reason?.message ?? "").slice(0, 120)})`);
  const metars: any[] = metR.status === "fulfilled" && Array.isArray(metR.value) ? metR.value : [];
  const markets: MarketSignal[] = [];
  const skipped: { marketId: string; reason: string }[] = [];
  for (const k of keys) {
    const fc = forecasts[cities.indexOf(k.city)];
    if (fc.status === "rejected") {
      skipped.push({ marketId: k.marketId, reason: String(fc.reason?.message ?? "forecast unavailable").slice(0, 160) });
      continue;
    }
    const tz = CITIES[k.city].tz;
    const event = events.get(k.marketId) ?? null;
    const unit: Unit = (event ? bracketsFromEvent(event)[0]?.unit : undefined) ?? CITIES[k.city].unit;
    const observed = localDate(now, tz) === k.date ? observedHighFrom(metars, SETTLEMENT_STATIONS[k.city].icao, k.date, tz, unit, now) : null;
    const r = signalForMarket({ city: k.city, date: k.date, event, sources: fc.value.sources, observedHigh: observed, now });
    if (r.signal) {
      if (metR.status === "rejected" && localDate(now, tz) === k.date) r.signal.warnings.push("METAR observations unavailable; same-day high not applied");
      r.signal.warnings.push(...fc.value.warnings);
      markets.push(r.signal);
    } else skipped.push({ marketId: k.marketId, reason: r.skip! });
  }
  return {
    generatedAt: new Date(now).toISOString(),
    model: MODEL_ID,
    method: METHOD,
    markets,
    skipped,
    sources: ["MET Norway Locationforecast 2.0 (CC BY 4.0)", "US National Weather Service forecast (public domain, US stations)", "Polymarket gamma API (outcomes and prices)", "aviationweather.gov METAR (same-day observed high)"],
    attribution: "Data from MET Norway, licensed under CC BY 4.0",
    disclaimer: SIGNAL_DISCLAIMER,
  };
}
