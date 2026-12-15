// Builds the weather briefing the agent sells.
//
// Data sources:
//   - Original US cities: US National Weather Service (api.weather.gov),
//     public domain. Falls back to MET Norway if NWS is unavailable.
//   - London, Toronto, Paris, Tokyo, Dubai and Istanbul: MET Norway
//     Locationforecast 2.0 (api.met.no), licensed NLOD 2.0 / CC BY 4.0,
//     commercial use allowed with attribution.
// Cities are the 12 Polymarket weather cities plus four high-demand cities.

import { geocode } from "./geo.js";

export type Unit = "F" | "C";
export interface CityMeta {
  lat: number;
  lon: number;
  unit: Unit;
  // IANA time zone, used to group forecast hours into the city's local days.
  tz: string;
}

export const CITIES: Record<string, CityMeta> = {
  NYC: { lat: 40.78, lon: -73.97, unit: "F", tz: "America/New_York" },
  Chicago: { lat: 41.98, lon: -87.9, unit: "F", tz: "America/Chicago" },
  Miami: { lat: 25.79, lon: -80.29, unit: "F", tz: "America/New_York" },
  Houston: { lat: 29.65, lon: -95.28, unit: "F", tz: "America/Chicago" },
  LA: { lat: 33.94, lon: -118.41, unit: "F", tz: "America/Los_Angeles" },
  Boston: { lat: 42.36, lon: -71.01, unit: "F", tz: "America/New_York" },
  SF: { lat: 37.62, lon: -122.38, unit: "F", tz: "America/Los_Angeles" },
  Denver: { lat: 39.86, lon: -104.67, unit: "F", tz: "America/Denver" },
  Seattle: { lat: 47.45, lon: -122.31, unit: "F", tz: "America/Los_Angeles" },
  Atlanta: { lat: 33.64, lon: -84.43, unit: "F", tz: "America/New_York" },
  London: { lat: 51.47, lon: -0.45, unit: "C", tz: "Europe/London" },
  Toronto: { lat: 43.68, lon: -79.63, unit: "C", tz: "America/Toronto" },
  Paris: { lat: 48.85, lon: 2.35, unit: "C", tz: "Europe/Paris" },
  Tokyo: { lat: 35.68, lon: 139.69, unit: "C", tz: "Asia/Tokyo" },
  Dubai: { lat: 25.2, lon: 55.27, unit: "C", tz: "Asia/Dubai" },
  Istanbul: { lat: 41.01, lon: 28.98, unit: "C", tz: "Europe/Istanbul" },
};

// Both upstreams ask for an identifying User-Agent with a contact.
export const USER_AGENT = "x402-weather-agent/1.0 https://github.com/pedieth/x402-weather-agent";
const HEADERS = { "User-Agent": USER_AGENT, Accept: "application/geo+json, application/json" };

// Every upstream call gets a deadline, so a hung NWS or MET Norway request
// cannot hold a paid request (or the daily job) open indefinitely; on a US
// city a slow NWS falls through to MET Norway instead.
export const UPSTREAM_TIMEOUT_MS = Number(process.env.WEATHER_UPSTREAM_TIMEOUT_MS ?? 8000);
const get = (url: string) => fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });

// NWS sometimes keeps serving a forecast that has not been updated for many
// hours; one older than this is treated as unavailable (MET Norway fallback).
export const NWS_MAX_FORECAST_AGE_MS = 12 * 3600_000;

const NWS_SOURCE = "US National Weather Service";
const MET_SOURCE = "MET Norway (CC BY 4.0)";
export const MET_ATTRIBUTION = "Data from MET Norway, licensed under CC BY 4.0";

