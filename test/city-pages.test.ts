// SEO city pages: /cities, /city/<slug>, /sitemap.xml, /robots.txt.
// Rendered from fake settlement readers; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";

setTestEnv("mainnet");
const S = await import("../src/settlement.js");
const CP = await import("../src/city-pages.js");
const { CANONICAL_ORIGIN } = await import("../src/config.js");
const { createApp } = await import("../src/app.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const LADDER: [string, number][] = [["9°C or below", 0.01], ["10°C", 0.04], ["11°C", 0.6], ["12°C", 0.3], ["13°C or higher", 0.05]];
const ev = {
  slug: "highest-temperature-in-london-on-december-19-2026",
  title: "Highest temperature in London on December 19?",
  closed: false,
  active: true,
  resolutionSource: "https://aviationweather.gov/api/data/metar?ids=EGLC&format=raw&hours=30",
  description: "This market resolves on London City Airport (EGLC).",
  markets: LADDER.map(([label, p]) => ({ groupItemTitle: label, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(p), String(1 - p)]), active: true, closed: false })),
};
const T = (hhmm: string) => Date.parse(`2026-12-19T${hhmm}:00Z`);
const NOW = T("12:30");
const d = S.describeEvent(ev)!;
const report = S.settlementReport(d, S.stationInfo(d)!, { source: "fixture", readings: [{ at: T("10:00"), tenthsC: 104, fromRemark: true }, { at: T("12:00"), tenthsC: 115, fromRemark: true }], fetchedAt: NOW }, NOW);
const CITIES = [
  { city: "London", slug: "london", station: "EGLC", type: "metar", unit: "C", timezone: "Europe/London", dates: ["2026-12-19", "2026-12-20"], stale: false },
  { city: "Wellington", slug: "wellington", station: "NZWN", type: "metar", unit: "C", timezone: "Pacific/Auckland", dates: ["2026-12-21"], stale: false },
  { city: "Bad <City>", slug: "bad-city", station: null, type: "unknown", unit: "F", timezone: null, dates: [], stale: false },
];
const ORIGIN = CANONICAL_ORIGIN.replace(/\/$/, "");
// Every href value on a page, entity-decoded, for exact comparisons.
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const preBlocks = (html: string) => [...html.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].map((m) => m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));

function app(opts: { cities?: () => Promise<any>; all?: () => Promise<any> } = {}) {
  let reads = 0;
  const a = createApp({
    facilitator: mockFacilitator("eip155:42220").facilitator,
    briefing: async (city: string) => ({ city }),
    settlementAll: opts.all ?? (async () => ((reads++), { markets: [report] }) as any),
    settlementCityList: opts.cities ?? (async () => ({ cities: CITIES }) as any),
    now: () => NOW,
  });
  return { a, reads: () => reads };
}

test("citySlugFromMarketId and polymarketEventUrl", () => {
  assert.equal(CP.citySlugFromMarketId("highest-temperature-in-nyc-on-december-14-2026"), "nyc");
  assert.equal(CP.citySlugFromMarketId("highest-temperature-in-buenos-aires-on-january-2-2027"), "buenos-aires");
  assert.equal(CP.citySlugFromMarketId("something-else"), null);
  assert.equal(CP.polymarketEventUrl("london", "2026-12-20"), "https://polymarket.com/event/highest-temperature-in-london-on-december-20-2026");
});

