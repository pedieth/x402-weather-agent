// Agent flow: the briefing the agent builds from weather data it may resell.
// US cities: National Weather Service first, MET Norway as fallback.
// London, Toronto, Paris, Tokyo, Dubai and Istanbul: MET Norway.
// All HTTP is mocked; runs offline.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { buildBriefing, CITIES, clearBriefingCache, localDate, USER_AGENT } = await import("../src/briefing.js");

type Route = (url: string) => Response | undefined;
let routes: Route[] = [];
let seen: { url: string; ua: string | null }[] = [];
const realWarn = console.warn;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input);
  seen.push({ url, ua: new Headers(init?.headers).get("user-agent") });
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
  console.warn = () => {};
});
process.on("exit", () => (console.warn = realWarn));

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const DAY = 86400000;

// Local dates and the UTC offset string ("-05:00") of a time zone, for building fixtures.
function offsetOf(tz: string, at: number) {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName")!.value; // "GMT-05:00" or "GMT"
  return name === "GMT" ? "+00:00" : name.slice(3);
}
function days(tz: string) {
  const today = localDate(Date.now(), tz);
  const tomorrow = new Date(Date.parse(`${today}T12:00:00Z`) + DAY).toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - DAY).toISOString().slice(0, 10);
  return { today, tomorrow, yesterday, off: offsetOf(tz, Date.now()) };
}

function nwsRoutes(periods: any[], hourlyTemp?: number) {
  routes.push((u) =>
    u.includes("api.weather.gov/points")
      ? json({ properties: { forecast: "https://api.weather.gov/gridpoints/X/1,1/forecast", forecastHourly: "https://api.weather.gov/gridpoints/X/1,1/forecast/hourly" } })
      : undefined,
  );
  routes.push((u) =>
    u.endsWith("/forecast/hourly")
      ? hourlyTemp === undefined
        ? json({}, 500)
        : json({ properties: { periods: [{ startTime: "x", temperature: hourlyTemp, temperatureUnit: "F" }] } })
      : undefined,
  );
  routes.push((u) => (u.endsWith("/forecast") ? json({ properties: { periods } }) : undefined));
}

// A MET Norway compact timeseries: hourly steps (UTC) with air_temperature in C
// and next_1_hours precipitation in mm.
function metSeries(points: { at: number; c: number; mm?: number }[]) {
  return {
    properties: {
      timeseries: points.map((p) => ({
        time: new Date(p.at).toISOString().replace(".000", ""),
        data: {
          instant: { details: { air_temperature: p.c } },
          ...(p.mm === undefined ? {} : { next_1_hours: { details: { precipitation_amount: p.mm } } }),
        },
      })),
    },
  };
}
// Noon local time on a local date, as a UTC instant.
const localNoon = (date: string, off: string) => Date.parse(`${date}T12:00:00${off}`);

test("covers 16 cities, each with a time zone", () => {
  assert.equal(Object.keys(CITIES).length, 16);
  assert.ok(CITIES.NYC && CITIES.London && CITIES.Paris && CITIES.Tokyo && CITIES.Dubai && CITIES.Istanbul);
  const celsius = new Set(["London", "Toronto", "Paris", "Tokyo", "Dubai", "Istanbul"]);
  for (const [name, c] of Object.entries(CITIES)) {
    assert.doesNotThrow(() => localDate(Date.now(), c.tz), name);
    assert.equal(c.unit, celsius.has(name) ? "C" : "F", name);
  }
});

test("US city: NWS is the primary source, with precip chance and local-date grouping", async () => {
  const { today, tomorrow, yesterday, off } = days("America/New_York");
  nwsRoutes(
    [
      { startTime: `${today}T06:00:00${off}`, temperature: 60, temperatureUnit: "F", probabilityOfPrecipitation: { value: 20 } },
      { startTime: `${today}T18:00:00${off}`, temperature: 45, temperatureUnit: "F", probabilityOfPrecipitation: { value: 40 } },
      // Late evening local time: the UTC date is already tomorrow, but it belongs to today.
      { startTime: `${today}T23:00:00${off}`, temperature: 44, temperatureUnit: "F", probabilityOfPrecipitation: { value: null } },
      { startTime: `${tomorrow}T06:00:00${off}`, temperature: 79, temperatureUnit: "F", probabilityOfPrecipitation: { value: 70 } },
      { startTime: `${tomorrow}T18:00:00${off}`, temperature: 50, temperatureUnit: "F", probabilityOfPrecipitation: { value: 10 } },
      { startTime: `${yesterday}T18:00:00${off}`, temperature: 99, temperatureUnit: "F", probabilityOfPrecipitation: { value: 99 } },
    ],
    52,
  );
  const b = await buildBriefing("NYC");
  assert.equal(b.city, "NYC");
  assert.equal(b.unit, "F");
  assert.equal(b.currentTemp, 52); // from the hourly forecast
  assert.equal(b.todayMax, 60);
  assert.equal(b.todayMin, 44);
  assert.equal(b.tomorrowMax, 79);
  assert.equal(b.tomorrowMin, 50);
  assert.equal(b.precipChanceToday, 40);
  assert.equal(b.precipChanceTomorrow, 70);
  assert.equal(b.source, "US National Weather Service");
  assert.match(b.note, /National Weather Service/);
  assert.equal(b.attribution, undefined);
  assert.ok(seen[0].url.includes("api.weather.gov/points/40.78,-73.97"));
  assert.ok(seen.every((s) => s.ua === USER_AGENT));
  assert.ok(!seen.some((s) => s.url.includes("api.met.no")));
});

