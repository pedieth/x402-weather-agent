// Regression guard: the briefing is sold, so every weather source must allow
// commercial resale. Fails if any file under src/ mentions Open-Meteo or calls
// a weather host that is not on the allowlist.
//   api.weather.gov - US National Weather Service, public domain
//   api.met.no      - MET Norway, NLOD 2.0 / CC BY 4.0, commercial use with attribution
//   aviationweather.gov - NOAA Aviation Weather Center (METAR observations for
//                     /market-brief and /settlement), US government work, public domain
//   data.weather.gov.hk - Hong Kong Observatory open data (free /settlement for
//                     the Hong Kong market, which settles on HKO), DATA.GOV.HK
//                     terms allow commercial use with attribution
//   mesonet.agron.iastate.edu - Iowa Environmental Mesonet METAR archive, a
//                     fallback for the same public-domain METARs (free /settlement)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ALLOWED_WEATHER_HOSTS = new Set(["api.weather.gov", "api.met.no", "aviationweather.gov", "data.weather.gov.hk", "mesonet.agron.iastate.edu",
  // Shown as the Hong Kong market's resolution-source link, never fetched.
  "www.weather.gov.hk"]);
// This service's own hosts: they match the name pattern but are not data sources.
const OWN_HOSTS = new Set(["x402-weather-agent.onrender.com"]);
// Hosts that look like a weather data provider by name, plus known providers.
const WEATHER_HOST = /weather|meteo|forecast|climat|tomorrow\.io|visualcrossing|accuweather|weatherbit|noaa|nws|met\.no|metoffice|windy|stormglass|meteoblue|ecmwf/i;

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}
const SRC = join(import.meta.dirname, "..", "src");
const files = filesUnder(SRC).map((p) => ({ path: p, text: readFileSync(p, "utf8") }));

test("src/ is scanned", () => {
  assert.ok(files.some((f) => f.path.endsWith("briefing.ts")));
});

test("no file under src/ uses Open-Meteo", () => {
  const hits = files.filter((f) => /open[\s_-]?meteo/i.test(f.text)).map((f) => f.path);
  assert.deepEqual(hits, [], `Open-Meteo is non-commercial and must not be used: ${hits.join(", ")}`);
});

test("every weather host referenced under src/ is on the allowlist", () => {
  const bad: string[] = [];
  for (const f of files) {
    for (const m of f.text.matchAll(/\b(?:https?:)?\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)) {
      const host = m[1].toLowerCase();
      if (WEATHER_HOST.test(host) && !ALLOWED_WEATHER_HOSTS.has(host) && !OWN_HOSTS.has(host)) bad.push(`${f.path}: ${host}`);
    }
  }
  assert.deepEqual(bad, [], `weather hosts not cleared for commercial resale: ${bad.join(", ")}`);
});

test("the guard itself catches a disallowed host", () => {
  const sample = "fetch('https://api.open-meteo.com/v1/forecast'); fetch('https://api.openweathermap.org/x')";
  const hosts = [...sample.matchAll(/\b(?:https?:)?\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)].map((m) => m[1]);
  assert.deepEqual(hosts.filter((h) => WEATHER_HOST.test(h) && !ALLOWED_WEATHER_HOSTS.has(h)), ["api.open-meteo.com", "api.openweathermap.org"]);
});
