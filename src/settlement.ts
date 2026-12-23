// Free Settlement Checker (GET /settlement, /settlement/today,
// /settlement/cities, MCP get_settlement_status).
//
// For each Polymarket "Highest temperature in <city> on <date>" market it
// reports facts, not forecasts: which station and rules the market settles
// on, the highest qualifying observation so far in the station's local day,
// which brackets that already rules out, how many hours of the local day are
// left, the market's current favourite, how fresh the data is, and anything
// that could make the settlement differ from a naive reading.
//
// Sources (all free and public):
//   - markets and rules: Polymarket gamma API, every active weather event,
//     discovered dynamically (about 50 cities)
//   - observations: aviationweather.gov METAR (public domain); the Iowa
//     Environmental Mesonet METAR archive as a fallback for a station the
//     first source did not answer for
//   - Hong Kong: Hong Kong Observatory open data (max since midnight)
//
// Caching: market list 3 min, METAR 5 min, HKO 5 min, whole reports 2 min.
// Informational only, not financial advice. Not affiliated with Polymarket.
import { localDate, UPSTREAM_TIMEOUT_MS, USER_AGENT, type Unit } from "./briefing.js";
import { GAMMA_API, METAR_API, fetchMetarChunk, mapLimit, metarChunks, bracketsFromEvent, unreadableOutcomes, inBracket, marketDegrees, routineReadings, type MarketBracket, type RoutineReading } from "./market.js";
import { RESOLUTION_STATIONS, HKO_STATION, type ResolutionStation } from "./settlement-stations.js";
import { SETTLEMENT_STATIONS } from "./stations.js";
import { normalizeName, timezoneFor } from "./geo.js";

export const IEM_ASOS_API = "https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py";
export const HKO_MAXMIN_CSV = "https://data.weather.gov.hk/weatherAPI/hko_data/regional-weather/latest_since_midnight_maxmin.csv";
export const SETTLEMENT_DISCLAIMER =
  "Informational only, not financial advice. Not affiliated with Polymarket. Observations are provisional and can be corrected; each market resolves on its own rules and resolution source (see settlement.resolutionSource).";
export const MARKETS_CACHE_MS = 3 * 60_000;
export const OBS_CACHE_MS = 5 * 60_000;
export const REPORT_CACHE_MS = 2 * 60_000;
// A routine report is expected at least hourly; more than this between two
// reports (or since the last one) is flagged.
export const GAP_MINUTES = 75;

export type SettlementType = "metar" | "hko" | "wunderground" | "unknown";

export interface SettlementRules {
  type: SettlementType;
  unit: Unit;
  // How the qualifying value is read and rounded, in plain words.
  value: string;
  rounding: string;
  conversion: string | null;
  // Rules text says how ties between whole degrees are broken.
  roundingStated: boolean;
  // Station ids named in the rules text, when they differ from the
  // resolution source (empty when they agree).
  conflictingStations?: string[];
}

export interface MarketDescriptor {
  marketId: string; // gamma event slug
  title: string | null;
  city: string; // as Polymarket titles it
  citySlug: string;
  date: string; // market (station-local) date, YYYY-MM-DD
  url: string;
  active: boolean | null;
  closed: boolean | null;
  volume: number | null;
  liquidity: number | null;
  resolutionSource: string | null;
  stationId: string | null; // ICAO, or "HKO"
  rules: SettlementRules;
  brackets: MarketBracket[];
  // Outcome titles that could not be read as brackets (absent when none).
  unreadableOutcomes?: string[];
}

export const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