test("US city: currentTemp falls back to the first period when the hourly forecast fails", async () => {
  const { today, off } = days("America/Chicago");
  nwsRoutes([{ startTime: `${today}T06:00:00${off}`, temperature: 61, temperatureUnit: "F", probabilityOfPrecipitation: { value: 0 } }]);
  const b = await buildBriefing("Chicago");
  assert.equal(b.currentTemp, 61);
  assert.equal(b.precipChanceToday, 0);
});

test("London: MET Norway in Celsius, grouped by local date, with attribution", async () => {
  const { today, tomorrow, off } = days("Europe/London");
  const t0 = localNoon(today, off);
  const t1 = localNoon(tomorrow, off);
  routes.push((u) =>
    u.includes("api.met.no")
      ? json(
          metSeries([
            { at: Date.now(), c: 7.04, mm: 0.2 },
            { at: t0 + 3600000, c: 9.5, mm: 0.3 },
            { at: t0 - 5 * 3600000, c: 3.1 },
            { at: t1, c: 12.2, mm: 1 },
            { at: t1 + 8 * 3600000, c: 4.4, mm: 0.5 },
          ]),
        )
      : undefined,
  );
  const b = await buildBriefing("london");
  assert.equal(b.city, "London");
  assert.equal(b.unit, "C");
  assert.equal(b.currentTemp, 7);
  assert.equal(b.tomorrowMax, 12.2);
  assert.equal(b.tomorrowMin, 4.4);
  assert.ok(b.todayMax! >= 9.5 && b.todayMin! <= 7);
  assert.equal(b.precipChanceToday, undefined);
  assert.equal(b.precipChanceTomorrow, undefined);
  assert.equal(b.precipMmTomorrow, 1.5);
  assert.equal(b.source, "MET Norway (CC BY 4.0)");
  assert.equal(b.attribution, "Data from MET Norway, licensed under CC BY 4.0");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=51.47&lon=-0.45");
  assert.equal(seen[0].ua, USER_AGENT);
});

test("Toronto: MET Norway in Celsius, never NWS", async () => {
  const { tomorrow, off } = days("America/Toronto");
  routes.push((u) => (u.includes("api.met.no") ? json(metSeries([{ at: Date.now(), c: -2 }, { at: localNoon(tomorrow, off), c: 1.5 }])) : undefined));
  const b = await buildBriefing("Toronto");
  assert.equal(b.unit, "C");
  assert.equal(b.currentTemp, -2);
  assert.equal(b.tomorrowMax, 1.5);
  assert.ok(!seen.some((s) => s.url.includes("weather.gov")));
});

test("US city falls back to MET Norway, converted to Fahrenheit, when NWS fails", async () => {
  const { tomorrow, off } = days("America/Denver");
  routes.push((u) => (u.includes("api.weather.gov") ? json({}, 503) : undefined));
  routes.push((u) =>
    u.includes("api.met.no") ? json(metSeries([{ at: Date.now(), c: 0 }, { at: localNoon(tomorrow, off), c: 10 }, { at: localNoon(tomorrow, off) + 3 * 3600000, c: -5 }])) : undefined,
  );
  const b = await buildBriefing("Denver");
  assert.equal(b.unit, "F");
  assert.equal(b.currentTemp, 32);
  assert.equal(b.tomorrowMax, 50);
  assert.equal(b.tomorrowMin, 23);
  assert.equal(b.source, "MET Norway (CC BY 4.0)");
  assert.match(b.note, /fallback/);
  assert.equal(b.attribution, "Data from MET Norway, licensed under CC BY 4.0");
  assert.ok(seen.some((s) => s.url.includes("api.weather.gov")));
});

test("upstream error: London surfaces the MET Norway error", async () => {
  routes.push((u) => (u.includes("api.met.no") ? json({}, 500) : undefined));
  await assert.rejects(() => buildBriefing("London"), /met\.no 500/);
  assert.ok(!seen.some((s) => s.url.includes("weather.gov")));
});

test("upstream error: a US city fails only when both NWS and MET Norway fail", async () => {
  routes.push((u) => (u.includes("api.weather.gov") ? json({}, 500) : undefined));
  routes.push((u) => (u.includes("api.met.no") ? json({}, 429) : undefined));
  await assert.rejects(() => buildBriefing("Miami"), /met\.no 429/);
});

test("Paris: MET Norway in Celsius, never NWS", async () => {
  const { tomorrow, off } = days("Europe/Paris");
  routes.push((u) =>
    u.includes("api.met.no")
      ? json(metSeries([{ at: Date.now(), c: 9 }, { at: localNoon(tomorrow, off), c: 14 }, { at: localNoon(tomorrow, off) + 3 * 3600000, c: 6 }]))
      : undefined,
  );
  const b = await buildBriefing("Paris");
  assert.equal(b.city, "Paris");
  assert.equal(b.unit, "C");
  assert.equal(b.currentTemp, 9);
  assert.equal(b.tomorrowMax, 14);
  assert.equal(b.tomorrowMin, 6);
  assert.equal(b.source, "MET Norway (CC BY 4.0)");
  assert.equal(b.attribution, "Data from MET Norway, licensed under CC BY 4.0");
  assert.ok(!seen.some((s) => s.url.includes("weather.gov")));
});

test("unknown city is rejected without any network call", async () => {
  await assert.rejects(() => buildBriefing("Atlantis"), /unknown city/);
  assert.equal(seen.length, 0);
});

test("serves repeat requests from a short cache", async () => {
  routes.push((u) => (u.includes("api.met.no") ? json(metSeries([{ at: Date.now(), c: 5 }])) : undefined));
  await buildBriefing("London");
  await buildBriefing("LONDON");
  assert.equal(seen.length, 1);
});
