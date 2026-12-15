// /market-brief over x402 (in-process, mock facilitator), discovery metadata
// in the 402, builder-code declaration, registration file and agent image.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getAddress } from "viem";
import { setTestEnv, mockFacilitator, decodeHeader, appFetch, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { createBuyerFetch } = await import("../src/buyer-client.js");
const { USDC, USDT, MARKET_BRIEF_PRICE, BRIEFING_PRICE, BUILDER_CODE } = await import("../src/config.js");
const { MARKET_CITIES } = await import("../src/stations.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const fakeBriefing = async (city: string) => ({ city, unit: "F", generatedAt: new Date().toISOString(), currentTemp: 70, todayMax: 75, todayMin: 60 });
const fakeMarket = async (city: string) => ({ city, date: "2026-12-13", station: { icao: "KLGA" }, observed: { high: 47 }, forecast: { high: 50 }, projectedHigh: 50, disclaimer: "Informational only, not financial advice." });

function setup(marketBrief: (city: string) => Promise<any> = fakeMarket) {
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing, marketBrief });
  return { app, calls };
}

test("GET /market-brief without payment: 402 with $0.03 USDC + USDT exact on Celo", async () => {
  const { app, calls } = setup();
  const res = await app.request("/market-brief?city=NYC");
  assert.equal(res.status, 402);
  const req = decodeHeader(res.headers.get("payment-required"));
  assert.equal(req.x402Version, 2);
  assert.deepEqual(req.accepts.map((a: any) => getAddress(a.asset)), [USDC, USDT]);
  for (const a of req.accepts) {
    assert.equal(a.scheme, "exact");
    assert.equal(a.network, "eip155:42220");
    assert.equal(a.amount, "30000");
    assert.equal(getAddress(a.payTo), TEST_PAY_TO);
    assert.ok(a.extra?.name && a.extra?.version);
  }
  assert.equal(MARKET_BRIEF_PRICE, "30000");
  assert.match(req.resource.url, /\/market-brief\?city=NYC$/);
  assert.match(req.resource.description, /Polymarket/);
  assert.match(req.resource.description, /not financial advice/);
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("402 responses carry discovery metadata (bazaar, service name, icon, tags) and the builder code", async () => {
  const { app } = setup();
  for (const [path, input] of [["/market-brief?city=NYC", "NYC"], ["/briefing?city=London", "London"]] as const) {
    const req = decodeHeader((await app.request(path)).headers.get("payment-required"));
    const bazaar = req.extensions.bazaar;
    assert.ok(bazaar, `${path}: bazaar extension`);
    assert.equal(bazaar.info.input.type, "http");
    assert.equal(bazaar.info.input.method, "GET");
    assert.ok(bazaar.info.input.queryParams.city === input || bazaar.info.input.queryParams?.city, `${path}: example input`);
    assert.ok(bazaar.info.output.example, `${path}: output example`);
    assert.deepEqual(req.extensions["builder-code"].info, { a: BUILDER_CODE });
    assert.equal(req.resource.serviceName, "x402 Weather Agent");
    assert.match(req.resource.iconUrl, /^https:\/\/.+\/logo\.png$/);
    assert.ok(Array.isArray(req.resource.tags) && req.resource.tags.length > 0 && req.resource.tags.length <= 5);
  }
  // The market-brief input schema lists exactly the market cities.
  const req = decodeHeader((await app.request("/market-brief")).headers.get("payment-required"));
  assert.deepEqual(req.extensions.bazaar.schema.properties.input.properties.queryParams.properties.city.enum, MARKET_CITIES);
});

test("existing /briefing price is unchanged", async () => {
  const { app } = setup();
  const req = decodeHeader((await app.request("/briefing?city=NYC")).headers.get("payment-required"));
  for (const a of req.accepts) assert.equal(a.amount, BRIEFING_PRICE);
  assert.equal(BRIEFING_PRICE, "10000");
});

test("a city without a Polymarket market is rejected with 400 before any payment is requested", async () => {
  const { app, calls } = setup();
  for (const city of ["Boston", "Dubai", "Atlantis"]) {
    const res = await app.request(`/market-brief?city=${city}`);
    assert.equal(res.status, 400, city);
    assert.equal(res.headers.get("payment-required"), null);
    const body = await res.json();
    assert.deepEqual(body.cities, MARKET_CITIES);
  }
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("buyer pays $0.03 and gets the market brief; the payment settles once", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let asked: string | undefined;
  const { app, calls } = setup(async (city) => ((asked = city), fakeMarket(city)));
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app), maxAmountPerPayment: "30000" });
  const res = await payFetch("http://localhost/market-brief?city=london");
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json()).city, "London");
  assert.equal(asked, "London");
  assert.equal(calls.verify.length, 1);
  assert.equal(calls.settle.length, 1);
  const { payload, req } = calls.verify[0];
  assert.equal(payload.payload.authorization.value, "30000");
  assert.equal(getAddress(payload.payload.authorization.to), TEST_PAY_TO);
  assert.equal(getAddress(req.asset), USDT);
  const settlement = decodeHeader(res.headers.get("payment-response"));
  assert.equal(settlement.success, true);
});

