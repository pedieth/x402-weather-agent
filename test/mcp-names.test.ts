// MCP tool names: snake_case names (list_cities, sample_briefing,
// payment_info) next to the original hyphenated ones, which keep working; and
// /stats records which unknown tool names clients try (live 2026-12-19:
// mcp:unknown_tool 9), sanitized and capped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";
setTestEnv("mainnet");
const U = await import("../src/usage.js");
const { createApp, mcpUsageKey } = await import("../src/app.js");
const { MCP_TOOL_ALIASES } = await import("../src/discovery.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

function setup(usage = new U.UsageStats()) {
  const app = createApp({
    facilitator: mockFacilitator("eip155:42220").facilitator,
    usage,
    briefing: async (city: string) => ({ city, unit: "C", currentTemp: 10 }),
    weather: async (q: any) => ({ city: q.city }) as any,
    settlement: async () => ({ report: {}, sources: [], disclaimer: "d" }) as any,
    settlementAll: async () => ({ markets: [] }) as any,
    settlementCityList: async () => ({ cities: [] }) as any,
    settlementHistory: async () => ({ dates: [] }),
  });
  const mcp = (body: any) => app.request("https://example.com/mcp", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<any>);
  return { app, usage, mcp };
}

test("snake_case and hyphenated names are both listed and answer identically", async () => {
  const { mcp } = setup();
  const names = (await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.map((t: any) => t.name);
  for (const [snake, old] of Object.entries(MCP_TOOL_ALIASES)) {
    assert.ok(names.includes(snake), snake);
    assert.ok(names.includes(old), old);
    const a = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: snake, arguments: { city: "Tokyo" } } });
    const b = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: old, arguments: { city: "Tokyo" } } });
    assert.equal(a.error, undefined, snake);
    assert.deepEqual(a, b, `${snake} answers like ${old}`);
  }
  assert.equal(mcpUsageKey({ method: "tools/call", params: { name: "list_cities" } }), "mcp:list_cities");
  assert.equal(mcpUsageKey({ method: "tools/call", params: { name: "list-cities" } }), "mcp:list-cities");
});

test("unknown tool names: sanitized, length-capped, counted, not added to requests", async () => {
  const { mcp, usage } = setup();
  await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "Get_Forecast" } });
  await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_forecast" } });
  await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "<script>alert(1)</script>" + "x".repeat(200) } });
  await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: {} });
  const s: any = await usage.stats();
  assert.equal(s.totals.byRoute["mcp:unknown_tool"], 4);
  assert.equal(s.totals.unknownTools.get_forecast, 2);
  assert.equal(s.totals.unknownTools._empty, 1);
  const odd = Object.keys(s.totals.unknownTools).find((k) => k.startsWith("script"))!;
  assert.ok(odd && odd.length <= 40 && /^[a-z0-9][a-z0-9_.-]*$/.test(odd), odd);
  assert.equal(s.totals.requests, 4, "unknown-name keys are not counted as extra requests");
  assert.equal(s.days[0].unknownTools.get_forecast, 2);
});

test("at most 25 distinct unknown names per process; the rest go to _other", () => {
  const u = new U.UsageCounter(() => Date.parse("2026-12-19T10:00:00Z"), { bootId: "c".repeat(24) });
  for (let i = 0; i < 40; i++) u.record(U.unknownToolKey(`tool_${i}`));
  const names = Object.keys(U.summarize(u.live().totals).unknownTools);
  assert.equal(names.length, 26);
  assert.equal(U.summarize(u.live().totals).unknownTools._other, 15);
});

test("merging boots never grows unknown names past the cap (the saved file stays valid)", () => {
  let file: any = null;
  for (let b = 0; b < 6; b++) {
    const u = new U.UsageCounter(() => Date.parse("2026-12-19T10:00:00Z") + b, { bootId: String(b).repeat(24) });
    for (let i = 0; i < 25; i++) u.record(U.unknownToolKey(`boot${b}_tool${i}`));
    u.record("weather");
    file = U.mergeUsage(file, u.live(), Date.parse("2026-12-19T11:00:00Z") + b);
  }
  const all = U.addBlocks(file.closed, file.current);
  const unknown = Object.keys(all.totals).filter((k) => k.startsWith(U.UNKNOWN_TOOL_PREFIX));
  assert.ok(unknown.length <= U.MAX_UNKNOWN_TOOL_NAMES + 1, String(unknown.length));
  assert.equal(all.totals.weather, 6);
  assert.ok(U.parseUsageFile(JSON.parse(JSON.stringify(file))), "file still parses");
  // Nothing is lost: the counts add up.
  assert.equal(unknown.reduce((a, k) => a + all.totals[k], 0), 6 * 25);
});
