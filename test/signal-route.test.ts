// /signal/* over x402 (in-process, mock facilitator) and the free /scoreboard
// routes. The existing payment flow is unchanged; only new routes are added.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getAddress } from "viem";
import { setTestEnv, mockFacilitator, decodeHeader, appFetch, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { createBuyerFetch } = await import("../src/buyer-client.js");
const { USDC, USDT, SIGNAL_ALL_PRICE, SIGNAL_MARKET_PRICE, BRIEFING_PRICE, MARKET_BRIEF_PRICE } = await import("../src/config.js");
const { activeMarketKeys } = await import("../src/signal.js");
const SB = await import("../src/scoreboard.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const NOW = Date.parse("2026-12-13T19:30:00Z");
const ID = "highest-temperature-in-nyc-on-december-14-2026";
const fakeMarket = (id: string) => ({ marketId: id, city: "NYC", date: "2026-12-14", outcomes: [{ label: "62-63°F", agentProbability: 0.3, marketProbability: 0.5, edge: -0.2 }] });
const fakeReport = (markets: any[], skipped: any[] = []) => ({ generatedAt: new Date(NOW).toISOString(), model: "station-blend-gauss-v1", method: "m", markets, skipped, sources: [], attribution: "a", disclaimer: "Not financial advice. Not affiliated with Polymarket." });

function setup(opts: { signals?: (only?: any) => Promise<any>; scoreboard?: () => Promise<any> } = {}) {
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const asked: any[] = [];
  const app = createApp({
    facilitator,
    briefing: async (city: string) => ({ city }),
    marketBrief: async (city: string) => ({ city }),
    signals: opts.signals ?? (async (only?: any) => (asked.push(only), fakeReport(only ? [fakeMarket(ID)] : [fakeMarket(ID), fakeMarket("x")]))),
    scoreboard: opts.scoreboard ?? (async () => ({ scoreboard: SB.emptyScoreboard(NOW), source: "s", fetchedAt: new Date(NOW).toISOString(), stale: false })),
    now: () => NOW,
  });
  return { app, calls, asked };
}

test("prices: $0.05 for all markets, $0.02 for one; existing prices unchanged", () => {
  assert.equal(SIGNAL_ALL_PRICE, "50000");
  assert.equal(SIGNAL_MARKET_PRICE, "20000");
  assert.equal(BRIEFING_PRICE, "10000");
  assert.equal(MARKET_BRIEF_PRICE, "30000");
});

for (const [path, amount] of [["/signal/weather-markets", "50000"], [`/signal/${ID}`, "20000"]] as const) {
  test(`GET ${path} without payment: 402, ${amount} USDC + USDT exact on Celo, disclaimers, no facilitator call`, async () => {
    const { app, calls } = setup();
    const res = await app.request(path);
    assert.equal(res.status, 402);
    const req = decodeHeader(res.headers.get("payment-required"));
    assert.equal(req.x402Version, 2);
    assert.deepEqual(req.accepts.map((a: any) => getAddress(a.asset)), [USDC, USDT]);
    for (const a of req.accepts) {
      assert.equal(a.scheme, "exact");
      assert.equal(a.network, "eip155:42220");
      assert.equal(a.amount, amount);
      assert.equal(getAddress(a.payTo), TEST_PAY_TO);
    }
    assert.match(req.resource.url, new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
    assert.match(req.resource.description, /Not financial advice/);
    assert.match(req.resource.description, /Not affiliated with Polymarket/);
    assert.ok(req.extensions.bazaar && req.extensions["builder-code"]);
    // Body mirrors the requirements (same as the other paid routes).
    const body = await res.json();
    assert.equal(body.x402Version, 2);
    assert.equal(calls.verify.length + calls.settle.length, 0);
  });
}

test("invalid or inactive market ids are a free 400 before any payment is requested", async () => {
  const { app, calls } = setup();
  for (const bad of [
    "highest-temperature-in-boston-on-december-14-2026",
    "highest-temperature-in-nyc-on-december-20-2026", // too far ahead
    "highest-temperature-in-nyc-on-december-10-2026", // past
    "Weather-Markets",
    "highest-temperature-in-nyc-on-february-30-2027",
    "x".repeat(500),
  ]) {
    const res = await app.request(`/signal/${bad}`);
    assert.equal(res.status, 400, bad);
    assert.equal(res.headers.get("payment-required"), null, bad);
    const body = await res.json();
    assert.match(body.disclaimer, /Not affiliated with Polymarket/);
    assert.ok(Array.isArray(body.active) && body.active.length === 42);
  }
  // A dot-segment is normalised away by the URL parser (lands on /): never a 402.
  const dots = await app.request("/signal/%2e%2e");
  assert.notEqual(dots.status, 402);
  assert.equal(dots.headers.get("payment-required"), null);
  // Nested paths are not market ids either.
  const nested = await app.request(`/signal/${ID}/extra`);
  assert.notEqual(nested.status, 200);
  assert.equal(nested.headers.get("payment-required"), null);
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("every active market id gets a 402 at $0.02 (pattern order: fixed path wins)", async () => {
  const { app } = setup();
  for (const k of activeMarketKeys(NOW).slice(0, 6)) {
    const res = await app.request(`/signal/${k.marketId}`);
    assert.equal(res.status, 402, k.marketId);
    assert.equal(decodeHeader(res.headers.get("payment-required")).accepts[0].amount, "20000");
  }
});

test("buyer pays $0.05 for all signals; settles once", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { app, calls } = setup();
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app), maxAmountPerPayment: "50000" });
  const res = await payFetch("http://localhost/signal/weather-markets");
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(body.markets.length, 2);
  assert.match(body.disclaimer, /Not financial advice/);
  assert.equal(calls.verify.length, 1);
  assert.equal(calls.settle.length, 1);
  assert.equal(calls.verify[0].payload.payload.authorization.value, "50000");
  assert.equal(getAddress(calls.verify[0].req.asset), USDT);
  assert.equal(decodeHeader(res.headers.get("payment-response")).success, true);
});

test("buyer pays $0.02 for one market; the engine is asked for that market only", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { app, calls, asked } = setup();
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app), maxAmountPerPayment: "20000" });
  const res = await payFetch(`http://localhost/signal/${ID}`);
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(body.market.marketId, ID);
  assert.equal(body.markets, undefined);
  assert.deepEqual(asked, [{ city: "NYC", date: "2026-12-14" }]);
  assert.equal(calls.verify[0].payload.payload.authorization.value, "20000");
  assert.equal(calls.settle.length, 1);
});