export function dateFromSlug(slug: string): string | undefined {
  const m = /-on-([a-z]+)-(\d{1,2})-(\d{4})$/.exec(slug);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1]);
  if (month < 0) return undefined;
  return `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

// Hostname of a URL, lowercased; "" when it is not a URL.
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function rulesFromEvent(event: any, unit: Unit): { type: SettlementType; stationId: string | null; rules: SettlementRules } {
  const desc = typeof event?.description === "string" ? event.description : "";
  const src = typeof event?.resolutionSource === "string" ? event.resolutionSource : "";
  const conversion = unit === "F" ? "°F = °C × 9/5 + 32 from the tenths-of-°C reading, then rounded" : null;
  const host = hostOf(src);
  const onHost = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  if (/hong kong observatory/i.test(desc) || onHost("weather.gov.hk")) {
    return {
      type: "hko",
      stationId: "HKO",
      rules: {
        type: "hko",
        unit,
        value: "Hong Kong Observatory 'Absolute Daily Max (deg. C)' in its Daily Extract, to one decimal place; revisions after the first publication are not used",
        rounding: /one decimal place/i.test(desc) ? "The rules say the source's one-decimal precision is used but do not say how a value such as 21.6 maps to whole-degree brackets" : "not stated",
        conversion: null,
        roundingStated: false,
      },
    };
  }
  const fromAwc = onHost("aviationweather.gov") ? /[?&]ids=([A-Z0-9]{4})\b/.exec(src) : null;
  if (onHost("aviationweather.gov")) {
    const halfUp = /exactly half rounded up/i.test(desc);
    const named = [...new Set([...desc.matchAll(/\(([A-Z][A-Z0-9]{3})\)/g)].map((x: RegExpMatchArray) => x[1]))];
    const stationId = fromAwc ? fromAwc[1] : (named[0] ?? null);
    const conflicting = named.filter((x) => x !== stationId);
    return {
      type: "metar",
      stationId,
      rules: {
        type: "metar",
        unit,
        value: "Highest temperature in any routine METAR for the station on the market date (station local time): the hourly T-group remark in tenths of °C when present, else the whole-degree body temperature; SPECI reports do not count",
        rounding: halfUp ? `Rounded to the nearest whole °${unit}, a value ending in exactly .5 rounds up` : "not stated in the rules text",
        conversion,
        roundingStated: halfUp,
        ...(conflicting.length ? { conflictingStations: conflicting } : {}),
      },
    };
  }
  if (onHost("wunderground.com")) {
    const wu = /\/([A-Z0-9]{4})\/?$/.exec(src);
    return {
      type: "wunderground",
      stationId: wu ? wu[1] : null,
      rules: {
        type: "wunderground",
        unit,
        value: "Highest temperature on Weather Underground's daily history page for the station, once finalised",
        rounding: /whole degrees/i.test(desc) ? `Whole degrees °${unit} as Weather Underground shows them` : "not stated",
        conversion: null,
        roundingStated: /whole degrees/i.test(desc),
      },
    };
  }
  return { type: "unknown", stationId: /\(([A-Z][A-Z0-9]{3})\)/.exec(desc)?.[1] ?? null, rules: { type: "unknown", unit, value: "see the market rules", rounding: "not stated", conversion: null, roundingStated: false } };
}

// One gamma event -> a market descriptor, or undefined when it is not a
// daily highest-temperature market with readable brackets.
export function describeEvent(event: any): MarketDescriptor | undefined {
  const slug = typeof event?.slug === "string" ? event.slug : "";
  const m = /^highest-temperature-in-(.+)-on-[a-z]+-\d{1,2}-\d{4}$/.exec(slug);
  const date = dateFromSlug(slug);
  if (!m || !date) return undefined;
  const brackets = bracketsFromEvent(event);
  if (!brackets.length) return undefined;
  const unit = brackets[0].unit;
  const title = typeof event.title === "string" ? event.title : null;
  const city = (title && /^Highest temperature in (.+?) on /i.exec(title)?.[1]) || RESOLUTION_STATIONS[Object.keys(RESOLUTION_STATIONS).find((k) => RESOLUTION_STATIONS[k].slug === m[1]) ?? ""]?.city || m[1];
  const { stationId, rules } = rulesFromEvent(event, unit);
  return {
    marketId: slug,
    title,
    city,
    citySlug: m[1],
    date,
    url: `https://polymarket.com/event/${slug}`,
    active: typeof event.active === "boolean" ? event.active : null,
    closed: typeof event.closed === "boolean" ? event.closed : null,
    volume: num(event.volume),
    liquidity: num(event.liquidity),
    resolutionSource: typeof event.resolutionSource === "string" && event.resolutionSource ? event.resolutionSource : rules.type === "hko" ? "https://www.weather.gov.hk/en/cis/climat.htm" : null,
    stationId,
    rules,
    brackets,
    ...(unreadableOutcomes(event).length ? { unreadableOutcomes: unreadableOutcomes(event).slice(0, 20) } : {}),
  };
}

export interface StationInfo {
  id: string;
  name: string | null;
  lat: number | null;
  lon: number | null;
  timezone: string;
  timezoneSource: string;
}

export function stationInfo(desc: MarketDescriptor, metarRows: any[] = []): StationInfo | undefined {
  if (desc.rules.type === "hko") return { id: "HKO", name: HKO_STATION.name, lat: HKO_STATION.lat, lon: HKO_STATION.lon, timezone: HKO_STATION.timezone, timezoneSource: "station table" };
  const id = desc.stationId;
  if (!id) return undefined;
  const known: ResolutionStation | undefined = RESOLUTION_STATIONS[id];
  if (known) return { id, name: known.name, lat: known.lat, lon: known.lon, timezone: known.timezone, timezoneSource: "station table" };
  const row = metarRows.find((r) => String(r?.icaoId ?? "").toUpperCase() === id && num(r?.lat) !== null && num(r?.lon) !== null);
  if (!row) return undefined;
  const tz = timezoneFor(num(row.lat)!, num(row.lon)!);
  return { id, name: typeof row.name === "string" ? row.name : null, lat: num(row.lat), lon: num(row.lon), timezone: tz.timezone, timezoneSource: tz.source };
}

// Start and end (ms) of a local calendar day in a time zone: the first
// millisecond whose local date is `date`, and the first of the next day.
// Binary search over Intl, so daylight-saving days come out 23 or 25 hours.
export function localDayBounds(date: string, tz: string): { start: number; end: number } {
  const startOf = (d: string) => {
    let lo = Date.parse(`${d}T00:00:00Z`) - 15 * 3600_000; // before local midnight in every zone (UTC+14 is 14 h ahead)
    let hi = Date.parse(`${d}T00:00:00Z`) + 15 * 3600_000; // after local midnight in every zone (UTC-12 is 12 h behind)
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (localDate(mid, tz) < d) lo = mid;
      else hi = mid;
    }
    return hi;
  };
  const next = new Date(Date.parse(`${date}T12:00:00Z`) + 86400_000).toISOString().slice(0, 10);
  return { start: startOf(date), end: startOf(next) };
}

