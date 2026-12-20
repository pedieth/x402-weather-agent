// Open 402 agent.json (GET /.well-known/agent.json) and the Entangle x402market
// manifest (GET /api/manifest): valid against agent-json-validate 1.4.0, the
// same check the Open 402 Directory crawler runs, and in step with the live 402s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTestEnv, mockFacilitator, decodeHeader, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { createApp, buildRoutes } = await import("../src/app.js");
const { BASE_NETWORK, BASE_USDC, USDC, USDT, NETWORK } = await import("../src/config.js");
const { openAgentJson, entangleManifest } = await import("../src/agent-json.js");
const validator = createRequire(import.meta.url)("agent-json-validate");

const CRAWL_URL = "https://x402-weather-agent.onrender.com/.well-known/agent.json";
const PAID = { "/briefing": 0.01, "/market-brief": 0.03, "/signal/weather-markets": 0.05, "/signal/{marketId}": 0.02 };

function setup(basePayments: boolean) {
  const celo = mockFacilitator("eip155:42220");
  const base = mockFacilitator(BASE_NETWORK);
  return createApp({ facilitator: celo.facilitator, basePayments, baseFacilitator: base.facilitator, payTo: TEST_PAY_TO, briefing: async (city: string) => ({ city }) as any });
}

// Open 402's crawler: validator.valid plus origin equal to the crawled domain.
function open402Accepts(manifest: any, domain = "x402-weather-agent.onrender.com") {
  const r = validator.validate(manifest, `https://${domain}/.well-known/agent.json`);
  return { ...r, ok: r.valid && manifest.origin === domain };
}

for (const basePayments of [true, false]) {
  test(`agent.json is served, valid for Open 402 and canonical (Base ${basePayments ? "on" : "off"})`, async () => {
    const app = setup(basePayments);
    // Any request host (local, a preview) still declares the canonical origin.
    const res = await app.request("https://example.com/.well-known/agent.json");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const m: any = await res.json();
    const r = open402Accepts(m);
    assert.deepEqual(r.errors, []);
    assert.ok(r.ok, "Open 402 crawler would accept it");
    assert.equal(r.tier, 2);
    // Only expected warning: Celo listed twice (USDC and USDT are both accepted there).
    assert.deepEqual(r.warnings.filter((w: string) => !/duplicate network "celo"/.test(w)), []);
    assert.equal(m.version, "1.4");
    assert.equal(m.origin, "x402-weather-agent.onrender.com");
    assert.equal(m.payout_address, TEST_PAY_TO);
    assert.ok(m.display_name && m.description.length <= 500);
    const nets = m.payments.x402.networks;
    if (basePayments) assert.deepEqual(nets[0], { network: "base", asset: "USDC", contract: BASE_USDC, facilitator: "https://api.cdp.coinbase.com/platform/v2/x402" });
    else assert.ok(!nets.some((n: any) => n.network === "base"));
    assert.ok(nets.some((n: any) => n.network === "celo" && n.asset === "USDC" && n.contract === USDC));
    assert.ok(nets.some((n: any) => n.network === "celo" && n.asset === "USDT" && n.contract === USDT));
    for (const [endpoint, amount] of Object.entries(PAID)) {
      const i = m.intents.find((x: any) => x.endpoint === endpoint);
      assert.ok(i, `intent for ${endpoint}`);
      assert.equal(i.method, "GET");
      assert.deepEqual({ amount: i.price.amount, currency: i.price.currency }, { amount, currency: "USDC" });
      assert.deepEqual(i.price.network, basePayments ? ["base", "celo"] : "celo");
    }
    // Every endpoint is same-origin (relative) and every intent name is unique snake_case.
    assert.ok(m.intents.every((i: any) => i.endpoint.startsWith("/")));
    assert.equal(new Set(m.intents.map((i: any) => i.name)).size, m.intents.length);
    assert.ok(JSON.stringify(m).length < 100_000, "under the crawler's 100 KB cap");
  });
}

test("agent.json prices match what the payment middleware charges", () => {
  const routes: any = buildRoutes(TEST_PAY_TO, true);
  const m: any = openAgentJson(TEST_PAY_TO, true);
  const byEndpoint = (e: string) => m.intents.find((i: any) => i.endpoint === e).price.amount;
  const amount = (key: string) => Number(routes[key].accepts.find((a: any) => a.network === BASE_NETWORK).price.amount) / 1e6;
  assert.equal(byEndpoint("/briefing"), amount("GET /briefing"));
  assert.equal(byEndpoint("/market-brief"), amount("GET /market-brief"));
  assert.equal(byEndpoint("/signal/weather-markets"), amount("GET /signal/weather-markets"));
  assert.equal(byEndpoint("/signal/{marketId}"), amount("GET /signal/:marketId"));
});

test("a manifest for the wrong origin or with an error is rejected (the check bites)", () => {
  const m: any = openAgentJson(TEST_PAY_TO, true);
  assert.ok(!open402Accepts({ ...m, origin: "example.com" }).ok);
  assert.ok(!open402Accepts({ ...m, payout_address: undefined }).ok);
  assert.ok(!open402Accepts({ ...m, intents: [{ ...m.intents[0], name: "Bad-Name" }] }).ok);
});

test("the A2A agent card stays at its own path and is unchanged in shape", async () => {
  const app = setup(true);
  const card: any = await (await app.request("https://example.com/.well-known/agent-card.json")).json();
  assert.equal(card.identity.agentId, 10170);
  assert.ok(Array.isArray(card.skills));
  const m: any = await (await app.request("https://example.com/.well-known/agent.json")).json();
  assert.notDeepEqual(Object.keys(card).sort(), Object.keys(m).sort());
});

test("x402market manifest: tools with absolute paths, first paid tool answers 402 with a decodable PAYMENT-REQUIRED", async () => {
  const app = setup(true);
  const res = await app.request("https://example.com/api/manifest");
  assert.equal(res.status, 200);
  const m: any = await res.json();
  assert.equal(m.baseUrl, "https://x402-weather-agent.onrender.com");
  assert.equal(m.network, BASE_NETWORK);
  assert.ok(m.tools.every((t: any) => t.path.startsWith("https://x402-weather-agent.onrender.com/") && !t.path.includes("{")));
  const paid = m.tools.filter((t: any) => t.paid);
  assert.deepEqual(paid.map((t: any) => new URL(t.path).pathname), ["/briefing", "/market-brief", "/signal/weather-markets"]);
  assert.deepEqual(paid.map((t: any) => t.priceUsdc), ["0.01", "0.03", "0.05"]);
  const challenge = await app.request(`https://example.com${new URL(paid[0].path).pathname}`, { headers: { accept: "application/json" } });
  assert.equal(challenge.status, 402);
  const req = decodeHeader(challenge.headers.get("payment-required"));
  assert.equal(req.x402Version, 2);
  assert.ok(req.accepts.every((a: any) => a.scheme === "exact" && a.payTo === TEST_PAY_TO && a.amount === "10000"));
  const off: any = entangleManifest(false);
  assert.equal(off.network, NETWORK);
});

test("the root route list and llms.txt mention agent.json", async () => {
  const app = setup(true);
  const info: any = await (await app.request("https://example.com/", { headers: { accept: "application/json" } })).json();
  assert.ok(info.routes["GET /.well-known/agent.json"]);
  assert.ok(info.routes["GET /api/manifest"]);
  assert.match(await (await app.request("https://example.com/llms.txt")).text(), /\.well-known\/agent\.json/);
});
