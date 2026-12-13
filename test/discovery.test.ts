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
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ["list-cities", "sample-briefing", "payment-info", "get_weather_briefing", "get_market_brief"]);
  const call: any = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "payment-info", arguments: { city: "Tokyo" } } })).json();
  assert.match(call.result.content[0].text, /briefing\?city=Tokyo/);
  const bad: any = await (await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "briefing", arguments: {} } })).json();
  assert.ok(bad.error);
});