export interface Observations {
  source: string;
  readings: { at: number; tenthsC: number; fromRemark: boolean }[];
  fetchedAt: number;
  fallback?: boolean;
}

export interface SettlementRisk {
  code: string;
  note: string;
}

export interface BracketStatus {
  label: string;
  low: number | null;
  high: number | null;
  yesPrice: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  impliedProbability: number | null;
  status: "dead" | "alive" | "contains_observed_max";
  deadReason?: string;
  // When the observations first ruled the bracket out (the first reading
  // above it, or the end of the local day), ISO. Present on dead brackets.
  deadAt?: string;
}

export interface SettlementReport {
  marketId: string;
  city: string;
  date: string;
  title: string | null;
  url: string;
  phase: "not_started" | "in_progress" | "day_over";
  settlement: {
    type: SettlementType;
    station: StationInfo | null;
    resolutionSource: string | null;
    unit: Unit;
    rules: SettlementRules;
  };
  localDay: { start: string; end: string; timezone: string; hoursLeft: number };
  observed: {
    maxCelsius: number;
    maxMarketValue: number; // rounded the market's way, in the market unit
    maxAt: string;
    maxAtLocal: string;
    maxPrecision: "tenths (T-group)" | "whole °C (body)" | "tenths (HKO)";
    reportsCounted: number;
    lastObservationAt: string;
    lastObservationAgeMinutes: number;
    latestCelsius: number;
    source: string;
  } | null;
  brackets: BracketStatus[];
  deadBrackets: string[];
  observedBracket: string | null;
  favourite: { label: string; yesPrice: number; impliedProbability: number | null; isDead: boolean } | null;
  freshness: { generatedAt: string; observationsFetchedAt: string | null; lastObservationAgeMinutes: number | null; stale: boolean };
  risks: SettlementRisk[];
  market: { active: boolean | null; closed: boolean | null; volume: number | null; liquidity: number | null };
}

