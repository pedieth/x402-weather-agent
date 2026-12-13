// Polymarket settlement stations for the daily "Highest temperature in <city>"
// markets.
//
// Each market resolves on the routine METAR observations of one airport
// station, not on a city-centre forecast point: NYC settles on LaGuardia
// (KLGA), London on London City (EGLC), Paris on Le Bourget (LFPB), and so on.
// The station is read from each day's market rules (gamma API
// `resolutionSource` / description) when they are reachable; this map is the
// fallback and was checked against the gamma API events for 2026-12-13 and the
// station coordinates published by aviationweather.gov (stationinfo API).
//
// Boston and Dubai have no Polymarket daily-temperature market, so they are
// not in this map and /market-brief rejects them before payment.

export interface SettlementStation {
  // ICAO station id the market resolves on.
  icao: string;
  // Station name as published by aviationweather.gov.
  name: string;
  lat: number;
  lon: number;
  // City slug Polymarket uses in the event slug
  // ("highest-temperature-in-<slug>-on-<month>-<day>-<year>").
  polymarketSlug: string;
}

export const SETTLEMENT_STATIONS: Record<string, SettlementStation> = {
  NYC: { icao: "KLGA", name: "New York/La Guardia Arpt", lat: 40.77945, lon: -73.88027, polymarketSlug: "nyc" },
  Chicago: { icao: "KORD", name: "Chicago/O'Hare Intl", lat: 41.96017, lon: -87.93161, polymarketSlug: "chicago" },
  Miami: { icao: "KMIA", name: "Miami Intl", lat: 25.78806, lon: -80.31692, polymarketSlug: "miami" },
  Houston: { icao: "KHOU", name: "Houston/Hobby Arpt", lat: 29.64582, lon: -95.28214, polymarketSlug: "houston" },
  LA: { icao: "KLAX", name: "Los Angeles Intl", lat: 33.93817, lon: -118.3866, polymarketSlug: "los-angeles" },
  SF: { icao: "KSFO", name: "San Francisco Intl", lat: 37.61961, lon: -122.36561, polymarketSlug: "san-francisco" },
  Denver: { icao: "KDEN", name: "Denver Intl", lat: 39.84657, lon: -104.65623, polymarketSlug: "denver" },
  Seattle: { icao: "KSEA", name: "Seattle-Tacoma Intl", lat: 47.44467, lon: -122.31442, polymarketSlug: "seattle" },
  Atlanta: { icao: "KATL", name: "Atlanta/Hartsfield-Jackson Intl", lat: 33.62972, lon: -84.44223, polymarketSlug: "atlanta" },
  London: { icao: "EGLC", name: "London City Arpt", lat: 51.505, lon: 0.055, polymarketSlug: "london" },
  Toronto: { icao: "CYYZ", name: "Toronto/Pearson Intl", lat: 43.679, lon: -79.629, polymarketSlug: "toronto" },
  Paris: { icao: "LFPB", name: "Paris/Le Bourget Arpt", lat: 48.967, lon: 2.428, polymarketSlug: "paris" },
  Tokyo: { icao: "RJTT", name: "Tokyo/Haneda Intl", lat: 35.553, lon: 139.781, polymarketSlug: "tokyo" },
  Istanbul: { icao: "LTFM", name: "Istanbul Arpt", lat: 41.262, lon: 28.74, polymarketSlug: "istanbul" },
};

export const MARKET_CITIES = Object.keys(SETTLEMENT_STATIONS);

// Case-insensitive lookup restricted to cities with a Polymarket market.
export function resolveMarketCity(name: string | undefined | null): string | undefined {
  if (!name) return undefined;
  const key = name.trim().toLowerCase();
  return MARKET_CITIES.find((c) => c.toLowerCase() === key);
}

// The station a market's rules name. Prefers the `ids=` parameter of the
// aviationweather.gov resolution source URL, then an "(ICAO)" in the
// description. Returns undefined when neither names a station.
export function stationFromRules(event: { resolutionSource?: unknown; description?: unknown } | null | undefined): string | undefined {
  if (!event) return undefined;
  const src = typeof event.resolutionSource === "string" ? event.resolutionSource : "";
  const fromSrc = /[?&]ids=([A-Z0-9]{4})\b/.exec(src);
  if (fromSrc) return fromSrc[1];
  const desc = typeof event.description === "string" ? event.description : "";
  const fromDesc = /\(([A-Z][A-Z0-9]{3})\)/.exec(desc);
  return fromDesc ? fromDesc[1] : undefined;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

// Gamma event slug for a city's market on a local date ("YYYY-MM-DD").
export function polymarketEventSlug(city: string, localDate: string): string {
  const st = SETTLEMENT_STATIONS[city];
  if (!st) throw new Error(`no Polymarket market for ${city}`);
  const [y, m, d] = localDate.split("-").map(Number);
  return `highest-temperature-in-${st.polymarketSlug}-on-${MONTHS[m - 1]}-${d}-${y}`;
}