export interface Briefing {
  city: string;
  unit: Unit;
  generatedAt: string;
  currentTemp: number | undefined;
  todayMax: number | undefined;
  todayMin: number | undefined;
  tomorrowMax: number | undefined;
  tomorrowMin: number | undefined;
  // Chance of precipitation in percent. NWS only; MET Norway compact has none.
  precipChanceToday: number | undefined;
  precipChanceTomorrow: number | undefined;
  // Forecast precipitation in mm for the rest of today and for tomorrow. MET Norway only.
  precipMmToday?: number;
  precipMmTomorrow?: number;
  source: string;
  note: string;
  attribution?: string;
  // Present only when the forecast was made for a point other than the
  // city's default (e.g. a market's settlement station).
  point?: { lat: number; lon: number; station?: string };
  // Present for a place outside the fixed city list, found in the bundled
  // GeoNames table (src/geo.ts) or given as coordinates.
  location?: WeatherLocation;
}

export interface WeatherLocation {
  query: string;
  name: string;
  admin1?: string;
  country?: string;
  countryName?: string;
  lat: number;
  lon: number;
  timezone: string;
  matchedBy: "fixed city list" | "name" | "name+qualifier" | "coordinates";
  timezoneSource?: string;
  alternatives?: { name: string; admin1: string; country: string; population: number }[];
}

// Countries whose public weather is usually read in Fahrenheit.
export const FAHRENHEIT_COUNTRIES = new Set(["US", "PR", "GU", "VI", "AS", "MP", "UM", "LR", "BS", "BZ", "KY", "PW", "FM", "MH"]);

// Any place worldwide: a fixed-list city, else the most populous GeoNames
// place with that name (optionally "Name, Country" or "Name, State").
export function resolvePlace(name: string | undefined | null): { city: string; meta: CityMeta; location?: WeatherLocation } | undefined {
  const fixed = resolveCity(name);
  if (fixed) return { city: fixed, meta: CITIES[fixed] };
  const hit = geocode(name);
  if (!hit) return undefined;
  const p = hit.place;
  return {
    city: p.name,
    meta: { lat: p.lat, lon: p.lon, unit: FAHRENHEIT_COUNTRIES.has(p.country) ? "F" : "C", tz: p.timezone },
    location: {
      query: String(name).trim(),
      name: p.name,
      ...(p.admin1 ? { admin1: p.admin1 } : {}),
      country: p.country,
      countryName: p.countryName,
      lat: p.lat,
      lon: p.lon,
      timezone: p.timezone,
      matchedBy: hit.matchedBy,
      ...(hit.alternatives.length ? { alternatives: hit.alternatives } : {}),
    },
  };
}

// Case-insensitive lookup: "nyc", "Nyc" and "NYC" all resolve to "NYC".
export function resolveCity(name: string | undefined | null): string | undefined {
  if (!name) return undefined;
  const key = name.trim().toLowerCase();
  return Object.keys(CITIES).find((c) => c.toLowerCase() === key);
}

// Short in-memory cache so repeat buyers get a fast answer and the public
// upstream APIs are not hammered. Forecasts change slowly; 10 minutes is safe.
// Concurrent requests for the same city share one upstream fetch.
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; value: Briefing }>();
const inflight = new Map<string, Promise<Briefing>>();
// NWS /points maps a lat/lon to its forecast URLs. That mapping does not change
// from one request to the next, so it is kept for the life of the process and
// a US briefing needs one upstream round trip less after the first.
const nwsPoints = new Map<string, { forecast: string; forecastHourly?: string }>();
export function clearBriefingCache() {
  cache.clear();
  inflight.clear();
  nwsPoints.clear();
}

// A forecast point other than the city's default, e.g. the airport station a
// Polymarket market settles on. Same sources and cache rules, cached apart.
export interface ForecastPoint {
  lat: number;
  lon: number;
  // Label echoed in the briefing, e.g. the ICAO station id.
  station?: string;
}

// Bounded: any-city lookups add keys, so the oldest entries are dropped.
const MAX_CACHE = 3000;
function remember(key: string, value: Briefing) {
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value as string);
}