test("GET /city/london: server-rendered, indexable, today's status, station, source, links, MCP snippet", async () => {
  const res = await app().a.request("/city/london");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.match(res.headers.get("cache-control") ?? "", /max-age=300/);
  const html = await res.text();
  assert.match(html, /<title>London highest temperature today: Polymarket market status and observed max<\/title>/);
  assert.match(html, /<meta name="description" content="Today&#39;s Polymarket &quot;Highest temperature in London&quot; market \(2026-12-19\): observed max so far 12°C at EGLC/);
  assert.ok(html.includes(`<link rel="canonical" href="${ORIGIN}/city/london">`));
  assert.ok(html.includes(`<meta property="og:url" content="${ORIGIN}/city/london">`));
  assert.match(html, /<meta property="og:title"/);
  assert.match(html, /<meta property="og:image" content="[^"]+\/logo\.png">/);
  assert.doesNotMatch(html, /noindex/);
  assert.match(html, /<h1>Highest temperature in London today<\/h1>/);
  assert.match(html, /Observed max so far<\/h3><p class="big">12°C/);
  assert.match(html, /EGLC/);
  const links = hrefs(html);
  assert.ok(links.some((h) => h === "https://aviationweather.gov/api/data/metar?ids=EGLC&format=raw&hours=30"));
  assert.ok(links.some((h) => h === "https://polymarket.com/event/highest-temperature-in-london-on-december-19-2026"));
  assert.match(html, /href="\/app"/);
  assert.ok(preBlocks(html).some((p) => JSON.parse(p).mcpServers["x402-weather"].url === `${ORIGIN}/mcp?ref=citypage`));
  assert.match(html, /Not financial advice\. Not affiliated with Polymarket\./);
  assert.match(html, /Experimental/);
  assert.doesNotMatch(html, /\u2014/, "no em dashes in public copy");
});

test("a city without a market today still renders its station and open dates", async () => {
  const html = await (await app().a.request("/city/wellington")).text();
  assert.match(html, /No market dated today/);
  assert.match(html, /NZWN/);
  assert.ok(hrefs(html).some((h) => h === "https://polymarket.com/event/highest-temperature-in-wellington-on-december-21-2026"));
});

test("unknown or malformed slugs: 404 with noindex; uppercase redirects to the canonical slug", async () => {
  const { a } = app();
  const r = await a.request("/city/atlantis");
  assert.equal(r.status, 404);
  assert.match(await r.text(), /noindex/);
  const bad = await a.request("/city/%3Cscript%3E");
  assert.equal(bad.status, 404);
  const badHtml = await bad.text();
  assert.ok(badHtml.includes('No market for "&lt;script&gt;"'), "slug escaped");
  assert.ok(!badHtml.includes('"<script>"'));
  const up = await a.request("/city/London");
  assert.equal(up.status, 301);
  assert.equal(up.headers.get("location"), "/city/london");
});

test("GET /cities lists every city with links and escapes names", async () => {
  const res = await app().a.request("/cities");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<title>Polymarket highest-temperature markets today: 3 cities/);
  assert.ok(html.includes(`<link rel="canonical" href="${ORIGIN}/cities">`));
  for (const s of ["london", "wellington", "bad-city"]) assert.ok(html.includes(`href="/city/${s}"`), s);
  assert.ok(html.includes("Bad &lt;City&gt;"));
  assert.doesNotMatch(html, /Bad <City>/);
});

test("pages are cached for a few minutes", async () => {
  const { a, reads } = app();
  await a.request("/city/london");
  await a.request("/city/london");
  await a.request("/city/london");
  assert.equal(reads(), 1);
});

test("sitemap.xml lists the city pages with canonical URLs; robots.txt allows crawl and links it", async () => {
  const { a } = app();
  const sm = await a.request("/sitemap.xml");
  assert.equal(sm.status, 200);
  assert.match(sm.headers.get("content-type") ?? "", /application\/xml/);
  const xml = await sm.text();
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  for (const p of ["/", "/cities", "/city/london", "/city/wellington", "/city/bad-city"]) assert.ok(xml.includes(`<loc>${ORIGIN}${p}</loc>`), p);
  const robots = await (await a.request("/robots.txt")).text();
  assert.match(robots, /User-agent: \*\nAllow: \//);
  assert.ok(robots.includes(`Sitemap: ${ORIGIN}/sitemap.xml`));
  assert.doesNotMatch(robots, /Disallow/);
});

test("upstream down: known cities degrade (503, not cached), sitemap falls back to the static stations", async () => {
  const down = async () => { throw new Error("upstream down"); };
  const { a } = app({ cities: down, all: down });
  const r = await a.request("/city/london");
  assert.equal(r.status, 503);
  assert.match(await r.text(), /unavailable right now/);
  assert.equal((await a.request("/city/atlantis")).status, 503);
  const idx = await a.request("/cities");
  assert.equal(idx.status, 200);
  assert.match(await idx.text(), /href="\/city\/nyc"/);
  const xml = await (await a.request("/sitemap.xml")).text();
  for (const s of CP.STATIC_CITY_SLUGS) assert.ok(xml.includes(`/city/${s}</loc>`), s);
});

test("paid HTTP x402 routes and discovery are unchanged by the city pages", async () => {
  const { a } = app();
  for (const path of ["/briefing?city=NYC", "/market-brief?city=NYC", "/signal/weather-markets"]) assert.equal((await a.request(path)).status, 402, path);
  const info: any = await (await a.request("/?format=json")).json();
  assert.ok(info.routes["GET /city/<slug>"]);
  assert.ok(info.routes["GET /sitemap.xml"]);
});

test("a page built while today's data is unavailable is not cached", async () => {
  let n = 0;
  const { a } = app({ all: async () => { n++; if (n === 1) throw new Error("slow upstream"); return { markets: [report] } as any; } });
  const first = await a.request("/cities");
  assert.match(first.headers.get("cache-control") ?? "", /max-age=30\b/);
  assert.match(await first.text(), /unavailable right now/);
  const second = await a.request("/cities");
  assert.doesNotMatch(await second.text(), /unavailable right now/);
  assert.match(second.headers.get("cache-control") ?? "", /max-age=300/);
});