const iso = (ms: number) => new Date(ms).toISOString();
const localTime = (ms: number, tz: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(ms).replace(" ", "T");
const round1 = (x: number) => Math.round(x * 10) / 10;

// Pure core: one market, its station's readings for the market date, now.
export function settlementReport(desc: MarketDescriptor, station: StationInfo | null, obs: Observations | null, now: number): SettlementReport {
  const tz = station?.timezone ?? "UTC";
  const { start, end } = localDayBounds(desc.date, tz);
  const phase: SettlementReport["phase"] = now < start ? "not_started" : now >= end ? "day_over" : "in_progress";
  const unit = desc.rules.unit;
  const risks: SettlementRisk[] = [];
  const readings = (obs?.readings ?? []).filter((r) => r.at >= start && r.at < end && r.at <= now + 3600_000).sort((a, b) => a.at - b.at);

  let observed: SettlementReport["observed"] = null;
  let floorValue: number | null = null; // the final value cannot be below this
  if (readings.length) {
    const max = readings.reduce((a, b) => (b.tenthsC > a.tenthsC ? b : a));
    const last = readings[readings.length - 1];
    const isHko = desc.rules.type === "hko";
    // HKO: the rules do not say how tenths map to whole-degree brackets, so
    // the truncated whole degree is reported and only what holds under both
    // rounding and truncation is used for "dead".
    const rounded = isHko ? Math.floor(max.tenthsC / 10) : marketDegrees(max.tenthsC, unit);
    floorValue = rounded;
    const ageMin = Math.round((now - last.at) / 60_000);
    observed = {
      maxCelsius: max.tenthsC / 10,
      maxMarketValue: rounded,
      maxAt: iso(max.at),
      maxAtLocal: localTime(max.at, tz),
      maxPrecision: isHko ? "tenths (HKO)" : max.fromRemark ? "tenths (T-group)" : "whole °C (body)",
      reportsCounted: readings.length,
      lastObservationAt: iso(last.at),
      lastObservationAgeMinutes: ageMin,
      latestCelsius: last.tenthsC / 10,
      source: obs!.source,
    };
    // Rounding edge: a 0.1 °C correction down would change the rounded value.
    if (!isHko && marketDegrees(max.tenthsC - 1, unit) !== rounded) {
      risks.push({ code: "rounding_edge", note: `The max so far (${(max.tenthsC / 10).toFixed(1)} °C) is 0.1 °C from a rounding boundary: ${rounded}°${unit} now, ${marketDegrees(max.tenthsC - 1, unit)}°${unit} if it were corrected down by 0.1 °C.` });
    }
    if (!isHko && unit === "F" && !max.fromRemark) {
      risks.push({ code: "whole_degree_reading", note: "The max so far comes from a report without the tenths remark, so it is a whole °C value converted to °F; a later tenths reading can land on a different whole °F." });
    }
    if (!isHko) {
      let gap = 0;
      for (let i = 1; i < readings.length; i++) gap = Math.max(gap, readings[i].at - readings[i - 1].at);
      if (gap > GAP_MINUTES * 60_000) risks.push({ code: "observation_gap", note: `A gap of ${Math.round(gap / 60_000)} minutes between routine reports today; the source may be missing observations, which the resolver may fill later.` });
    }
    if (phase === "in_progress" && ageMin > (isHko ? 30 : GAP_MINUTES)) {
      risks.push({ code: "stale_observations", note: `The latest ${isHko ? "HKO reading" : "routine report"} is ${ageMin} minutes old.` });
    }
    if (isHko) {
      risks.push({ code: "hko_provisional", note: "Hong Kong reads the Observatory's live 'max since midnight' (open data). The market settles on the 'Absolute Daily Max' in HKO's Daily Extract, published later, which can differ." });
      risks.push({ code: "rounding_unstated", note: `The rules give the value to one decimal but do not say how it maps to whole-degree brackets. maxMarketValue is the truncated whole degree (${rounded}°C); rounding half up would give ${marketDegrees(max.tenthsC, "C")}°C. Brackets are only marked dead when ruled out both ways.` });
    }
  } else if (phase !== "not_started") {
    const why = !obs
      ? "Observations could not be read right now."
      : desc.rules.type === "hko"
        ? `The Hong Kong Observatory live feed read here only covers the current day; for ${desc.date} see the Daily Extract (${desc.resolutionSource}).`
        : `No qualifying observation for ${desc.date} at ${station?.id ?? "the station"} yet${phase === "day_over" ? " (aviationweather.gov keeps about 15 days)" : ""}.`;
    risks.push({ code: "no_observations", note: why });
  }
  if (obs?.fallback) risks.push({ code: "fallback_source", note: `Observations came from ${obs.source} because aviationweather.gov did not answer for this station; the market resolves on its own source.` });
  if (desc.rules.type === "wunderground") risks.push({ code: "wunderground_source", note: "This market resolves on Weather Underground's daily history (whole degrees), not on raw METAR. The METAR max here is a proxy and can differ by a degree." });
  if (desc.rules.conflictingStations?.length) risks.push({ code: "station_conflict", note: `The rules text names ${desc.rules.conflictingStations.join(", ")} but the resolution source reads ${desc.stationId}; observations here follow the resolution source.` });
  if (desc.unreadableOutcomes?.length) risks.push({ code: "unreadable_outcomes", note: `Some outcome titles could not be read as brackets (${desc.unreadableOutcomes.slice(0, 3).join(", ")}); the bracket list is incomplete.` });
  if (desc.rules.type === "unknown") risks.push({ code: "unknown_rules", note: "The settlement rules could not be read; check the market page." });
  if (desc.closed === true) risks.push({ code: "market_closed", note: "The market is closed." });
  if (phase === "day_over" && desc.closed !== true) {
    risks.push({ code: "awaiting_resolution", note: desc.rules.type === "metar" ? "The station's local day is over. The market resolves after the first routine report of the next day; corrections published before then still count." : "The local day is over; the market resolves when its source publishes the final value." });
  }
  if (phase === "in_progress" && (end - now) / 3600_000 < 1 && desc.rules.type === "metar") {
    risks.push({ code: "late_in_day", note: "Less than an hour of the local day is left; one or two more routine reports can still count." });
  }
  const known = SETTLEMENT_STATIONS[Object.keys(SETTLEMENT_STATIONS).find((k) => SETTLEMENT_STATIONS[k].polymarketSlug === desc.citySlug) ?? ""];
  const tableStation = Object.entries(RESOLUTION_STATIONS).find(([, s]) => s.slug === desc.citySlug)?.[0];
  const expected = known?.icao ?? tableStation;
  if (expected && desc.stationId && desc.rules.type === "metar" && expected !== desc.stationId) {
    risks.push({ code: "station_changed", note: `This market's rules name ${desc.stationId}; earlier markets for ${desc.city} used ${expected}.` });
  }

  // Brackets: dead when the observed floor is above them; on a finished day
  // every bracket but the one holding the max is dead (barring corrections).
  const prices = desc.brackets.map((b) => b.yesPrice);
  const sum = prices.every((p) => p !== null) ? (prices as number[]).reduce((a, b) => a + b, 0) : null;
  const final = phase === "day_over" && observed && desc.rules.type !== "hko";
  const brackets: BracketStatus[] = desc.brackets.map((b) => {
    let status: BracketStatus["status"] = "alive";
    let deadReason: string | undefined;
    let deadAt: string | undefined;
    if (floorValue !== null && b.high !== null && b.high < floorValue) {
      status = "dead";
      deadReason = `observed max so far already ${desc.rules.type === "hko" ? "at least " + floorValue : floorValue}°${unit}`;
      // The first reading that put the max above this bracket, read the same
      // way as floorValue.
      const isHko = desc.rules.type === "hko";
      const first = readings.find((r) => (isHko ? Math.floor(r.tenthsC / 10) : marketDegrees(r.tenthsC, unit)) > b.high!);
      if (first) deadAt = iso(first.at);
    } else if (observed && desc.rules.type !== "hko" && inBracket(b, observed.maxMarketValue)) status = "contains_observed_max";
    else if (final) {
      status = "dead";
      deadReason = `local day over; observed max ${observed!.maxMarketValue}°${unit}`;
      deadAt = iso(end);
    }
    return {
      label: b.label,
      low: b.low,
      high: b.high,
      yesPrice: b.yesPrice,
      bestBid: b.bestBid,
      bestAsk: b.bestAsk,
      impliedProbability: sum && b.yesPrice !== null ? Math.round((b.yesPrice / sum) * 1e4) / 1e4 : null,
      status,
      ...(deadReason ? { deadReason } : {}),
      ...(deadAt ? { deadAt } : {}),
    };
  });
  const dead = brackets.filter((b) => b.status === "dead");
  let fav: BracketStatus | null = null;
  for (const b of brackets) if (b.yesPrice !== null && (!fav || b.yesPrice > fav.yesPrice!)) fav = b;
  const favourite = fav ? { label: fav.label, yesPrice: fav.yesPrice!, impliedProbability: fav.impliedProbability, isDead: fav.status === "dead" } : null;
  if (favourite?.isDead) risks.push({ code: "favourite_ruled_out", note: `The market's favourite (${favourite.label}) is already ruled out by the observations read here. Prices may lag, or the resolver may see different data; check the source.` });
  const pricedDead = dead.filter((b) => (b.yesPrice ?? 0) >= 0.02 && b.label !== favourite?.label);
  if (pricedDead.length) risks.push({ code: "dead_bracket_priced", note: `Brackets ruled out by the observations still trade at 2¢ or more: ${pricedDead.map((b) => `${b.label} (${b.yesPrice})`).join(", ")}.` });

  const lastAge = observed?.lastObservationAgeMinutes ?? null;
  return {
    marketId: desc.marketId,
    city: desc.city,
    date: desc.date,
    title: desc.title,
    url: desc.url,
    phase,
    settlement: { type: desc.rules.type, station, resolutionSource: desc.resolutionSource, unit, rules: desc.rules },
    localDay: { start: iso(start), end: iso(end), timezone: tz, hoursLeft: now >= end ? 0 : round1((end - Math.max(now, start)) / 3600_000) },
    observed,
    brackets,
    deadBrackets: dead.map((b) => b.label),
    observedBracket: observed ? (brackets.find((b) => b.status === "contains_observed_max")?.label ?? null) : null,
    favourite,
    freshness: {
      generatedAt: iso(now),
      observationsFetchedAt: obs ? iso(obs.fetchedAt) : null,
      lastObservationAgeMinutes: lastAge,
      stale: phase === "in_progress" && (lastAge === null || lastAge > GAP_MINUTES),
    },
    risks,
    market: { active: desc.active, closed: desc.closed, volume: desc.volume, liquidity: desc.liquidity },
  };
}

// ------------------------------------------------------------------ fetching

export interface SettlementDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

const cache = new Map<string, { at: number; value: Promise<any> }>();
export function clearSettlementCache() {
  cache.clear();
}
function cached<T>(key: string, ttl: number, now: number, make: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && now - hit.at < ttl) return hit.value;
  const value = make();
  cache.set(key, { at: now, value });
  value.catch(() => cache.get(key)?.value === value && cache.delete(key));
  if (cache.size > 500) for (const [k, v] of cache) if (now - v.at > 10 * 60_000) cache.delete(k);
  return value;
}

