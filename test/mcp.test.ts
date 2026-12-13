// The MCP server: protocol handshake, free and paid tools, wallet and spend
// checks. Offline: the seller runs in-process with a mock facilitator.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getAddress } from "viem";
import { setTestEnv, mockFacilitator, appFetch, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { createMcpServer, TOOLS } = await import("../src/mcp.js");
const { CITIES } = await import("../src/briefing.js");
const { USDC, USDT } = await import("../src/config.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const fakeBriefing = async (city: string) => ({ city, unit: "F", generatedAt: new Date().toISOString(), currentTemp: 70, todayMax: 75, todayMin: 60 });

function setup(opts: { balances?: Record<string, bigint>; withKey?: boolean; maxUsd?: string; briefing?: (city: string) => Promise<any> } = {}) {
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: opts.briefing ?? fakeBriefing });
  const account = opts.withKey === false ? null : privateKeyToAccount(generatePrivateKey());
  const server = createMcpServer({
    baseUrl: "http://localhost",
    fetch: appFetch(app),
    account,
    maxUsd: opts.maxUsd,
    balances: async () => opts.balances ?? {},
  });
  const call = (name: string, args: any = {}) => server.handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
  return { server, calls, account, call };
}

test("handshake: initialize, tools/list, ping, unknown methods and notifications", async () => {
  const { server } = setup();
  const init = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(init.result.serverInfo.name, "x402-weather-agent");
  assert.equal(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ["list_cities", "get_weather_briefing"]);
  assert.deepEqual((await server.handle({ jsonrpc: "2.0", id: 3, method: "ping" })).result, {});
  assert.equal((await server.handle({ jsonrpc: "2.0", id: 4, method: "resources/list" })).error.code, -32601);
});

test("the city list in the tool schema matches the service", () => {
  assert.deepEqual((TOOLS[1].inputSchema as any).properties.city.enum, Object.keys(CITIES));
});

test("list_cities is free and works without a wallet", async () => {
  const { call, calls } = setup({ withKey: false });
  const res = await call("list_cities");
  const info = JSON.parse(res.result.content[0].text);
  assert.deepEqual(info.cities, Object.keys(CITIES));
  assert.equal(info.network, "eip155:42220");
  assert.equal(info.payTo, TEST_PAY_TO);
  assert.equal(calls.verify.length, 0);
});

test("get_weather_briefing pays with the stablecoin the wallet holds and returns the settlement", async () => {
  for (const [held, asset] of [[USDT, USDT], [USDC, USDC]] as const) {
    const { call, calls, account } = setup({ balances: { [held.toLowerCase()]: 50_000n } });
    const res = await call("get_weather_briefing", { city: "miami" });
    assert.equal(res.result.isError, undefined, res.result.content[0].text);
    const out = JSON.parse(res.result.content[0].text);
    assert.equal(out.briefing.city, "Miami");
    assert.equal(out.delivery.status, "ok");
    assert.match(out.payment.transaction, /^0x[0-9a-f]{64}$/);
    assert.match(out.payment.explorer, /^https:\/\/celoscan\.io\/tx\//);
    assert.equal(calls.settle.length, 1);
    const { payload, req } = calls.verify[0];
    assert.equal(getAddress(req.asset), asset);
    assert.equal(getAddress(payload.payload.authorization.from), account!.address);
    assert.equal(payload.payload.authorization.value, "10000");
  }
});

test("no wallet, unknown city, or a price above the cap: nothing is signed or settled", async () => {
  const noKey = setup({ withKey: false });
  const r1 = await noKey.call("get_weather_briefing", { city: "NYC" });
  assert.equal(r1.result.isError, true);
  assert.match(r1.result.content[0].text, /BUYER_PRIVATE_KEY/);

  const unknown = setup();
  const r2 = await unknown.call("get_weather_briefing", { city: "Atlantis" });
  assert.equal(r2.result.isError, true);
  assert.equal(unknown.calls.verify.length, 0);

  const capped = setup({ maxUsd: "0.005" });
  const r3 = await capped.call("get_weather_briefing", { city: "NYC" });
  assert.equal(r3.result.isError, true);
  assert.equal(capped.calls.verify.length + capped.calls.settle.length, 0);
});

test("stdio: the server answers line-delimited JSON-RPC and keeps logs off stdout", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "src/mcp.ts"], { env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  const deadline = Date.now() + 30_000;
  while (out.trim().split("\n").filter(Boolean).length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  child.kill();
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].result.serverInfo.name, "x402-weather-agent");
  assert.equal(lines[1].result.tools.length, 2);
});

test("get_weather_briefing checks the delivery: wrong city or stale data is flagged, the payment is still reported", async () => {
  const cases: [string, (city: string) => Promise<any>, RegExp][] = [
    ["wrong city", async () => ({ ...(await fakeBriefing("Boston")) }), /asked for NYC, got Boston/],
    ["stale", async (city) => ({ ...(await fakeBriefing(city)), generatedAt: new Date(Date.now() - 4 * 3600_000).toISOString() }), /older than 3 hours/],
    ["no timestamp", async (city) => ({ city, unit: "F", currentTemp: 70 }), /no generatedAt/],
  ];
  for (const [name, briefing, why] of cases) {
    const { call, calls } = setup({ balances: { [USDT.toLowerCase()]: 50_000n }, briefing });
    const res = await call("get_weather_briefing", { city: "NYC" });
    assert.equal(res.result.isError, true, name);
    const out = JSON.parse(res.result.content[0].text);
    assert.equal(out.delivery.status, "failed", name);
    assert.match(out.delivery.reason, why, name);
    assert.match(out.payment.transaction, /^0x[0-9a-f]{64}$/, name);
    assert.equal(calls.settle.length, 1, name);
  }
});