// Forecast for any place (fixed city, GeoNames name, or coordinates): same
// sources, timeouts and caching as the fixed cities. US places try NWS first.
// Cached per ~1 km grid cell and unit, reused only on the same local date.
export async function placeBriefing(label: string, meta: CityMeta, location?: WeatherLocation): Promise<Briefing> {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const cell = { ...meta, lat: r2(meta.lat), lon: r2(meta.lon) };
  const key = `geo:${cell.lat},${cell.lon}:${cell.unit}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS && localDate(hit.at, meta.tz) === localDate(Date.now(), meta.tz)) return { ...hit.value, city: label, ...(location ? { location } : {}) };
  let pending = inflight.get(key);
  if (!pending) {
    pending = fetchBriefing(label, cell, key)
      .then((value) => {
        remember(key, value);
        return value;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  const value = await pending;
  return { ...value, city: label, ...(location ? { location } : {}) };
}

export async function buildBriefing(name: string, point?: ForecastPoint): Promise<Briefing> {
  const city = resolveCity(name);
  if (!city) {
    // Not one of the fixed cities: any place in the bundled GeoNames table.
    const place = point ? undefined : resolvePlace(name);
    if (!place) throw new Error(`unknown city: ${name}`);
    return placeBriefing(place.city, place.meta, place.location);
  }
  const key = point ? `${city}@${point.lat},${point.lon}` : city;
  const hit = cache.get(key);
  // A cached briefing is only reused on the same local date in that city:
  // "today" and "tomorrow" move at local midnight, so a copy fetched at 23:55
  // must not be served as today's briefing at 00:05.
  const tz = CITIES[city].tz;
  if (hit && Date.now() - hit.at < CACHE_MS && localDate(hit.at, tz) === localDate(Date.now(), tz)) return hit.value;
  const pending = inflight.get(key);
  if (pending) return pending;
  const meta = point ? { ...CITIES[city], lat: point.lat, lon: point.lon } : CITIES[city];
  const request = fetchBriefing(city, meta, key)
    .then((value) => {
      const out = point ? { ...value, point: { lat: point.lat, lon: point.lon, ...(point.station ? { station: point.station } : {}) } } : value;
      remember(key, out);
      return out;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, request);
  return request;
}

export async function fetchBriefing(city: string, meta: CityMeta, key: string): Promise<Briefing> {
  if (meta.unit === "F") {
    try {
      return await briefingFromNWS(city, meta, key);
    } catch (e: any) {
      nwsPoints.delete(key); // look the grid up again next time, in case it moved
      console.warn(`NWS failed for ${city} (${e?.message ?? e}); falling back to MET Norway`);
      return briefingFromMET(city, meta, "the US National Weather Service");
    }
  }
  return briefingFromMET(city, meta);
}

// "YYYY-MM-DD" for an instant in the city's own time zone.
// One formatter per time zone (constructing Intl.DateTimeFormat is slow).
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
export function localDate(at: Date | number, tz: string): string {
  let fmt = dateFormatters.get(tz);
  if (!fmt) dateFormatters.set(tz, (fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })));
  const parts = fmt.formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

// Today's and tomorrow's local dates in the city's time zone.
function localDays(tz: string): [string, string] {
  const today = localDate(Date.now(), tz);
  // Noon UTC of today's local date, plus a day, is always on tomorrow's local date.
  const tomorrow = new Date(Date.parse(`${today}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  return [today, tomorrow];
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const cToF = (c: number) => round1((c * 9) / 5 + 32);
const max = (xs: number[]) => (xs.length ? Math.max(...xs) : undefined);
const min = (xs: number[]) => (xs.length ? Math.min(...xs) : undefined);

// ---------------------------------------------------------------------------
// US National Weather Service (public domain). points -> forecast (+ hourly).
async function briefingFromNWS(city: string, meta: CityMeta, key: string = city): Promise<Briefing> {
  let props = nwsPoints.get(key);
  if (!props) {
    const point = await get(`https://api.weather.gov/points/${meta.lat},${meta.lon}`);
    if (!point.ok) throw new Error(`nws points ${point.status}`);
    const p: any = ((await point.json()) as any)?.properties ?? {};
    if (!p.forecast) throw new Error("nws points: no forecast url");
    props = { forecast: p.forecast, forecastHourly: p.forecastHourly };
    nwsPoints.set(key, props);
  }

  // The hourly forecast only improves currentTemp; it is optional.
  const hourlyP: Promise<any> = props.forecastHourly
    ? get(props.forecastHourly)
        .then((r) => (r.ok ? r.json() : undefined))
        .catch(() => undefined)
    : Promise.resolve(undefined);
  const forecast = await get(props.forecast);
  if (!forecast.ok) throw new Error(`nws forecast ${forecast.status}`);
  const fprops: any = ((await forecast.json()) as any)?.properties ?? {};
  const periods = (fprops.periods ?? []) as any[];
  if (!periods.length) throw new Error("nws forecast: no periods");
  const updated = Date.parse(String(fprops.updateTime ?? ""));
  if (Number.isFinite(updated) && Date.now() - updated > NWS_MAX_FORECAST_AGE_MS) {
    throw new Error(`nws forecast is stale (updated ${fprops.updateTime})`);
  }
  const hourly = await hourlyP;

  const toF = (p: any) => (p.temperatureUnit === "C" ? cToF(p.temperature) : p.temperature) as number;
  // startTime carries the local offset (e.g. 2026-12-05T18:00:00-05:00), so its
  // date part is already the city's local date.
  const [today, tomorrow] = localDays(meta.tz);
  const onDay = (day: string) => periods.filter((p) => typeof p.startTime === "string" && p.startTime.slice(0, 10) === day);
  const temps = (day: string) => onDay(day).map(toF).filter((t) => typeof t === "number");
  // NWS day periods carry the high and night periods the low. After about 6 pm
  // only "Tonight" is left for today, so taking the max over all of today's
  // periods would report tonight's low as today's high. When the periods say
  // which is which, highs come from day periods and lows from night periods;
  // with no day period left today, the high falls back to the remaining hourly
  // temperatures for today (same "rest of today" meaning as MET Norway).
  const labelled = periods.some((p) => typeof p.isDaytime === "boolean");
  const hourlyTemps = (day: string) =>
    ((hourly?.properties?.periods as any[] | undefined) ?? [])
      .filter((p) => typeof p.startTime === "string" && p.startTime.slice(0, 10) === day && typeof p.temperature === "number")
      .map(toF);
  const highLow = (day: string): [number | undefined, number | undefined] => {
    if (!labelled) return [max(temps(day)), min(temps(day))];
    const dayT = onDay(day).filter((p) => p.isDaytime === true).map(toF).filter((t) => typeof t === "number");
    const all = temps(day);
    const hi = dayT.length ? max(dayT) : max(hourlyTemps(day));
    const nightT = onDay(day).filter((p) => p.isDaytime === false).map(toF).filter((t) => typeof t === "number");
    const lo = nightT.length ? min(nightT) : min(all);
    return [hi, lo];
  };
  const precip = (day: string) =>
    max(onDay(day).map((p) => p.probabilityOfPrecipitation?.value).filter((v): v is number => typeof v === "number"));

  const firstHour = (hourly?.properties?.periods as any[] | undefined)?.[0];
  const currentTemp = firstHour && typeof firstHour.temperature === "number" ? toF(firstHour) : toF(periods[0]);
  const [todayMax, todayMin] = highLow(today);
  const [tomorrowMax, tomorrowMin] = highLow(tomorrow);
  return {
    city,
    unit: meta.unit,
    generatedAt: new Date().toISOString(),
    currentTemp,
    todayMax,
    todayMin,
    tomorrowMax,
    tomorrowMin,
    precipChanceToday: precip(today),
    precipChanceTomorrow: precip(tomorrow),
    source: NWS_SOURCE,
    note: "Paid briefing from the x402 weather agent. Data: US National Weather Service (public domain).",
  };
}

// ---------------------------------------------------------------------------
// MET Norway Locationforecast 2.0 compact (NLOD 2.0 / CC BY 4.0). Primary
// source for the non-US cities (London, Toronto, Paris, Tokyo, Dubai,
// Istanbul); fallback for US cities when NWS fails. Temperatures arrive in
// Celsius and are converted for Fahrenheit cities.
export function metUrl(lat: number, lon: number) {
  const r4 = (n: number) => Number(n.toFixed(4)); // MET asks for at most 4 decimals
  return `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${r4(lat)}&lon=${r4(lon)}`;
}

async function briefingFromMET(city: string, meta: CityMeta, fallbackFrom?: string): Promise<Briefing> {
  const res = await get(metUrl(meta.lat, meta.lon));
  if (!res.ok) throw new Error(`met.no ${res.status}`);
  const series = (((await res.json()) as any)?.properties?.timeseries ?? []) as any[];
  if (!series.length) throw new Error("met.no: no timeseries");

  const conv = (c: number) => (meta.unit === "F" ? cToF(c) : round1(c));
  const [today, tomorrow] = localDays(meta.tz);
  const tempsByDay = new Map<string, number[]>();
  const mmByDay = new Map<string, number>();
  let coveredUntil = 0; // avoid double-counting once the series switches to 6-hour steps
  let current: { dist: number; temp: number } | undefined;
  const now = Date.now();

  for (const step of series) {
    const t = Date.parse(step.time);
    if (Number.isNaN(t)) continue;
    const day = localDate(t, meta.tz);
    const temp = step.data?.instant?.details?.air_temperature;
    if (typeof temp === "number") {
      if (!tempsByDay.has(day)) tempsByDay.set(day, []);
      tempsByDay.get(day)!.push(temp);
      const dist = Math.abs(t - now);
      if (!current || dist < current.dist) current = { dist, temp };
    }
    if (t < coveredUntil) continue;
    const h1 = step.data?.next_1_hours?.details?.precipitation_amount;
    const h6 = step.data?.next_6_hours?.details?.precipitation_amount;
    if (typeof h1 === "number") {
      mmByDay.set(day, (mmByDay.get(day) ?? 0) + h1);
      coveredUntil = t + 3600000;
    } else if (typeof h6 === "number") {
      mmByDay.set(day, (mmByDay.get(day) ?? 0) + h6);
      coveredUntil = t + 6 * 3600000;
    }
  }

  const tToday = tempsByDay.get(today) ?? [];
  const tTomorrow = tempsByDay.get(tomorrow) ?? [];
  const mm = (day: string) => (mmByDay.has(day) ? round1(mmByDay.get(day)!) : undefined);
  const mx = max(tToday), mn = min(tToday), mx2 = max(tTomorrow), mn2 = min(tTomorrow);
  return {
    city,
    unit: meta.unit,
    generatedAt: new Date().toISOString(),
    currentTemp: current ? conv(current.temp) : undefined,
    todayMax: mx === undefined ? undefined : conv(mx),
    todayMin: mn === undefined ? undefined : conv(mn),
    tomorrowMax: mx2 === undefined ? undefined : conv(mx2),
    tomorrowMin: mn2 === undefined ? undefined : conv(mn2),
    precipChanceToday: undefined,
    precipChanceTomorrow: undefined,
    precipMmToday: mm(today),
    precipMmTomorrow: mm(tomorrow),
    source: MET_SOURCE,
    note: fallbackFrom
      ? `Paid briefing from the x402 weather agent. Data: MET Norway (fallback while ${fallbackFrom} is unavailable).`
      : "Paid briefing from the x402 weather agent. Data: MET Norway.",
    attribution: MET_ATTRIBUTION,
  };
}