async function get(doFetch: typeof fetch, url: string, accept = "application/json"): Promise<Response> {
  const res = await doFetch(url, { headers: { "User-Agent": USER_AGENT, Accept: accept }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res;
}

// Every active weather event on gamma, filtered to daily highest-temperature
// markets. Paged 100 at a time (gamma serves pages above 50 gzip-only, which
// fetch handles).
export async function discoverMarkets(deps: SettlementDeps = {}): Promise<MarketDescriptor[]> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? Date.now)();
  return cached("markets", MARKETS_CACHE_MS, now, async () => {
    const out: MarketDescriptor[] = [];
    const seen = new Set<string>();
    const page = async (n: number): Promise<any[]> => {
      const list: any = await (await get(doFetch, `${GAMMA_API}/events?tag_slug=weather&active=true&closed=false&limit=100&offset=${n * 100}`)).json();
      return Array.isArray(list) ? list : [];
    };
    // The first four pages in parallel (about 300 weather events today), then
    // one at a time while pages stay full, up to ten pages.
    const pages = await Promise.all([0, 1, 2, 3].map(page));
    for (let n = 4; n < 10 && pages[n - 1].length === 100; n++) pages.push(await page(n));
    for (const list of pages) {
      for (const e of list) {
        const d = describeEvent(e);
        if (d && !seen.has(d.marketId)) {
          seen.add(d.marketId);
          out.push(d);
        }
      }
    }
    if (!out.length) throw new Error("no highest-temperature markets found on the gamma API");
    // When each market was opened on Polymarket (gamma createdAt, else
    // startDate), kept beside the descriptors so their shape is unchanged.
    // Read by /markets/new (src/new-markets.ts).
    if (openedAt.size > 5000) openedAt.clear();
    for (const list of pages) {
      for (const e of list) {
        const slug = typeof e?.slug === "string" ? e.slug : "";
        if (!seen.has(slug)) continue;
        const raw = typeof e?.createdAt === "string" ? e.createdAt : typeof e?.startDate === "string" ? e.startDate : "";
        const t = Date.parse(raw);
        if (Number.isFinite(t)) openedAt.set(slug, new Date(t).toISOString());
      }
    }
    return out;
  });
}

