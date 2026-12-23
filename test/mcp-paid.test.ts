// Paid MCP tools on the hosted /mcp endpoint, exercised with the official MCP
// SDK client over Streamable HTTP and the x402 MCP client (@x402/mcp), all
// in-process with a mock facilitator. No network, no real funds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getAddress } from "viem";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { x402MCPClient } from "@x402/mcp";
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { setTestEnv, mockFacilitator, appFetch, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { USDC, USDT, BUILDER_CODE } = await import("../src/config.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const fakeBriefing = async (city: string) => ({ city, unit: "C", generatedAt: new Date().toISOString(), currentTemp: 8 });
const fakeMarket = async (city: string) => ({ city, station: { icao: "EGLC" }, observed: { high: 12 }, disclaimer: "not financial advice" });

function setup(opts: { market?: (c: string) => Promise<any>; verify?: any } = {}) {
  const { facilitator, calls } = mockFacilitator("eip155:42220", opts.verify);
  // mcpFreeDailyLimit 0: the paid path exactly as before the free MCP tier
  // (the free tier is covered in test/mcp-free-tier.test.ts).
  const app = createApp({ facilitator, briefing: fakeBriefing, marketBrief: opts.market ?? fakeMarket, mcpFreeDailyLimit: 0 });
  const post = (body: unknown) =>
    app.request("http://localhost/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
  return { app, calls, post };
}

async function connect(app: any, account?: ReturnType<typeof privateKeyToAccount>) {
  const mcp = new Client({ name: "test-client", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), { fetch: appFetch(app) }));
  if (!account) return { mcp, paying: null as any };
  const payments = new x402Client((_v: number, accepts: any[]) => accepts.find((a) => a.asset.toLowerCase() === USDT.toLowerCase()) ?? accepts[0]);
  payments.register("eip155:*", new ExactEvmScheme(account as any));
  return { mcp, paying: new x402MCPClient(mcp, payments, { autoPayment: true, onPaymentRequested: async () => true }) };
}

test("a standard MCP client connects over Streamable HTTP and sees free and paid tools", async () => {
  const { app } = setup();
  const { mcp } = await connect(app);
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["get_settlement_status", "get_settlement_alerts", "get_settlement_history", "list_temperature_markets", "get_new_markets", "get_weather", "list_cities", "sample_briefing", "payment_info", "list-cities", "sample-briefing", "payment-info", "get_weather_briefing", "get_market_brief"]);
  const sample = await mcp.callTool({ name: "sample-briefing", arguments: {} });
  assert.equal(JSON.parse((sample.content as any)[0].text).city, "London");
  await mcp.close();
});

test("GET /mcp is declined with 405 (no server-initiated stream)", async () => {
  const { app } = setup();
  const res = await app.request("/mcp");
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST");
});

test("paid tool without payment: x402 PaymentRequired in the tool result, nothing verified or settled", async () => {
  const { post, calls } = setup();
  const res: any = await (await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_market_brief", arguments: { city: "London" } } })).json();
  const r = res.result;
  assert.equal(r.isError, true);
  const pr = r.structuredContent;
  assert.equal(pr.x402Version, 2);
  assert.equal(pr.resource.url, "mcp://tool/get_market_brief");
  assert.deepEqual(pr.accepts.map((a: any) => getAddress(a.asset)), [USDC, USDT]);
  for (const a of pr.accepts) {
    assert.equal(a.amount, "30000");
    assert.equal(a.scheme, "exact");
    assert.equal(a.network, "eip155:42220");
    assert.equal(getAddress(a.payTo), TEST_PAY_TO);
  }
  assert.deepEqual(pr.extensions["builder-code"].info, { a: BUILDER_CODE });
  assert.equal(pr.extensions.bazaar.info.input.type, "mcp");
  assert.equal(pr.extensions.bazaar.info.input.toolName, "get_market_brief");
  assert.deepEqual(JSON.parse(r.content[0].text), pr);
  const brief: any = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_weather_briefing", arguments: { city: "NYC" } } })).json();
  for (const a of brief.result.structuredContent.accepts) assert.equal(a.amount, "10000");
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("unknown city on a paid tool is refused before any payment is requested", async () => {
  const { post, calls } = setup();
  for (const [name, city] of [["get_market_brief", "Boston"], ["get_weather_briefing", "Gotham"], ["get_market_brief", undefined]] as const) {
    const res: any = await (await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: city ? { city } : {} } })).json();
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent, undefined);
    assert.match(res.result.content[0].text, /No payment was requested/);
  }
  assert.equal(calls.verify.length + calls.settle.length, 0);
});

test("x402 MCP client pays $0.03 for get_market_brief: verified, run, settled once, receipt in _meta", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let asked: string | undefined;
  const { app, calls } = setup({ market: async (c) => ((asked = c), fakeMarket(c)) });
  const { paying, mcp } = await connect(app, account);
  const result: any = await paying.callTool("get_market_brief", { city: "london" });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.equal(JSON.parse(result.content[0].text).city, "London");
  assert.equal(asked, "London");
  assert.equal(result.paymentMade, true);
  assert.match(result.paymentResponse.transaction, /^0x[0-9a-f]{64}$/);
  assert.equal(calls.verify.length, 1);
  assert.equal(calls.settle.length, 1);
  const { payload, req } = calls.verify[0];
  assert.equal(payload.payload.authorization.value, "30000");
  assert.equal(getAddress(payload.payload.authorization.from), account.address);
  assert.equal(getAddress(payload.payload.authorization.to), TEST_PAY_TO);
  assert.equal(getAddress(req.asset), USDT);
  await mcp.close();
});

test("x402 MCP client pays $0.01 for get_weather_briefing", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { app, calls } = setup();
  const { paying, mcp } = await connect(app, account);
  const result: any = await paying.callTool("get_weather_briefing", { city: "Tokyo" });
  assert.equal(JSON.parse(result.content[0].text).city, "Tokyo");
  assert.equal(calls.settle.length, 1);
  assert.equal(calls.verify[0].payload.payload.authorization.value, "10000");
  await mcp.close();
});

test("a failing paid tool is not charged", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { app, calls } = setup({ market: async () => { throw new Error("market and observations both unavailable"); } });
  const { paying, mcp } = await connect(app, account);
  const result: any = await paying.callTool("get_market_brief", { city: "NYC" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not charged/);
  assert.equal(calls.verify.length, 1);
  assert.equal(calls.settle.length, 0);
  await mcp.close();
});

test("a payment the facilitator rejects does not run the tool", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let ran = 0;
  const { app, calls } = setup({ market: async (c) => (ran++, fakeMarket(c)), verify: async () => ({ isValid: false, invalidReason: "insufficient_funds" }) });
  const { mcp } = await connect(app, account);
  const payments = new x402Client();
  payments.register("eip155:*", new ExactEvmScheme(account as any));
  const first: any = await mcp.callTool({ name: "get_market_brief", arguments: { city: "NYC" } });
  const payload = await payments.createPaymentPayload(first.structuredContent);
  const second: any = await mcp.callTool({ name: "get_market_brief", arguments: { city: "NYC" }, _meta: { "x402/payment": payload } } as any);
  assert.equal(second.isError, true);
  assert.equal(second.structuredContent.x402Version, 2);
  assert.equal(ran, 0);
  assert.equal(calls.settle.length, 0);
  await mcp.close();
});
