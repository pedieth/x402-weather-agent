// Free routes (/settlement, /settlement/today, /settlement/cities, /weather),
// their MCP tools, the any-city lookup, and /briefing accepting any city.
// In-process, upstreams injected; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";
setTestEnv("mainnet");
const { createApp, FREE_PER_MINUTE } = await import("../src/app.js");
const { SettlementNotFound } = await import("../src/settlement.js");
const { geocode, timezoneFor, normalizeName } = await import("../src/geo.js");
const { resolveWeatherQuery, buildWeather, WeatherInputError } = await import("../src/weather.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const REPORT = { marketId: "highest-temperature-in-london-on-december-15-2026", city: "London", date: "2026-12-15", phase: "in_progress", deadBrackets: ["12°C"], risks: [] };
function setup(over: Record<string, unknown> = {}) {
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const seen: any[] = [];
  const app = createApp({
    facilitator,
    briefing: async (city: string) => ({ city, unit: "C", currentTemp: 10 }),
    weather: async (q: any) => {
      seen.push(q);
      if (q.city === "Gotham") throw new WeatherInputError('no place called "Gotham"');
      if (q.city === "Boom") throw new Error("met.no 503");
      return { city: q.city, unit: "C", todayMax: 30, location: { name: q.city }, free: true } as any;
    },
    settlement: async (q: any) => {
      seen.push(q);
      if (q.city === "Atlantis") throw new SettlementNotFound('no Polymarket highest-temperature market for "Atlantis"');
      if (q.city === "Boom") throw new Error("gamma down");
      return { report: { ...REPORT, city: q.city ?? REPORT.city }, sources: [], disclaimer: "not financial advice" } as any;
    },
    settlementAll: async () => ({ generatedAt: "x", count: 1, coverage: { cities: 1, stations: 1, byType: { metar: 1 } }, markets: [REPORT], skipped: [], sources: [], disclaimer: "not financial advice" }) as any,
    settlementCityList: async () => ({ generatedAt: "x", count: 1, cities: [{ city: "London", slug: "london", station: "EGLC" }], disclaimer: "d" }) as any,
    ...over,
  });
  return { app, calls, seen };
}
let ipN = 0;
const ip = () => ({ "x-forwarded-for": `10.0.0.${++ipN}` });

test("GET /settlement: one market, 400 without city, 400 bad date, 404 unknown city, 502 upstream", async () => {
  const { app, seen } = setup();
  const h = ip();
  const ok = await app.request("/settlement?city=London&date=2026-12-15", { headers: h });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("cache-control") ?? "", /max-age=60/);
  assert.equal(((await ok.json()) as any).report.city, "London");
  assert.deepEqual(seen[0], { city: "London", date: "2026-12-15", market: undefined });
  const none: any = await (await app.request("/settlement", { headers: h })).json();
  assert.match(none.error, /city/);
  assert.ok(none.examples.includes("/settlement/today"));
  assert.equal((await app.request("/settlement?city=London&date=15-12-2026", { headers: h })).status, 400);
  assert.equal((await app.request("/settlement?city=London&date=2026-13-45", { headers: h })).status, 400);
  const nf = await app.request("/settlement?city=Atlantis", { headers: h });
  assert.equal(nf.status, 404);
  assert.equal(((await nf.json()) as any).cities, "/settlement/cities");
  assert.equal((await app.request("/settlement?city=Boom", { headers: h })).status, 502);
  const byMarket = await app.request("/settlement?market=highest-temperature-in-nyc-on-december-15-2026", { headers: h });
  assert.equal(byMarket.status, 200);
});

test("GET /settlement/today and /settlement/cities are free and never ask for payment", async () => {
  const { app, calls } = setup();
  const t = await app.request("/settlement/today", { headers: ip() });
  assert.equal(t.status, 200);
  assert.equal(t.headers.get("payment-required"), null);
  assert.equal(((await t.json()) as any).count, 1);
  const c = await app.request("/settlement/cities", { headers: ip() });
  assert.equal(c.status, 200);
  assert.equal(calls.verify.length + calls.settle.length, 0);
  const { app: down } = setup({ settlementAll: async () => { throw new Error("gamma down"); } });
  const d = await down.request("/settlement/today", { headers: ip() });
  assert.equal(d.status, 502);
  assert.match(((await d.json()) as any).disclaimer, /not financial advice/i);
});

test("free routes allow 30 requests a minute per client, counted once per request, then 429 with retry-after", async () => {
  const { app } = setup();
  const h = ip();
  for (let i = 0; i < FREE_PER_MINUTE; i++) assert.equal((await app.request(i % 2 ? "/settlement?city=London" : "/settlement/today", { headers: h })).status, 200, `request ${i + 1}`);
  const limited = await app.request("/weather?city=Lagos", { headers: h });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  // Another client is unaffected.
  assert.equal((await app.request("/weather?city=Lagos", { headers: ip() })).status, 200);
});

test("GET /weather: any city or lat/lon; 400 for unknown places, 502 when the source fails", async () => {
  const { app } = setup();
  const ok = await app.request("/weather?city=Lagos", { headers: ip() });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as any).free, true);
  assert.equal((await app.request("/weather?city=Gotham", { headers: ip() })).status, 400);
  assert.equal((await app.request("/weather?city=Boom", { headers: ip() })).status, 502);
});

