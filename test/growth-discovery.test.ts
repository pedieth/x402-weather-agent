// Discovery and conversion: MCP server card, llms.txt quick start, one-click
// MCP install links on the landing page, Link header on 402 answers, and tool
// descriptions that tell an agent which of two similar tools to call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";
setTestEnv("mainnet");
delete process.env.PUBLIC_BASE_URL;
const { createApp } = await import("../src/app.js");
const { mcpServerCard, llmsTxt, MCP_TOOLS } = await import("../src/discovery.js");
const { paidMcpTools } = await import("../src/mcp-paid.js");
const { cursorInstallUrl, vscodeInstallUrl } = await import("../src/landing.js");
const { REF_TAGS } = await import("../src/attribution.js");

const { facilitator } = mockFacilitator("eip155:42220");
const app = createApp({ facilitator, briefing: async (city: string) => ({ city, unit: "C", currentTemp: 10 }) });
const get = (path: string, headers: Record<string, string> = {}) => app.request(`https://example.com${path}`, { headers });

test("MCP server card is served at both well-known paths, free, with the endpoint and every canonical tool", async () => {
  for (const p of ["/.well-known/mcp/server-card.json", "/.well-known/mcp.json"]) {
    const res = await get(p);
    assert.equal(res.status, 200, p);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    const card: any = await res.json();
    assert.equal(card.serverInfo.name, "io.github.pedieth/x402-weather-agent");
    assert.equal(card.transport.type, "streamable-http");
    assert.equal(card.transport.endpoint, "https://example.com/mcp");
    assert.equal(card.authentication.required, false);
    const names = card.tools.map((t: any) => t.name);
    for (const n of ["get_settlement_status", "get_weather", "list_temperature_markets", "get_weather_briefing", "get_market_brief"]) assert.ok(names.includes(n), n);
    assert.ok(!names.some((n: string) => n.includes("-")), "no deprecated hyphenated aliases in the card");
    assert.equal(new Set(names).size, names.length, "no duplicates");
    assert.ok(!JSON.stringify(card).match(/0x[0-9a-fA-F]{64}/), "no keys or hashes leak");
  }
});

test("server card works with no paid tools too", () => {
  const card: any = mcpServerCard("https://x.test", [], 0);
  assert.equal(card.payments.freeCallsPerDay, 0);
  assert.ok(card.tools.length >= 6);
});

test("llms.txt opens with a quick start: MCP connect, free curl, pay per call", async () => {
  const txt = await (await get("/llms.txt")).text();
  const qs = txt.indexOf("## Quick start");
  assert.ok(qs > 0 && qs < txt.indexOf("## Free"), "quick start comes before the route list");
  assert.match(txt, /claude mcp add --transport http x402-weather https:\/\/example\.com\/mcp\?ref=llms/);
  assert.match(txt, /\/\.well-known\/mcp\/server-card\.json/);
  assert.match(txt, /curl -i "https:\/\/example\.com\/briefing\?city=NYC"/);
  // The rest of llms.txt is unchanged in shape.
  for (const h of ["## Free (no payment", "## Paid (x402)", "## Notes", "## Source"]) assert.ok(txt.includes(h), h);
  assert.ok(llmsTxt("https://a.test", false).includes("## Quick start"));
});

test("landing page has one-click Cursor and VS Code installs with their own ref tags", async () => {
  const html = await (await get("/", { accept: "text/html" })).text();
  assert.ok(html.includes("Add to Cursor") && html.includes("Add to VS Code"));
  assert.ok(html.includes("claude mcp add --transport http x402-weather https://example.com/mcp?ref=landing"));
  const cursor = new URL(cursorInstallUrl("https://example.com"));
  assert.equal(cursor.host, "cursor.com");
  assert.deepEqual(JSON.parse(Buffer.from(cursor.searchParams.get("config")!, "base64").toString()), { url: "https://example.com/mcp?ref=cursor" });
  const vs = new URL(vscodeInstallUrl("https://example.com"));
  assert.deepEqual(JSON.parse(vs.searchParams.get("config")!), { type: "http", url: "https://example.com/mcp?ref=vscode" });
  for (const t of ["llms", "landing", "cursor", "vscode"]) assert.ok((REF_TAGS as readonly string[]).includes(t), t);
});

test("402 answers carry a Link header to the free sample and docs; body and PAYMENT-REQUIRED unchanged", async () => {
  const res = await get("/briefing?city=NYC");
  assert.equal(res.status, 402);
  assert.ok(res.headers.get("payment-required"));
  const link = res.headers.get("link") ?? "";
  assert.match(link, /<https:\/\/example\.com\/sample>; rel="example"/);
  assert.match(link, /<https:\/\/example\.com\/llms\.txt>; rel="describedby"/);
  const body: any = await res.json();
  assert.equal(body.x402Version, 2);
  assert.ok(Array.isArray(body.accepts) && body.accepts.length > 0);
});

test("tool descriptions say which of two similar tools to call", () => {
  const free = Object.fromEntries((MCP_TOOLS as any[]).map((t) => [t.name, t.description]));
  assert.match(free.get_settlement_status, /use get_market_brief/);
  assert.match(free.get_weather, /use this by default/);
  const paid = Object.fromEntries(paidMcpTools(50).map((t) => [t.name, t.description]));
  assert.match(paid.get_weather_briefing, /get_weather/);
  assert.match(paid.get_market_brief, /get_settlement_status/);
});
