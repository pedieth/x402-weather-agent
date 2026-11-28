// Builds the weather briefing the agent sells. Data: Open-Meteo (free, no key).
// Cities are the same 12 the Polymarket weather bot watches.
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
};

export async function buildBriefing(city: string) {
  const meta = CITIES[city];
  if (!meta) throw new Error(`unknown city: ${city}`);
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${meta.lat}&longitude=${meta.lon}` +
    `&daily=temperature_2m_max,temperature_2m_min&current=temperature_2m&temperature_unit=fahrenheit&timezone=auto&forecast_days=2`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`open-meteo ${res.status}`);
  const data: any = await res.json();
  return {
    city,
    unit: meta.unit,
    generatedAt: new Date().toISOString(),
    currentTemp: data.current?.temperature_2m,
    todayMax: data.daily?.temperature_2m_max?.[0],
    todayMin: data.daily?.temperature_2m_min?.[0],
    tomorrowMax: data.daily?.temperature_2m_max?.[1],
    note: "Paid briefing from the x402 weather agent. Data: Open-Meteo.",
  };
}