// marketId (gamma event slug) -> ISO time the market was opened, as last read
// by discoverMarkets. Undefined when not known.
const openedAt = new Map<string, string>();
export function marketOpenedAt(marketId: string): string | undefined {
  return openedAt.get(marketId);
}

async function eventBySlug(doFetch: typeof fetch, slug: string, now: number): Promise<MarketDescriptor | undefined> {
  return cached(`event:${slug}`, MARKETS_CACHE_MS, now, async () => {
    const list: any = await (await get(doFetch, `${GAMMA_API}/events?slug=${encodeURIComponent(slug)}`)).json();
    return Array.isArray(list) && list[0] ? describeEvent(list[0]) : undefined;
  });
}

// METAR rows for many stations, in chunks small enough to stay under the
// source's 400-row cap (see metarChunks in src/market.ts); per-chunk cache.
async function metarRows(doFetch: typeof fetch, ids: string[], hours: number, now: number): Promise<{ rows: any[]; failed: string[]; fetchedAt: number }> {
  const rows: any[] = [];
  const failed: string[] = [];
  let fetchedAt = now;
  const sorted = [...new Set(ids)].sort();
  const load = async (batch: string[]) => (await get(doFetch, `${METAR_API}/metar?ids=${batch.join(",")}&format=json&hours=${hours}`)).json();
  await mapLimit(metarChunks(sorted, hours), 4, async (batch) => {
    const key = `metar:${batch.join(",")}:${hours}`;
    try {
      const hit = cache.get(key);
      const at = hit && now - hit.at < OBS_CACHE_MS ? hit.at : now;
      const body = await cached(key, OBS_CACHE_MS, now, () => fetchMetarChunk(load, batch));
      fetchedAt = Math.min(fetchedAt, at);
      rows.push(...body);
    } catch {
      failed.push(...batch);
    }
  });
  return { rows, failed, fetchedAt };
}

// IEM archive fallback for one station (routine reports only, report_type=3).
async function iemRows(doFetch: typeof fetch, icao: string, start: number, end: number, now: number): Promise<any[]> {
  const a = new Date(start - 3600_000);
  const b = new Date(Math.min(end, now) + 3600_000);
  const p = (d: Date, k: string) => `year${k}=${d.getUTCFullYear()}&month${k}=${d.getUTCMonth() + 1}&day${k}=${d.getUTCDate()}&hour${k}=${d.getUTCHours()}`;
  const url = `${IEM_ASOS_API}?station=${icao}&data=metar&${p(a, "1")}&${p(b, "2")}&tz=Etc/UTC&format=onlycomma&latlon=no&missing=M&trace=T&direct=no&report_type=3`;
  return cached(`iem:${icao}:${a.toISOString().slice(0, 13)}`, OBS_CACHE_MS, now, async () => {
    const text = await (await get(doFetch, url, "text/csv")).text();
    const out: any[] = [];
    for (const line of text.split("\n").slice(1)) {
      const [, valid, raw] = line.split(",");
      if (!valid || !raw) continue;
      const at = Date.parse(valid.replace(" ", "T") + ":00Z");
      if (Number.isFinite(at)) out.push({ icaoId: icao, obsTime: at / 1000, rawOb: raw, metarType: "METAR" });
    }
    return out;
  });
}

