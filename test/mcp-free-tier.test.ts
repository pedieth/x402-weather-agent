// Free MCP tier: get_weather_briefing and get_market_brief answer free over
// /mcp up to a per-client daily limit, then fall back to the unchanged x402
// PaymentRequired. A call with a payment still takes the paid path, and the
// HTTP x402 routes are untouched. In-process, mock facilitator, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { setTestEnv, mockFacilitator } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { FreeQuota, mcpFreeDailyLimit, paidMcpTools, PAID_TOOL_DESCRIPTIONS, DEFAULT_MCP_FREE_DAILY_LIMIT } = await import("../src/mcp-paid.js");
const { llmsTxt } = await import("../src/discovery.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const fakeBriefing = async (city: string) => ({ city, unit: "C", generatedAt: new Date().toISOString(), currentTemp: 8 });
const fakeMarket = async (city: string) => ({ city, station: { icao: "EGLC" }, observed: { high: 12 }, disclaimer: "not financial advice" });

function setup(opts: { limit?: number; market?: (c: string) => Promise<any>; now?: () => number } = {}) {
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing, marketBrief: opts.market ?? fakeMarket, ...(opts.limit !== undefined ? { mcpFreeDailyLimit: opts.limit } : {}), ...(opts.now ? { now: opts.now } : {}) });
  const post = async (body: unknown, ip = "203.0.113.7") =>
    (await app.request("http://localhost/mcp", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) })).json() as Promise<any>;
  const call = (name: string, args: unknown, ip?: string, meta?: unknown) => post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }, ip);
  return { app, calls, post, call };
}

test("default limit is 50 a day; env parsing falls back safely", () => {
  assert.equal(DEFAULT_MCP_FREE_DAILY_LIMIT, 50);
  assert.equal(mcpFreeDailyLimit(undefined), 50);
  assert.equal(mcpFreeDailyLimit(""), 50);
  assert.equal(mcpFreeDailyLimit("0"), 0);
  assert.equal(mcpFreeDailyLimit("120"), 120);
  assert.equal(mcpFreeDailyLimit("-3"), 50);
  assert.equal(mcpFreeDailyLimit("abc"), 50);
});

test("get_weather_briefing and get_market_brief are free over MCP, nothing verified or settled", async () => {
  const { call, calls } = setup({ limit: 50 });
  const b = await call("get_weather_briefing", { city: "Tokyo" });
  assert.equal(b.result.isError, undefined);
  const bj = JSON.parse(b.result.content[0].text);
  assert.equal(bj.city, "Tokyo");
  assert.equal(bj.currentTemp, 8);
  assert.equal(bj.freeTier.via, "MCP");
  assert.equal(bj.freeTier.dailyLimit, 50);
  assert.equal(bj.freeTier.remainingToday, 49);
  assert.match(bj.freeTier.note, /GET \/briefing \(\$0\.01\)/);
  const m = await call("get_market_brief", { city: "london" });
  const mj = JSON.parse(m.result.content[0].text);
  assert.equal(mj.city, "London");
  assert.equal(mj.disclaimer, "not financial advice");
  assert.equal(mj.freeTier.remainingToday, 48, "one shared budget across both tools");
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("after the daily free calls: the same x402 PaymentRequired as before, plus a note; other clients unaffected", async () => {
  const { call, calls } = setup({ limit: 2 });
  for (let i = 0; i < 2; i++) assert.equal((await call("get_market_brief", { city: "NYC" })).result.isError, undefined);
  const r = (await call("get_market_brief", { city: "NYC" })).result;
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.x402Version, 2);
  assert.equal(r.structuredContent.resource.url, "mcp://tool/get_market_brief");
  for (const a of r.structuredContent.accepts) assert.equal(a.amount, "30000");
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent, "the PaymentRequired stays the first content item");
  assert.match(r.content[1].text, /free MCP calls for today are used up/);
  // Another client still has its own free calls.
  const other = await call("get_weather_briefing", { city: "Paris" }, "198.51.100.9");
  assert.equal(JSON.parse(other.result.content[0].text).freeTier.remainingToday, 1);
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("the free count resets at the next UTC day", async () => {
  let t = Date.parse("2026-12-23T23:59:00Z");
  const { call } = setup({ limit: 1, now: () => t });
  assert.equal((await call("get_weather_briefing", { city: "Oslo" })).result.isError, undefined);
  assert.equal((await call("get_weather_briefing", { city: "Oslo" })).result.isError, true);
  t = Date.parse("2026-12-24T00:01:00Z");
  const r = (await call("get_weather_briefing", { city: "Oslo" })).result;
  assert.equal(r.isError, undefined);
  assert.equal(JSON.parse(r.content[0].text).freeTier.resetsAt, "2026-12-25T00:00:00.000Z");
});

test("a failing free call is not counted and says nothing was charged", async () => {
  let fail = true;
  const { call } = setup({ limit: 1, market: async (c) => { if (fail) throw new Error("upstream down"); return fakeMarket(c); } });
  const r = (await call("get_market_brief", { city: "NYC" })).result;
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent, undefined);
  assert.match(r.content[0].text, /Nothing was charged/);
  fail = false;
  assert.equal((await call("get_market_brief", { city: "NYC" })).result.isError, undefined, "the failed call gave its free call back");
});

test("unknown cities are still refused before anything, free or paid", async () => {
  const { call } = setup({ limit: 5 });
  for (const [name, city] of [["get_market_brief", "Boston"], ["get_weather_briefing", "Gotham"]] as const) {
    const r = (await call(name, { city })).result;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /No payment was requested/);
  }
});

