// Agent flow: the briefing the agent builds from free weather data, with the
// Open-Meteo -> NWS fallback. All HTTP is mocked; runs offline.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { buildBriefing, CITIES, clearBriefingCache } = await import("../src/briefing.js");

type Route = (url: string) => Response | undefined;
let routes: Route[] = [];
let seen: string[] = [];
globalThis.fetch = (async (input: any) => {
  const url = String(input instanceof Request ? input.url : input);
  seen.push(url);
  for (const r of routes) {
    const res = r(url);
    if (res) return res;
  }
  throw new Error(`unexpected network call in test: ${url}`);
}) as typeof fetch;
beforeEach(() => {
  routes = [];
  seen = [];
  clearBriefingCache();
});

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const openMeteo = { current: { temperature_2m: 71.2 }, daily: { temperature_2m_max: [78.1, 80.3], temperature_2m_min: [65.4, 66] } };

test("covers the 12 Polymarket weather cities", () => {
  assert.equal(Object.keys(CITIES).length, 12);
  assert.ok(CITIES.NYC && CITIES.London);
});

test("builds a briefing from Open-Meteo", async () => {
  routes.push((u) => (u.includes("api.open-meteo.com") ? json(openMeteo) : undefined));
  const b = await buildBriefing("NYC");
  assert.equal(b.city, "NYC");
  assert.equal(b.currentTemp, 71.2);
  assert.equal(b.todayMax, 78.1);
  assert.equal(b.todayMin, 65.4);
  assert.equal(b.tomorrowMax, 80.3);
  assert.match(b.note, /Open-Meteo/);
  assert.ok(seen[0].includes("latitude=40.78") && seen[0].includes("longitude=-73.97"));
});

test("falls back to the US National Weather Service when Open-Meteo errors", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  routes.push((u) => (u.includes("api.open-meteo.com") ? json({}, 500) : undefined));
  routes.push((u) => (u.includes("api.weather.gov/points") ? json({ properties: { forecast: "https://api.weather.gov/gridpoints/X/1,1/forecast" } }) : undefined));
  routes.push((u) =>
    u.includes("/forecast")
      ? json({
          properties: {
            periods: [
              { startTime: `${today}T06:00:00-05:00`, temperature: 60 },
              { startTime: `${today}T18:00:00-05:00`, temperature: 75 },
              { startTime: `${tomorrow}T06:00:00-05:00`, temperature: 79 },
            ],
          },
        })
      : undefined,
  );
  const b = await buildBriefing("Chicago");
  assert.equal(b.currentTemp, 60);
  assert.equal(b.todayMax, 75);
  assert.equal(b.todayMin, 60);
  assert.equal(b.tomorrowMax, 79);
  assert.match(b.note, /National Weather Service/);
});

test("non-US city surfaces the Open-Meteo error instead of using NWS", async () => {
  routes.push((u) => (u.includes("api.open-meteo.com") ? json({}, 500) : undefined));
  await assert.rejects(() => buildBriefing("London"), /open-meteo 500/);
  assert.ok(!seen.some((u) => u.includes("weather.gov")));
});

test("unknown city is rejected without any network call", async () => {
  await assert.rejects(() => buildBriefing("Atlantis"), /unknown city/);
  assert.equal(seen.length, 0);
});

test("Celsius cities request Celsius from Open-Meteo", async () => {
  routes.push((u) => (u.includes("api.open-meteo.com") ? json(openMeteo) : undefined));
  const b = await buildBriefing("London");
  assert.equal(b.unit, "C");
  assert.ok(seen[0].includes("temperature_unit=celsius"));
});

test("serves repeat requests from a short cache", async () => {
  routes.push((u) => (u.includes("api.open-meteo.com") ? json(openMeteo) : undefined));
  await buildBriefing("NYC");
  await buildBriefing("nyc");
  assert.equal(seen.length, 1);
});