// HKO "max since midnight" at the Observatory headquarters. CSV rows:
// "YYYYMMDDHHmm,HK Observatory,<max>,<min>" with the time in HKT.
export function parseHkoCsv(text: string): { at: number; date: string; maxTenthsC: number } | undefined {
  for (const line of text.split(/\r?\n/)) {
    const [stamp, station, max] = line.split(",");
    if (!/^hk observatory$/i.test(String(station ?? "").trim())) continue;
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(stamp ?? "").trim());
    const v = Number(max);
    if (!m || !Number.isFinite(v)) continue;
    const at = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+08:00`);
    return { at, date: `${m[1]}-${m[2]}-${m[3]}`, maxTenthsC: Math.round(v * 10) };
  }
  return undefined;
}

async function hkoObservations(doFetch: typeof fetch, date: string, now: number): Promise<Observations | null> {
  const text = await cached("hko", OBS_CACHE_MS, now, async () => (await get(doFetch, HKO_MAXMIN_CSV, "text/csv")).text());
  const r = parseHkoCsv(text);
  if (!r || r.date !== date) return { source: "Hong Kong Observatory open data (max since midnight)", readings: [], fetchedAt: now };
  return { source: "Hong Kong Observatory open data (max since midnight, provisional)", readings: [{ at: r.at, tenthsC: r.maxTenthsC, fromRemark: true }], fetchedAt: now };
}

function toObservations(rows: any[], station: StationInfo, date: string, now: number, source: string, fetchedAt: number, fallback = false): Observations {
  const readings: RoutineReading[] = routineReadings(rows, station.id, date, station.timezone, now);
  return { source, readings: readings.map((r) => ({ at: r.at, tenthsC: r.tenthsC, fromRemark: r.fromRemark })), fetchedAt, ...(fallback ? { fallback: true } : {}) };
}

// Reports for a set of markets, sharing the METAR batches.
async function reportsFor(markets: MarketDescriptor[], deps: SettlementDeps): Promise<{ reports: SettlementReport[]; skipped: { marketId: string; reason: string }[] }> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? Date.now)();
  const needObs = (d: MarketDescriptor) => {
    const st = stationInfo(d);
    const tz = st?.timezone ?? "UTC";
    return localDayBounds(d.date, tz).start <= now;
  };
  const metarMarkets = markets.filter((d) => (d.rules.type === "metar" || d.rules.type === "wunderground") && d.stationId && needObs(d));
  // Enough hours to cover the oldest local day start asked for, plus margin.
  let hours = 30;
  for (const d of metarMarkets) {
    const st = stationInfo(d);
    if (st) hours = Math.max(hours, Math.ceil((now - localDayBounds(d.date, st.timezone).start) / 3600_000) + 2);
  }
  hours = Math.min(hours, 168);
  const ids = metarMarkets.map((d) => d.stationId!);
  // Hong Kong's feed is read in parallel with the METAR batches.
  const hkoDates = [...new Set(markets.filter((d) => d.rules.type === "hko" && needObs(d)).map((d) => d.date))];
  const hko = new Map(hkoDates.map((date) => [date, hkoObservations(doFetch, date, now).catch(() => null)] as const));
  const metar = ids.length ? await metarRows(doFetch, ids, hours, now) : { rows: [], failed: [], fetchedAt: now };
  const reports: SettlementReport[] = [];
  const skipped: { marketId: string; reason: string }[] = [];
  let iemCalls = 0;
  for (const d of markets) {
    const station = stationInfo(d, metar.rows) ?? null;
    if (!station) {
      if (d.rules.type === "unknown" || !d.stationId) {
        reports.push(settlementReport(d, null, null, now));
        continue;
      }
    }
    let obs: Observations | null = null;
    try {
      if (d.rules.type === "hko") obs = (await hko.get(d.date)) ?? null;
      else if (station && metarMarkets.includes(d)) {
        const has = metar.rows.some((r) => String(r?.icaoId ?? "").toUpperCase() === station.id);
        if (!has && iemCalls < 3) {
          // Fallback for a station the first source did not answer for. IEM
          // rate-limits, so at most three stations per request.
          iemCalls++;
          const { start, end } = localDayBounds(d.date, station.timezone);
          try {
            obs = toObservations(await iemRows(doFetch, station.id, start, end, now), station, d.date, now, "Iowa Environmental Mesonet METAR archive (routine reports)", now, true);
          } catch {
            obs = metar.failed.includes(station.id) ? null : toObservations([], station, d.date, now, "aviationweather.gov METAR", metar.fetchedAt);
          }
        } else obs = toObservations(metar.rows, station, d.date, now, `aviationweather.gov METAR for ${station.id} (routine reports, SPECI excluded)`, metar.fetchedAt);
      }
    } catch {
      obs = null;
    }
    if (!station && d.stationId) {
      skipped.push({ marketId: d.marketId, reason: `station ${d.stationId} is not in the station table and no METAR row gave its position` });
      continue;
    }
    reports.push(settlementReport(d, station, obs, now));
  }
  return { reports, skipped };
}

// Reports for markets already described (the daily settlement archive in
// src/settlement-archive.ts uses this for finished days).
export function settlementReports(markets: MarketDescriptor[], deps: SettlementDeps = {}) {
  return reportsFor(markets, deps);
}

// ------------------------------------------------------------------ public API

const ALIASES: Record<string, string> = { "new york": "nyc", "new york city": "nyc", ny: "nyc", la: "los-angeles", sf: "san-francisco", seoul: "seoul", incheon: "seoul", hk: "hong-kong", "sao paulo": "sao-paulo", "são paulo": "sao-paulo" };

// Matches a user's city (name, slug, alias or station id) to a market city slug.
export function matchCity(query: string, markets: MarketDescriptor[]): string | undefined {
  const q = normalizeName(query);
  if (!q) return undefined;
  const aliased = ALIASES[q];
  if (aliased) return aliased;
  const up = query.trim().toUpperCase();
  for (const m of markets) {
    if (normalizeName(m.city) === q || normalizeName(m.city.replace(/\s*\(.*\)$/, "")) === q || m.citySlug.replace(/-/g, " ") === q || m.stationId === up) return m.citySlug;
  }
  for (const [icao, s] of Object.entries(RESOLUTION_STATIONS)) if (icao === up || normalizeName(s.city) === q || s.slug.replace(/-/g, " ") === q) return s.slug;
  for (const [key, s] of Object.entries(SETTLEMENT_STATIONS)) if (key.toLowerCase() === q) return s.polymarketSlug;
  if (q === "hong kong" || up === "HKO") return "hong-kong";
  return undefined;
}

const tzForSlug = (slug: string, markets: MarketDescriptor[]) => {
  const m = markets.find((x) => x.citySlug === slug);
  if (m) return stationInfo(m)?.timezone;
  if (slug === HKO_STATION.slug) return HKO_STATION.timezone;
  return Object.values(RESOLUTION_STATIONS).find((s) => s.slug === slug)?.timezone;
};

export class SettlementNotFound extends Error {}

export interface SettlementOne {
  report: SettlementReport;
  disclaimer: string;
  sources: string[];
}

export async function settlementFor(query: { city?: string; date?: string; market?: string }, deps: SettlementDeps = {}): Promise<SettlementOne> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? Date.now)();
  const markets = await discoverMarkets(deps).catch(() => [] as MarketDescriptor[]);
  let slug: string | undefined;
  if (query.market) {
    if (!/^highest-temperature-in-[a-z0-9-]+-on-[a-z]+-\d{1,2}-\d{4}$/.test(query.market)) throw new SettlementNotFound(`not a highest-temperature market id: ${query.market.slice(0, 100)}`);
    slug = query.market;
  } else {
    const citySlug = matchCity(query.city ?? "", markets);
    if (!citySlug) throw new SettlementNotFound(`no Polymarket highest-temperature market for "${String(query.city ?? "").slice(0, 60)}"`);
    const tz = tzForSlug(citySlug, markets) ?? "UTC";
    const date = query.date ?? localDate(now, tz);
    const [y, m, d] = date.split("-").map(Number);
    slug = `highest-temperature-in-${citySlug}-on-${MONTHS[m - 1]}-${d}-${y}`;
  }
  const desc = markets.find((x) => x.marketId === slug) ?? (await eventBySlug(doFetch, slug, now));
  if (!desc) throw new SettlementNotFound(`no market ${slug} on Polymarket (it may not be listed yet, or the city has no market that day)`);
  const { reports, skipped } = await reportsFor([desc], deps);
  if (!reports.length) throw new Error(skipped[0]?.reason ?? "could not build the settlement report");
  return { report: reports[0], disclaimer: SETTLEMENT_DISCLAIMER, sources: sourcesFor(reports) };
}

function sourcesFor(reports: SettlementReport[]): string[] {
  const s = new Set<string>(["Polymarket gamma API (markets, rules, prices)"]);
  for (const r of reports) if (r.observed) s.add(r.observed.source.replace(/ for [A-Z0-9]{4} /, " "));
  return [...s];
}

export interface SettlementToday {
  generatedAt: string;
  count: number;
  coverage: { cities: number; stations: number; byType: Record<string, number> };
  markets: SettlementReport[];
  skipped: { marketId: string; reason: string }[];
  sources: string[];
  disclaimer: string;
}

let todayInflight: Promise<SettlementToday> | null = null;
let todayCache: { at: number; value: SettlementToday } | null = null;
export function clearSettlementToday() {
  todayInflight = null;
  todayCache = null;
}

// Every market whose date is today in its station's local time.
export async function settlementToday(deps: SettlementDeps = {}): Promise<SettlementToday> {
  const now = (deps.now ?? Date.now)();
  if (todayCache && now - todayCache.at < REPORT_CACHE_MS) return todayCache.value;
  if (todayInflight) return todayInflight;
  todayInflight = (async () => {
    const markets = await discoverMarkets(deps);
    const today = markets.filter((m) => {
      const st = stationInfo(m);
      return st ? localDate(now, st.timezone) === m.date : m.date === localDate(now, "UTC");
    });
    const { reports, skipped } = await reportsFor(today, deps);
    reports.sort((a, b) => a.city.localeCompare(b.city));
    const byType: Record<string, number> = {};
    for (const r of reports) byType[r.settlement.type] = (byType[r.settlement.type] ?? 0) + 1;
    const value: SettlementToday = {
      generatedAt: new Date(now).toISOString(),
      count: reports.length,
      coverage: { cities: new Set(reports.map((r) => r.city)).size, stations: new Set(reports.map((r) => r.settlement.station?.id).filter(Boolean)).size, byType },
      markets: reports,
      skipped,
      sources: sourcesFor(reports),
      disclaimer: SETTLEMENT_DISCLAIMER,
    };
    todayCache = { at: now, value };
    return value;
  })().finally(() => (todayInflight = null));
  return todayInflight;
}

export interface CityListing {
  city: string;
  slug: string;
  station: string | null;
  type: SettlementType;
  unit: Unit;
  timezone: string | null;
  dates: string[];
  stale: boolean; // only markets dated more than two days ago are open
}

// Cities with an active market, from the gamma list only (no observations).
export async function settlementCities(deps: SettlementDeps = {}): Promise<{ generatedAt: string; count: number; cities: CityListing[]; disclaimer: string }> {
  const now = (deps.now ?? Date.now)();
  const markets = await discoverMarkets(deps);
  const by = new Map<string, MarketDescriptor[]>();
  for (const m of markets) by.set(m.citySlug, [...(by.get(m.citySlug) ?? []), m]);
  const cutoff = new Date(now - 2 * 86400_000).toISOString().slice(0, 10);
  const cities: CityListing[] = [...by.entries()]
    .map(([slug, ms]) => {
      const latest = ms.reduce((a, b) => (a.date > b.date ? a : b));
      const st = stationInfo(latest);
      return {
        city: latest.city,
        slug,
        station: latest.stationId,
        type: latest.rules.type,
        unit: latest.rules.unit,
        timezone: st?.timezone ?? null,
        dates: ms.map((m) => m.date).sort(),
        stale: ms.every((m) => m.date < cutoff),
      };
    })
    .sort((a, b) => a.city.localeCompare(b.city));
  return { generatedAt: new Date(now).toISOString(), count: cities.length, cities, disclaimer: SETTLEMENT_DISCLAIMER };
}
