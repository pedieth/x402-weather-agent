// Builds the weather briefing the agent sells. Data: Open-Meteo (free, no key).
// Cities: the 12 Polymarket weather cities plus four high-demand cities.
export const CITIES: Record<string, { lat: number; lon: number; unit: "F" | "C" }> = {
  NYC: { lat: 40.78, lon: -73.97, unit: "F" },
  Chicago: { lat: 41.98, lon: -87.9, unit: "F" },
  Miami: { lat: 25.79, lon: -80.29, unit: "F" },
  Houston: { lat: 29.65, lon: -95.28, unit: "F" },
  LA: { lat: 33.94, lon: -118.41, unit: "F" },
  Boston: { lat: 42.36, lon: -71.01, unit: "F" },
  SF: { lat: 37.62, lon: -122.38, unit: "F" },
  Denver: { lat: 39.86, lon: -104.67, unit: "F" },
  Seattle: { lat: 47.45, lon: -122.31, unit: "F" },
  Atlanta: { lat: 33.64, lon: -84.43, unit: "F" },
  London: { lat: 51.47, lon: -0.45, unit: "C" },
  Toronto: { lat: 43.68, lon: -79.63, unit: "C" },
  Paris: { lat: 48.85, lon: 2.35, unit: "C" },
  Tokyo: { lat: 35.68, lon: 139.69, unit: "C" },
  Dubai: { lat: 25.2, lon: 55.27, unit: "C" },
  Istanbul: { lat: 41.01, lon: 28.98, unit: "C" },
};

// Case-insensitive lookup: "nyc", "Nyc" and "NYC" all resolve to "NYC".
export function resolveCity(name: string | undefined | null): string | undefined {
  if (!name) return undefined;
  const key = name.trim().toLowerCase();
  return Object.keys(CITIES).find((c) => c.toLowerCase() === key);
}

// Short in-memory cache so repeat buyers get a fast answer and the free
// upstream APIs are not hammered. Forecasts change slowly; 10 minutes is safe.
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; value: Briefing }>();
const inflight = new Map<string, Promise<Briefing>>();
export function clearBriefingCache() {
  cache.clear();
  inflight.clear();
}

export type Briefing = Awaited<ReturnType<typeof fetchBriefing>>;

export async function buildBriefing(name: string) {
  const city = resolveCity(name);
  if (!city) throw new Error(`unknown city: ${name}`);
  const hit = cache.get(city);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const pending = inflight.get(city);
  if (pending) return pending;
  const request = fetchBriefing(city)
    .then((value) => {
      cache.set(city, { at: Date.now(), value });
      return value;
    })
    .finally(() => inflight.delete(city));
  inflight.set(city, request);
  return request;
}

async function fetchBriefing(city: string) {
  const meta = CITIES[city];
  const unitParam = meta.unit === "C" ? "celsius" : "fahrenheit";
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${meta.lat}&longitude=${meta.lon}` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
    `&current=temperature_2m&temperature_unit=${unitParam}&timezone=auto&forecast_days=2`;
  // Open-Meteo rate-limits shared IPs (429); retry a few times before failing.
  let res: Response | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await fetch(url);
    if (res.ok) break;
    if (res.status !== 429 || attempt === 2) {
      if (meta.unit === "F") return buildBriefingNWS(city, meta);
      throw new Error(`open-meteo ${res.status}`);
    }
    await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
  }
  const data: any = await res!.json();
  return {
    city,
    unit: meta.unit,
    generatedAt: new Date().toISOString(),
    currentTemp: data.current?.temperature_2m,
    todayMax: data.daily?.temperature_2m_max?.[0],
    todayMin: data.daily?.temperature_2m_min?.[0],
    tomorrowMax: data.daily?.temperature_2m_max?.[1],
    tomorrowMin: data.daily?.temperature_2m_min?.[1],
    precipChanceToday: data.daily?.precipitation_probability_max?.[0] as number | undefined,
    precipChanceTomorrow: data.daily?.precipitation_probability_max?.[1] as number | undefined,
    source: "Open-Meteo",
    note: "Paid briefing from the x402 weather agent. Data: Open-Meteo.",
  };
}

// Fallback for US cities when Open-Meteo is rate-limited: NWS (free, no key).
async function buildBriefingNWS(city: string, meta: { lat: number; lon: number; unit: "F" | "C" }) {
  const headers = { "User-Agent": "x402-weather-agent/0.1 (hackathon demo)" };
  const point = await fetch(`https://api.weather.gov/points/${meta.lat},${meta.lon}`, { headers });
  if (!point.ok) throw new Error(`nws points ${point.status}`);
  const pointData: any = await point.json();
  const forecast = await fetch(pointData.properties.forecast, { headers });
  if (!forecast.ok) throw new Error(`nws forecast ${forecast.status}`);
  const forecastData: any = await forecast.json();
  const periods = forecastData.properties.periods as any[];
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const temps = (day: string) =>
    periods.filter((p) => p.startTime.startsWith(day)).map((p) => p.temperature);
  const tToday = temps(today);
  const tTomorrow = temps(tomorrow);
  return {
    city,
    unit: meta.unit,
    generatedAt: new Date().toISOString(),
    currentTemp: periods[0]?.temperature,
    todayMax: tToday.length ? Math.max(...tToday) : undefined,
    todayMin: tToday.length ? Math.min(...tToday) : undefined,
    tomorrowMax: tTomorrow.length ? Math.max(...tTomorrow) : undefined,
    tomorrowMin: tTomorrow.length ? Math.min(...tTomorrow) : undefined,
    precipChanceToday: undefined as number | undefined,
    precipChanceTomorrow: undefined as number | undefined,
    source: "US National Weather Service",
    note: "Paid briefing from the x402 weather agent. Data: US National Weather Service (fallback).",
  };
}
