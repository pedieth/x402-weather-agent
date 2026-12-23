// Fresh weather markets: /markets/new, .rss, .json, sitemap/home/cities links,
// and the free MCP tool get_new_markets. Fake readers only; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";

setTestEnv("mainnet");
const S = await import("../src/settlement.js");
const NM = await import("../src/new-markets.js");
const { CANONICAL_ORIGIN } = await import("../src/config.js");
const { createApp } = await import("../src/app.js");
const { MCP_TOOLS } = await import("../src/discovery.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const ORIGIN = CANONICAL_ORIGIN.replace(/\/$/, "");
const NOW = Date.parse("2026-12-23T08:00:00Z");
const LADDER = ["9°C or below", "10°C", "11°C", "12°C or higher"];
const event = (slug: string, title: string, createdAt?: string) => ({
  slug,
  title,
  active: true,
  closed: false,
  ...(createdAt ? { createdAt } : {}),
  resolutionSource: "https://aviationweather.gov/api/data/metar?ids=EGLC&format=raw&hours=30",
  description: "This market resolves on London City Airport (EGLC).",
  markets: LADDER.map((l) => ({ groupItemTitle: l, outcomes: '["Yes","No"]', outcomePrices: '["0.25","0.75"]', active: true, closed: false })),
});
const EVENTS = [
  event("highest-temperature-in-london-on-december-25-2026", "Highest temperature in London on December 25?", "2026-12-23T07:10:00Z"),
  event("highest-temperature-in-seoul-on-december-25-2026", "Highest temperature in Seoul on December 25?", "2026-12-22T05:00:00Z"),
  event("highest-temperature-in-nyc-on-december-20-2026", "Highest temperature in NYC on December 20?", "2026-12-10T05:00:00Z"), // older than 7 days
  event("highest-temperature-in-paris-on-december-26-2026", "Highest temperature in Paris on December 26?"), // no createdAt
  event("highest-temperature-in-bad_slug-on-december-25-2026", "Highest temperature in Bad <City> on December 25?", "2026-12-21T05:00:00Z"),
];
const DESCS = EVENTS.map((e) => S.describeEvent(e)!).filter(Boolean);
const OPENED: Record<string, string> = Object.fromEntries(EVENTS.filter((e) => e.createdAt).map((e) => [e.slug, e.createdAt!]));
const opened = (id: string) => OPENED[id];

test("selectNewMarkets keeps the window, newest first, with links and a city filter", () => {
  const list = NM.selectNewMarkets(DESCS, opened, NOW);
  assert.deepEqual(list.map((m) => m.citySlug), ["london", "seoul", "bad_slug"]);
  assert.equal(list[0].url, "https://polymarket.com/event/highest-temperature-in-london-on-december-25-2026");
  assert.equal(list[0].cityPage, "/city/london");
  assert.equal(list[0].date, "2026-12-25");
  assert.equal(list[0].openedAt, "2026-12-23T07:10:00.000Z");
  assert.equal(list[2].cityPage, null, "a slug the city pages do not serve gets no link");
  assert.deepEqual(NM.selectNewMarkets(DESCS, opened, NOW, { days: 1 }).map((m) => m.citySlug), ["london"]);
  assert.deepEqual(NM.selectNewMarkets(DESCS, opened, NOW, { city: "Seoul" }).map((m) => m.citySlug), ["seoul"]);
  assert.deepEqual(NM.selectNewMarkets(DESCS, opened, NOW, { days: 30 }).map((m) => m.citySlug), ["london", "seoul", "bad_slug", "nyc"], "days is capped at 14");
  assert.equal(NM.clampDays("abc"), 7);
  assert.equal(NM.clampDays(0), 1);
  assert.equal(NM.clampDays(99), 14);
});

test("newMarketsList never throws: upstream failure gives an empty list with unavailable", async () => {
  const r = await NM.newMarketsList({}, { now: () => NOW, discover: async () => { throw new Error("gamma down"); } });
  assert.equal(r.count, 0);
  assert.deepEqual(r.markets, []);
  assert.equal(r.unavailable, true);
  assert.match(r.disclaimer, /Not financial advice\. Not affiliated with Polymarket\./);
  const ok = await NM.newMarketsList({}, { now: () => NOW, discover: async () => DESCS, opened });
  assert.equal(ok.count, 3);
  assert.equal(ok.unavailable, undefined);
});

test("discoverMarkets records when each market opened (gamma createdAt), descriptors unchanged", async () => {
  S.clearSettlementCache();
  const fakeFetch = (async (u: any) => {
    const url = new URL(String(u));
    const offset = Number(url.searchParams.get("offset") ?? 0);
    return new Response(JSON.stringify(offset === 0 ? EVENTS : []), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const markets = await S.discoverMarkets({ fetch: fakeFetch, now: () => NOW });
  assert.equal(S.marketOpenedAt("highest-temperature-in-london-on-december-25-2026"), "2026-12-23T07:10:00.000Z");
  assert.equal(S.marketOpenedAt("highest-temperature-in-paris-on-december-26-2026"), undefined);
  for (const m of markets) assert.equal((m as any).openedAt, undefined, "descriptor shape unchanged");
  const r = await NM.newMarketsList({}, { fetch: fakeFetch, now: () => NOW });
  assert.deepEqual(r.markets.map((m) => m.citySlug), ["london", "seoul", "bad_slug"]);
  S.clearSettlementCache();
});

function app(newMarkets?: (q: any) => Promise<any>) {
  return createApp({
    facilitator: mockFacilitator("eip155:42220").facilitator,
    briefing: async (city: string) => ({ city }),
    settlementAll: async () => ({ markets: [] }) as any,
    settlementCityList: async () => ({ cities: [{ city: "London", slug: "london", station: "EGLC", type: "metar", unit: "C", timezone: "Europe/London", dates: ["2026-12-25"], stale: false }] }) as any,
    now: () => NOW,
    ...(newMarkets ? { newMarkets } : {}),
  });
}
const good = async (q: any) => NM.newMarketsList(q, { now: () => NOW, discover: async () => DESCS, opened });

test("GET /markets/new renders the list with RSS alternate, links and disclaimer", async () => {
  const res = await app(good).request("/markets/new");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  const html = await res.text();
  assert.ok(html.includes(`<link rel="alternate" type="application/rss+xml" title="New Polymarket weather markets" href="${ORIGIN}/markets/new.rss">`));
  assert.ok(html.includes(`<link rel="canonical" href="${ORIGIN}/markets/new">`));
  assert.ok(html.includes('<a href="/city/london">London</a>'));
  assert.ok(html.includes('href="https://polymarket.com/event/highest-temperature-in-seoul-on-december-25-2026"'));
  assert.ok(html.includes("Bad &lt;City&gt;"), "names are escaped");
  assert.ok(!html.includes("Bad <City>"));
  assert.ok(html.includes("Not financial advice. Not affiliated with Polymarket."));
  assert.match(html, /[Ee]xperimental/);
  assert.ok(html.indexOf("London") < html.indexOf("Seoul"), "newest first");
  assert.ok(!html.includes("highest-temperature-in-nyc-on-december-20-2026"), "old market left out");
  assert.ok(!/—|Iran|Persian|\bAI\b/.test(html));
});

test("GET /markets/new.rss is RSS 2.0 with one item per market", async () => {
  const res = await app(good).request("/markets/new.rss");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/rss\+xml/);
  const xml = await res.text();
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(xml.includes('<rss version="2.0"'));
  assert.equal((xml.match(/<item>/g) ?? []).length, 3);
  assert.equal((xml.match(/<\/item>/g) ?? []).length, 3);
  assert.ok(xml.includes(`<link>${ORIGIN}/city/london</link>`));
  assert.ok(xml.includes("<guid isPermaLink=\"false\">highest-temperature-in-london-on-december-25-2026</guid>"));
  assert.ok(xml.includes("<pubDate>Wed, 23 Dec 2026 07:10:00 GMT</pubDate>"));
  assert.ok(xml.includes("Bad &lt;City&gt;"));
  assert.ok(!/<[^>]*<City>/.test(xml) && !xml.includes("<City>"), "XML escaped");
});

test("GET /markets/new.json returns the list and honours days and city", async () => {
  const a = app(good);
  const res = await a.request("/markets/new.json");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.count, 3);
  assert.equal(j.windowDays, 7);
  assert.equal(j.markets[0].citySlug, "london");
  const one = await (await a.request("/markets/new.json?days=1")).json();
  assert.equal(one.count, 1);
  const seoul = await (await a.request("/markets/new.json?city=seoul")).json();
  assert.deepEqual(seoul.markets.map((m: any) => m.citySlug), ["seoul"]);
  const weird = await a.request("/markets/new.json?days=banana");
  assert.equal(weird.status, 200);
});

test("fails safe: Polymarket errors give 200 with an empty list and other routes keep working", async () => {
  for (const bad of [async () => { throw new Error("boom"); }, async () => ({ nonsense: true })]) {
    const a = app(bad as any);
    const page = await a.request("/markets/new");
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes("No new markets in this window right now."));
    const rss = await a.request("/markets/new.rss");
    assert.equal(rss.status, 200);
    assert.equal(((await rss.text()).match(/<item>/g) ?? []).length, 0);
    const j = await a.request("/markets/new.json");
    assert.equal(j.status, 200);
    const body = await j.json();
    assert.deepEqual(body.markets, []);
    assert.equal(body.unavailable, true);
    assert.equal((await a.request("/cities")).status, 200);
    assert.equal((await a.request("/sitemap.xml")).status, 200);
  }
  // Default reader (no injection): the network is blocked here, so gamma fails.
  const d = await app().request("/markets/new.json");
  assert.equal(d.status, 200);
  assert.equal((await d.json()).unavailable, true);
});

test("sitemap, /cities and the home page link /markets/new", async () => {
  const a = app(good);
  const xml = await (await a.request("/sitemap.xml")).text();
  assert.ok(xml.includes(`<loc>${ORIGIN}/markets/new</loc>`));
  assert.ok(xml.includes(`<loc>${ORIGIN}/city/london</loc>`), "city pages still listed");
  assert.ok((await (await a.request("/cities")).text()).includes('href="/markets/new"'));
  assert.ok((await (await a.request("/", { headers: { accept: "text/html" } })).text()).includes('href="/markets/new"'));
  const llms = await (await a.request("/llms.txt")).text();
  assert.ok(llms.includes("/markets/new.rss") && llms.includes("get_new_markets"));
});

async function mcp(a: any, body: unknown) {
  const res = await a.request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  return res.json();
}

test("MCP get_new_markets: listed read-only with annotations, returns data, validates days, fails safe", async () => {
  const def = MCP_TOOLS.find((t: any) => t.name === "get_new_markets") as any;
  assert.ok(def);
  assert.equal(def.annotations.readOnlyHint, true);
  assert.equal(def.annotations.destructiveHint, false);
  const a = app(good);
  const list = await mcp(a, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = list.result.tools.map((t: any) => t.name);
  assert.ok(names.includes("get_new_markets"));
  for (const n of ["get_settlement_status", "list_temperature_markets", "get_weather", "list_cities", "get_weather_briefing", "get_market_brief"]) assert.ok(names.includes(n), n);
  const call = await mcp(a, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_new_markets", arguments: { days: 3, city: "London" } } });
  const data = JSON.parse(call.result.content[0].text);
  assert.deepEqual(data.markets.map((m: any) => m.citySlug), ["london"]);
  assert.equal(data.windowDays, 3);
  const badDays = await mcp(a, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_new_markets", arguments: { days: 40 } } });
  assert.equal(badDays.result.isError, true);
  const down = await mcp(app(async () => { throw new Error("gamma down"); }), { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_new_markets", arguments: {} } });
  const downData = JSON.parse(down.result.content[0].text);
  assert.deepEqual(downData.markets, []);
  assert.equal(downData.unavailable, true);
});