test("a market the engine cannot price answers 404 and the payment is NOT settled", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { app, calls } = setup({ signals: async () => fakeReport([], [{ marketId: ID, reason: "no Polymarket event" }]) });
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app), maxAmountPerPayment: "20000" });
  const res = await payFetch(`http://localhost/signal/${ID}`);
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /no Polymarket event/);
  assert.equal(calls.settle.length, 0);
});

test("upstream failure answers 502 and the payment is NOT settled", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { app, calls } = setup({ signals: async () => { throw new Error("Polymarket gamma API unavailable"); } });
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app), maxAmountPerPayment: "50000" });
  const res = await payFetch("http://localhost/signal/weather-markets");
  assert.equal(res.status, 502);
  assert.equal(calls.settle.length, 0);
});

test("the 402 resource is the public https URL behind a proxy", async () => {
  const { app } = setup();
  const res = await app.request(`http://internal:10000/signal/${ID}`, { headers: { "x-forwarded-proto": "https", "x-forwarded-host": "x402-weather-agent.onrender.com" } });
  assert.equal(decodeHeader(res.headers.get("payment-required")).resource.url, `https://x402-weather-agent.onrender.com/signal/${ID}`);
});

test("discovery manifest lists both signal resources with the exact accepts from their 402s", async () => {
  const { app, calls } = setup();
  const manifest = await (await app.request("/.well-known/x402")).json();
  const all = manifest.resources.find((x: any) => x.resource.endsWith("/signal/weather-markets"));
  const one = manifest.resources.find((x: any) => x.resource.endsWith("/signal/{marketId}"));
  assert.ok(all && one);
  assert.deepEqual(all.accepts, decodeHeader((await app.request("/signal/weather-markets")).headers.get("payment-required")).accepts);
  assert.ok(one.accepts.every((a: any) => a.amount === "20000"));
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("GET /scoreboard: free JSON for agents, HTML for browsers, disclaimers on both", async () => {
  const sb = SB.buildScoreboard(
    [{ version: 1, day: "2026-12-12", takenAt: "2026-12-12T12:05:00.000Z", timeSource: "server", model: "m", predictionsHash: "sha256:" + "a".repeat(64), disclaimer: "", markets: [{ marketId: "highest-temperature-in-nyc-on-december-13-2026", city: "NYC", date: "2026-12-12", unit: "F", closesAt: "2026-12-13T05:00:00.000Z", leadHours: 30, observedHigh: null, outcomes: [{ label: "<b>x</b>", agent: 0.7, market: 0.4, yesPrice: 0.4 }, { label: "y", agent: 0.3, market: 0.6, yesPrice: 0.6 }] }] }],
    { "highest-temperature-in-nyc-on-december-13-2026": { winner: "<b>x</b>", resolvedAt: "t", status: "resolved" } },
    NOW,
  );
  const { app, calls } = setup({ scoreboard: async () => ({ scoreboard: sb, source: "s", fetchedAt: new Date(NOW).toISOString(), stale: false }) });
  const j = await app.request("/scoreboard");
  assert.equal(j.status, 200);
  assert.equal(j.headers.get("payment-required"), null);
  const body = await j.json();
  assert.equal(body.totals.markets, 1);
  assert.equal(body.yesterday.date, "2026-12-12");
  assert.equal(body.yesterday.markets.length, 1);
  assert.match(body.disclaimer, /Not financial advice/);
  assert.match(body.disclaimer, /Not affiliated with Polymarket/);
  const h = await app.request("/scoreboard", { headers: { accept: "text/html" } });
  assert.equal(h.status, 200);
  const html = await h.text();
  assert.match(html, /Weather Agent vs Market/);
  assert.match(html, /Not financial advice/);
  assert.match(html, /Not affiliated with Polymarket/);
  assert.match(html, /Yesterday's result/);
  assert.ok(!html.includes("<b>x</b>"), "outcome labels are escaped");
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"));
  const y = await (await app.request("/scoreboard/yesterday")).json();
  assert.equal(y.date, "2026-12-12");
  assert.match(y.disclaimer, /Polymarket/);
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("GET /scoreboard degrades: empty board renders; a hung or failing reader is a 503, not a crash", async () => {
  const empty = setup();
  const html = await (await empty.app.request("/scoreboard", { headers: { accept: "text/html" } })).text();
  assert.match(html, /No resolved markets yet/);
  const failing = setup({ scoreboard: async () => { throw new Error("boom"); } });
  const r = await failing.app.request("/scoreboard");
  assert.equal(r.status, 503);
  assert.match((await r.json()).disclaimer, /Not financial advice/);
});

test("service info, agent card, llms.txt, OpenAPI and the ERC-8004 file list the new capabilities with disclaimers", async () => {
  const { app } = setup();
  const info = await (await app.request("/", { headers: { accept: "application/json" } })).json();
  assert.equal(info.prices["/signal/weather-markets"], "$0.05 USDC or USDT");
  assert.equal(info.prices["/signal/:marketId"], "$0.02 USDC or USDT");
  assert.ok(info.routes["GET /scoreboard"]);
  assert.match(info.disclaimer, /Not affiliated with Polymarket/);
  // Existing fields kept.
  assert.equal(info.prices["/briefing"], "$0.01 USDC or USDT");
  assert.equal(info.prices["/market-brief"], "$0.03 USDC or USDT");
  const card = await (await app.request("/.well-known/agent-card.json")).json();
  assert.ok(card.skills.some((s: any) => s.id === "weather-market-signal" && /Not affiliated with Polymarket/.test(s.description)));
  assert.ok(card.endpoints.scoreboard.endsWith("/scoreboard"));
  assert.equal(card.payment.prices.signals, "$0.05 USDC or USDT");
  assert.match(card.disclaimer, /Not financial advice/);
  const llms = await (await app.request("/llms.txt")).text();
  assert.match(llms, /\/signal\/weather-markets/);
  assert.match(llms, /Not affiliated with Polymarket/);
  const api = await (await app.request("/openapi.json")).json();
  assert.ok(api.paths["/signal/weather-markets"] && api.paths["/signal/{marketId}"] && api.paths["/scoreboard"]);
  const reg = await (await app.request("/.well-known/agent-registration.json")).json();
  assert.ok(reg.services.some((s: any) => s.name === "scoreboard"));
  assert.match(reg.description, /not affiliated with Polymarket/i);
  // The first service is unchanged (the daily job compares services[0]).
  assert.equal(reg.services[0].name, "web");
  const landing = await (await app.request("/", { headers: { accept: "text/html" } })).text();
  assert.match(landing, /href="\/scoreboard"/);
  assert.match(landing, /Not affiliated with Polymarket/);
});
