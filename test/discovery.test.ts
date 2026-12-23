import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";
setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const facilitator: any = { verify: async () => ({ isValid: false }), settle: async () => ({}), getSupported: async () => ({ kinds: [] }) };
const app = createApp({ facilitator, briefing: async (city: string) => ({ city, unit: "C", currentTemp: 10 }) });
const get = (path: string) => app.request(`https://example.com${path}`);
test("discovery surfaces answer free", async () => {
  const manifest: any = await (await get("/.well-known/x402")).json();
  assert.equal(manifest.resources[0].resource, "https://example.com/briefing");
  assert.equal(manifest.cities.length, 16);
  const card: any = await (await get("/.well-known/agent-card.json")).json();
  assert.equal(card.identity.agentId, 10170);
  const llms = await (await get("/llms.txt")).text();
  assert.match(llms, /x402 Weather Agent/);
  const spec: any = await (await get("/openapi.json")).json();
  assert.ok(spec.paths["/briefing"]);
});
test("mcp tools list and call, no paid bypass", async () => {
  const post = (body: unknown) => app.request("https://example.com/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const list: any = await (await post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ["get_settlement_status", "get_settlement_alerts", "get_settlement_history", "list_temperature_markets", "get_new_markets", "get_weather", "list_cities", "sample_briefing", "payment_info", "list-cities", "sample-briefing", "payment-info", "get_weather_briefing", "get_market_brief"]);
  const call: any = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "payment-info", arguments: { city: "Tokyo" } } })).json();
  assert.match(call.result.content[0].text, /briefing\?city=Tokyo/);
  const bad: any = await (await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "briefing", arguments: {} } })).json();
  assert.ok(bad.error);
});
test("discovery copy puts Base first when Base payments are on, and stays Celo-only when off", async () => {
  const { agentCard, llmsTxt, openApi, x402Manifest } = await import("../src/discovery.js");
  const card: any = agentCard("https://example.com", "0x0000000000000000000000000000000000000001", true);
  assert.ok(card.description.indexOf("Base") > -1 && card.description.indexOf("Base") < card.description.indexOf("Celo"));
  const signal = card.skills.find((s: any) => s.id === "weather-market-signal");
  assert.deepEqual(signal.tags.slice(-2), ["base", "celo"]);
  const llms = llmsTxt("https://example.com", true);
  assert.ok(llms.indexOf("Base") < llms.indexOf("Celo"));
  const spec: any = openApi("https://example.com", true);
  assert.ok(spec.info.description.indexOf("Base") < spec.info.description.indexOf("Celo"));
  const manifest: any = x402Manifest("https://example.com", "0x0000000000000000000000000000000000000001", [], true);
  assert.ok(manifest.description.indexOf("Base") < manifest.description.indexOf("Celo"));
  const offCard: any = agentCard("https://example.com", "0x0000000000000000000000000000000000000001", false);
  assert.equal(offCard.description.includes("Base"), false);
});

test("with Base payments on, discovery copy no longer calls briefings or market briefs Celo-only", async () => {
  const { agentCard, llmsTxt, openApi, x402Manifest } = await import("../src/discovery.js");
  const { registrationFile } = await import("../src/registration.js");
  // The phrasings that used to scope briefings and market briefs to Celo.
  const celoOnly = /\) on Celo|briefs on Celo|cities on Celo|USDT on Celo, all over/;
  const card: any = agentCard("https://example.com", "0x0000000000000000000000000000000000000001", true);
  const llms = llmsTxt("https://example.com", true);
  const spec: any = openApi("https://example.com", true);
  const manifest: any = x402Manifest("https://example.com", "0x0000000000000000000000000000000000000001", [], true);
  const reg: any = registrationFile("https://example.com");
  for (const [name, text] of [["agent card", card.description], ["llms.txt", llms.split("\n")[2]], ["openapi", spec.info.description], ["manifest", manifest.description], ["registration", reg.description]] as const) {
    assert.doesNotMatch(text, celoOnly, name);
    assert.match(text, /USDC on Base first, or USDC or USDT on Celo/, name);
  }
  assert.match(card.payment.prices.briefing, /^\$0\.01 USDC on Base, or USDC or USDT on Celo$/);
  assert.match(card.payment.prices.marketBrief, /^\$0\.03 USDC on Base, or USDC or USDT on Celo$/);
  for (const id of ["weather-briefing", "market-brief"]) {
    const tags: string[] = card.skills.find((s: any) => s.id === id).tags;
    assert.ok(tags.includes("base") && tags.indexOf("base") < tags.indexOf("celo"), id);
  }
  assert.match(llms, /Paid briefing\]\([^)]*\): \$0\.01 over x402 \(USDC on Base first/);
  assert.match(llms, /Paid market brief\]\([^)]*\): \$0\.03 over x402 \(USDC on Base first/);
  const off = llmsTxt("https://example.com", false);
  assert.equal(off.includes("Base"), false);
});