test("a call that carries a payment takes the paid path even with free calls left", async () => {
  const { call, calls } = setup({ limit: 0 });
  const first = (await call("get_weather_briefing", { city: "NYC" })).result;
  const account = privateKeyToAccount(generatePrivateKey());
  const payments = new x402Client();
  payments.register("eip155:*", new ExactEvmScheme(account as any));
  const payload = await payments.createPaymentPayload(first.structuredContent);
  const { call: callFree, calls: calls2 } = setup({ limit: 50 });
  const paid = (await callFree("get_weather_briefing", { city: "NYC" }, undefined, { "x402/payment": payload })).result;
  assert.equal(JSON.parse(paid.content[0].text).city, "NYC");
  assert.equal(JSON.parse(paid.content[0].text).freeTier, undefined);
  assert.equal(calls2.verify.length, 1);
  assert.equal(calls2.settle.length, 1);
  assert.equal(calls.settle.length, 0);
});

test("limit 0 keeps the tools paid only, with the original descriptions", async () => {
  const { call, post } = setup({ limit: 0 });
  const r = (await call("get_weather_briefing", { city: "NYC" })).result;
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.x402Version, 2);
  assert.equal(r.content.length, 1);
  const list = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const brief = list.result.tools.find((t: any) => t.name === "get_weather_briefing");
  assert.equal(brief.description, PAID_TOOL_DESCRIPTIONS.get_weather_briefing);
});

test("tools/list, initialize and llms.txt say free via MCP; HTTP x402 routes unchanged", async () => {
  const { app, post } = setup({ limit: 50 });
  const list = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  for (const name of ["get_weather_briefing", "get_market_brief"]) {
    const t = list.result.tools.find((x: any) => x.name === name);
    assert.match(t.description, /^Free via MCP: up to 50 calls a day per client/);
    assert.match(t.title, /free via MCP/);
  }
  assert.deepEqual(paidMcpTools(50).map((t) => t.name), ["get_weather_briefing", "get_market_brief"]);
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.match(init.result.instructions, /Free via MCP, up to 50 calls a day per client/);
  assert.match(llmsTxt("https://x.example"), /free via MCP/i);
  // HTTP x402 routes still answer 402 with no payment.
  for (const path of ["/briefing?city=NYC", "/market-brief?city=NYC"]) assert.equal((await app.request(path)).status, 402, path);
  const info: any = await (await app.request("/?format=json")).json();
  assert.match(info.routes["POST /mcp"], /free via MCP for up to 50 calls a day per client/);
});

test("MCP resources: agent-tools://ownership lists and reads the Agent Tools proof; tools still work", async () => {
  const { post, call } = setup({ limit: 50 });
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.deepEqual(init.result.capabilities, { tools: {}, resources: {} });
  assert.equal(init.result.serverInfo.version, "1.3.0");
  const list = await post({ jsonrpc: "2.0", id: 2, method: "resources/list" });
  assert.deepEqual(list.result.resources.map((r: any) => r.uri), ["agent-tools://ownership"]);
  const prev = process.env.AGENT_TOOLS_MCP_VERIFY;
  delete process.env.AGENT_TOOLS_MCP_VERIFY;
  const read = await post({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "agent-tools://ownership" } });
  assert.equal(read.result.contents[0].uri, "agent-tools://ownership");
  assert.equal(read.result.contents[0].mimeType, "application/json");
  assert.deepEqual(JSON.parse(read.result.contents[0].text), { agentToolsVerify: "atc_PdJFUtvkIodammeABXML8zdIHy92Oy5f" });
  process.env.AGENT_TOOLS_MCP_VERIFY = "atc_override123";
  const over = await post({ jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "agent-tools://ownership" } });
  assert.equal(JSON.parse(over.result.contents[0].text).agentToolsVerify, "atc_override123");
  if (prev === undefined) delete process.env.AGENT_TOOLS_MCP_VERIFY;
  else process.env.AGENT_TOOLS_MCP_VERIFY = prev;
  const missing = await post({ jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "agent-tools://nope" } });
  assert.equal(missing.error.code, -32002);
  const tpl = await post({ jsonrpc: "2.0", id: 6, method: "resources/templates/list" });
  assert.deepEqual(tpl.result.resourceTemplates, []);
  assert.equal((await call("get_weather_briefing", { city: "Lima" })).result.isError, undefined);
});