test("market brief failure returns 502 and the payment is NOT settled", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { app, calls } = setup(async () => { throw new Error("market and observations both unavailable"); });
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app), maxAmountPerPayment: "30000" });
  const res = await payFetch("http://localhost/market-brief?city=NYC");
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /both unavailable/);
  assert.equal(calls.settle.length, 0);
});

test("the 402 resource is the public https URL behind a proxy", async () => {
  const { app } = setup();
  const res = await app.request("http://internal:10000/market-brief?city=NYC", { headers: { "x-forwarded-proto": "https", "x-forwarded-host": "x402-weather-agent.onrender.com" } });
  const req = decodeHeader(res.headers.get("payment-required"));
  assert.equal(req.resource.url, "https://x402-weather-agent.onrender.com/market-brief?city=NYC");
});

test("discovery manifest lists /market-brief with the exact accepts from its 402", async () => {
  const { app, calls } = setup();
  const manifest = await (await app.request("/.well-known/x402")).json();
  const r = manifest.resources.find((x: any) => x.resource.endsWith("/market-brief"));
  assert.ok(r);
  const challenge = decodeHeader((await app.request("/market-brief")).headers.get("payment-required"));
  assert.deepEqual(r.accepts, challenge.accepts);
  assert.deepEqual(manifest.marketCities, MARKET_CITIES);
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("service info, agent card, llms.txt and OpenAPI describe /market-brief; existing fields kept", async () => {
  const { app } = setup();
  const info = await (await app.request("/")).json();
  assert.ok(info.routes["GET /market-brief?city=NYC"].includes("$0.03"));
  assert.equal(info.price, "$0.01 USDC or USDT per briefing");
  assert.equal(info.marketCities.NYC, "KLGA");
  const card = await (await app.request("https://example.com/.well-known/agent-card.json")).json();
  assert.equal(card.name, "x402 Weather Agent");
  assert.equal(card.url, "https://example.com");
  assert.equal(card.identity.agentId, 10170);
  assert.equal(card.payment.price, "$0.01 USDC or USDT");
  assert.equal(card.endpoints.mcp, "https://example.com/mcp");
  assert.deepEqual(card.skills.map((s: any) => s.id), ["settlement-checker", "any-city-weather", "weather-briefing", "market-brief", "weather-market-signal", "scoreboard", "mcp-tools"]);
  assert.equal(card.protocolVersion, "0.3.0");
  const llms = await (await app.request("https://example.com/llms.txt")).text();
  assert.match(llms, /market-brief\?city=NYC/);
  const spec = await (await app.request("https://example.com/openapi.json")).json();
  assert.ok(spec.paths["/market-brief"]);
  assert.ok(spec.paths["/briefing"]);
});

test("ERC-8004 registration file: x402Support, active, web/MCP/A2A services, image, registration", async () => {
  const { app } = setup();
  const res = await app.request("/.well-known/agent-registration.json");
  assert.equal(res.status, 200);
  const f = await res.json();
  assert.equal(f.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.equal(f.x402Support, true);
  assert.equal(f.active, true);
  assert.match(f.image, /^https:\/\/.+\/logo\.png$/);
  const byName = Object.fromEntries(f.services.map((s: any) => [s.name, s]));
  assert.match(byName.web.endpoint, /^https:\/\//);
  assert.match(byName.MCP.endpoint, /\/mcp$/);
  assert.match(byName.A2A.endpoint, /\/\.well-known\/agent-card\.json$/);
  assert.ok(byName.briefing && byName.source, "existing services kept");
  assert.deepEqual(f.registrations, [{ agentId: 10170, agentRegistry: "eip155:42220:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" }]);
  assert.equal(f.attribution.code, BUILDER_CODE);
});

test("agent image is served", async () => {
  const { app } = setup();
  const png = await app.request("/logo.png");
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  const bytes = new Uint8Array(await png.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const svg = await app.request("/logo.svg");
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get("content-type") ?? "", /svg/);
});

test("402 JSON body mirrors the PAYMENT-REQUIRED header (keeps its error field) for body-reading crawlers", async () => {
  const { app } = setup();
  for (const path of ["/market-brief?city=NYC", "/briefing?city=NYC"]) {
    const res = await app.request(path);
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.deepEqual(body, decodeHeader(res.headers.get("payment-required")), path);
    assert.equal(body.error, "Payment required");
  }
  // Browsers still get the HTML paywall, not JSON.
  const html = await app.request("/briefing?city=NYC", { headers: { accept: "text/html", "user-agent": "Mozilla/5.0 (Macintosh)" } });
  assert.equal(html.status, 402);
  assert.doesNotMatch(html.headers.get("content-type") ?? "", /json/);
});

test("/terms covers the market brief: price, not financial advice, Polymarket terms, data sources", async () => {
  const { app } = setup();
  const page = await (await app.request("/terms")).text();
  assert.match(page, /GET \/market-brief\?city=NAME/);
  assert.match(page, /\$0\.03/);
  assert.match(page, /not financial, investment or betting advice/);
  assert.match(page, /polymarket\.com\/tos/);
  assert.match(page, /aviationweather\.gov/);
  assert.match(page, /\$0\.01 in USDC or USDT/, "existing briefing terms kept");
});
