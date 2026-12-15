// Free any-place weather (GET /weather, MCP get_weather): the same two-day
// briefing as the paid /briefing, for any city name or lat/lon worldwide.
//
//   - Place names: bundled GeoNames table (src/geo.ts), no network call.
//   - Forecast: MET Norway Locationforecast 2.0 (CC BY 4.0, identifying
//     User-Agent), with the US National Weather Service first for US places.
//   - Cached per ~1 km grid cell for 10 minutes (src/briefing.ts), and at most
//     WEATHER_MAX_UPSTREAM fresh upstream fetches at a time, so a burst of new
//     places cannot hammer MET Norway. The HTTP route is also rate limited per
//     client.
import { placeBriefing, resolvePlace, FAHRENHEIT_COUNTRIES, MET_ATTRIBUTION, type Briefing, type CityMeta, type Unit, type WeatherLocation } from "./briefing.js";
import { GEONAMES_ATTRIBUTION, nearestPlace, timezoneFor } from "./geo.js";

export const WEATHER_MAX_UPSTREAM = 4;
export const WEATHER_NOTE =
  "Free weather from the x402 Weather Agent. Same data as the paid /briefing route; this free route is rate limited per client. Forecasts can be wrong; check official warnings for safety decisions.";

export interface WeatherQuery {
  city?: string;
  lat?: string | number;
  lon?: string | number;
  unit?: string;
}

export type WeatherResult = Briefing & { location: WeatherLocation; free: true; attribution: string };

export class WeatherInputError extends Error {
  constructor(message: string, readonly hint: Record<string, unknown> = {}) {
    super(message);
  }
}

let active = 0;
const waiting: (() => void)[] = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= WEATHER_MAX_UPSTREAM) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

function parseUnit(u: unknown): Unit | undefined {
  const s = String(u ?? "").trim().toLowerCase();
  if (!s) return undefined;
  if (["c", "celsius", "metric"].includes(s)) return "C";
  if (["f", "fahrenheit", "imperial"].includes(s)) return "F";
  throw new WeatherInputError(`unit must be C or F, got: ${String(u).slice(0, 20)}`);
}

// Resolves the query to a place, without any network call. Throws
// WeatherInputError for input the route should answer with a 400.
export function resolveWeatherQuery(q: WeatherQuery): { label: string; meta: CityMeta; location: WeatherLocation } {
  const unit = parseUnit(q.unit);
  const hasLat = q.lat !== undefined && String(q.lat).trim() !== "";
  const hasLon = q.lon !== undefined && String(q.lon).trim() !== "";
  if (hasLat || hasLon) {
    const lat = Number(q.lat);
    const lon = Number(q.lon);
    if (!hasLat || !hasLon || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      throw new WeatherInputError("lat and lon must both be numbers (lat -90..90, lon -180..180)", { example: "/weather?lat=6.45&lon=3.39" });
    }
    const near = nearestPlace(lat, lon);
    const tz = timezoneFor(lat, lon);
    const close = near && near.distanceKm <= 30 ? near.place : undefined;
    const label = close ? close.name : `${lat.toFixed(2)},${lon.toFixed(2)}`;
    const defaultUnit: Unit = close && FAHRENHEIT_COUNTRIES.has(close.country) ? "F" : "C";
    return {
      label,
      meta: { lat, lon, unit: unit ?? defaultUnit, tz: tz.timezone },
      location: {
        query: `${lat},${lon}`,
        name: label,
        ...(close ? { admin1: close.admin1 || undefined, country: close.country, countryName: close.countryName } : {}),
        lat,
        lon,
        timezone: tz.timezone,
        matchedBy: "coordinates",
        timezoneSource: tz.source,
      },
    };
  }
  const name = String(q.city ?? "").trim();
  if (!name) throw new WeatherInputError("give ?city=<name> (e.g. Lagos, \"Paris, FR\", \"Springfield, IL\") or ?lat=&lon=", { example: "/weather?city=Lagos" });
  if (name.length > 120) throw new WeatherInputError("city is too long");
  const place = resolvePlace(name);
  if (!place) throw new WeatherInputError(`no place called "${name.slice(0, 60)}" in the city table (GeoNames places with 5,000+ people). Try "City, Country", or lat/lon.`, { example: "/weather?city=Paris,FR" });
  const location: WeatherLocation = place.location ?? { query: name, name: place.city, lat: place.meta.lat, lon: place.meta.lon, timezone: place.meta.tz, matchedBy: "fixed city list" };
  return { label: place.city, meta: { ...place.meta, unit: unit ?? place.meta.unit }, location };
}

export async function buildWeather(q: WeatherQuery, deps: { forecast?: typeof placeBriefing } = {}): Promise<WeatherResult> {
  const { label, meta, location } = resolveWeatherQuery(q);
  const forecast = deps.forecast ?? placeBriefing;
  const b = await limited(() => forecast(label, meta, location));
  const attribution = [b.attribution ?? (b.source.includes("MET Norway") ? MET_ATTRIBUTION : "US National Weather Service (public domain)"), location.matchedBy === "fixed city list" ? null : GEONAMES_ATTRIBUTION].filter(Boolean).join(". ");
  return { ...b, location, free: true, note: WEATHER_NOTE, attribution };
}