test("weather query: names, qualifiers, aliases, coordinates and units resolve offline", () => {
  const lagos = resolveWeatherQuery({ city: "Lagos" });
  assert.deepEqual([lagos.location.country, lagos.meta.unit, lagos.meta.tz], ["NG", "C", "Africa/Lagos"]);
  const austin = resolveWeatherQuery({ city: "Austin, TX" });
  assert.deepEqual([austin.location.country, austin.meta.unit, austin.meta.tz], ["US", "F", "America/Chicago"]);
  assert.equal(resolveWeatherQuery({ city: "Paris, Texas" }).location.admin1, "Texas");
  assert.equal(resolveWeatherQuery({ city: "Paris" }).location.matchedBy, "fixed city list");
  assert.equal(resolveWeatherQuery({ city: "Paris, FR" }).location.country, "FR");
  assert.equal(resolveWeatherQuery({ city: "NYC" }).location.matchedBy, "fixed city list");
  assert.equal(resolveWeatherQuery({ city: "NYC", unit: "c" }).meta.unit, "C");
  assert.equal(resolveWeatherQuery({ city: "تهران" }).location.name, "Tehran");
  assert.equal(resolveWeatherQuery({ city: "São Paulo" }).meta.tz, "America/Sao_Paulo");
  const pt = resolveWeatherQuery({ lat: "-33.92", lon: "18.42" });
  assert.equal(pt.meta.tz, "Africa/Johannesburg");
  assert.equal(pt.location.matchedBy, "coordinates");
  for (const bad of [{ lat: "91", lon: "0" }, { lat: "10" }, { lat: "x", lon: "1" }, { city: "" }, { city: "Gotham" }, { city: "Lagos", unit: "K" }]) {
    assert.throws(() => resolveWeatherQuery(bad as any), WeatherInputError, JSON.stringify(bad));
  }
});

test("geocoder: most populous match, country and US state qualifiers, open-sea time zones", () => {
  assert.equal(geocode("Springfield, IL")!.place.admin1, "Illinois");
  assert.equal(geocode("London, CA")!.place.admin1, "Ontario");
  assert.equal(geocode("Kiev")!.place.name, "Kyiv");
  assert.equal(geocode("Bombay")!.place.name, "Mumbai");
  assert.ok(geocode("Paris")!.alternatives.length > 0);
  assert.equal(geocode("Paris, Narnia"), undefined);
  assert.equal(geocode("x".repeat(200)), undefined);
  assert.equal(timezoneFor(0, -140).timezone, "Etc/GMT+9");
  assert.equal(normalizeName("  Zürich-Flughafen "), "zurich flughafen");
});

test("any-city weather goes through the forecast with the place's grid point and time zone", async () => {
  const got: any[] = [];
  const out = await buildWeather({ city: "Nairobi" }, { forecast: async (label, meta, location) => (got.push({ label, meta, location }), { city: label, unit: meta.unit, generatedAt: "", currentTemp: 20, todayMax: 25, todayMin: 14, tomorrowMax: 26, tomorrowMin: 15, precipChanceToday: undefined, precipChanceTomorrow: undefined, source: "MET Norway (CC BY 4.0)", note: "", attribution: "Data from MET Norway, licensed under CC BY 4.0" }) });
  assert.equal(got[0].meta.tz, "Africa/Nairobi");
  assert.match(out.attribution, /MET Norway.*GeoNames/);
  assert.equal(out.free, true);
});

test("MCP: free settlement and weather tools answer without payment; errors are tool errors", async () => {
  const { app } = setup();
  const post = (body: unknown) => app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", ...ip() }, body: JSON.stringify(body) });
  const call = async (name: string, args: unknown) => ((await (await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as any).result;
  const all = await call("get_settlement_status", {});
  assert.equal(JSON.parse(all.content[0].text).count, 1);
  const one = await call("get_settlement_status", { city: "London", date: "2026-12-15" });
  assert.equal(JSON.parse(one.content[0].text).report.city, "London");
  const bad = await call("get_settlement_status", { city: "Atlantis" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /list_temperature_markets/);
  assert.equal((await call("get_settlement_status", { city: "London", date: "tomorrow" })).isError, true);
  assert.equal(JSON.parse((await call("list_temperature_markets", {})).content[0].text).count, 1);
  assert.equal(JSON.parse((await call("get_weather", { city: "Lagos" })).content[0].text).city, "Lagos");
  assert.equal((await call("get_weather", { city: "Gotham" })).isError, true);
});

test("/briefing accepts any city before payment (402), and still refuses an unknown place for free (400)", async () => {
  const { app, calls } = setup();
  const lagos = await app.request("/briefing?city=Lagos");
  assert.equal(lagos.status, 402);
  const gotham = await app.request("/briefing?city=Gotham");
  assert.equal(gotham.status, 400);
  assert.equal(gotham.headers.get("payment-required"), null);
  assert.equal(calls.settle.length, 0);
});

test("discovery lists the free routes: OpenAPI schema, llms.txt, x402 manifest, agent card", async () => {
  const { app } = setup();
  const spec: any = await (await app.request("https://example.com/openapi.json")).json();
  for (const p of ["/settlement", "/settlement/today", "/settlement/cities", "/weather"]) assert.ok(spec.paths[p], p);
  assert.ok(spec.components.schemas.SettlementReport.properties.risks);
  const llms = await (await app.request("https://example.com/llms.txt")).text();
  assert.match(llms, /settlement\/today/);
  assert.match(llms, /weather\?city=Lagos/);
  assert.doesNotMatch(llms, /\bedge\b/i);
  const card: any = await (await app.request("https://example.com/.well-known/agent-card.json")).json();
  assert.equal(card.skills[0].id, "settlement-checker");
  assert.equal(card.payment.prices.settlement, "free");
  const manifest: any = await (await app.request("https://example.com/.well-known/x402")).json();
  assert.ok(manifest.freeResources.some((r: any) => r.resource.endsWith("/settlement/today")));
});
