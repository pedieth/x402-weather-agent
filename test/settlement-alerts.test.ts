// Free settlement alerts: GET /settlement/alerts and MCP get_settlement_alerts.
// Stateless events derived from the settlement reports, each with the time it
// happened. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";

setTestEnv("mainnet");
const S = await import("../src/settlement.js");
const A = await import("../src/settlement-alerts.js");
const { createApp } = await import("../src/app.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const LADDER: [string, number][] = [["9°C or below", 0.01], ["10°C", 0.04], ["11°C", 0.6], ["12°C", 0.3], ["13°C or higher", 0.05]];
const londonEvent = {
  slug: "highest-temperature-in-london-on-december-19-2026",
  title: "Highest temperature in London on December 19?",
  closed: false,
  active: true,
  resolutionSource: "https://aviationweather.gov/api/data/metar?ids=EGLC&format=raw&hours=30",
  description: "This market resolves on London City Airport (EGLC).",
  markets: LADDER.map(([label, p]) => ({ groupItemTitle: label, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(p), String(1 - p)]), active: true, closed: false })),
};
const T = (hhmm: string) => Date.parse(`2026-12-19T${hhmm}:00Z`);
// 9.0 C at 08:00, 10.4 C at 10:00 (rounds to 10), 11.5 C at 12:00 (rounds to
// 12, 0.1 C from the boundary down to 11).
const readings = [
  { at: T("08:00"), tenthsC: 90, fromRemark: true },
  { at: T("10:00"), tenthsC: 104, fromRemark: true },
  { at: T("12:00"), tenthsC: 115, fromRemark: true },
];
function reportAt(now: number) {
  const d = S.describeEvent(londonEvent)!;
  return S.settlementReport(d, S.stationInfo(d)!, { source: "aviationweather.gov METAR for EGLC", readings: readings.filter((r) => r.at <= now), fetchedAt: now }, now);
}

test("dead brackets carry deadAt: the first reading above them", () => {
  const r = reportAt(T("12:30"));
  const by = Object.fromEntries(r.brackets.map((b) => [b.label, b]));
  assert.equal(by["9°C or below"].status, "dead");
  assert.equal(by["9°C or below"].deadAt, new Date(T("10:00")).toISOString());
  assert.equal(by["10°C"].deadAt, new Date(T("12:00")).toISOString());
  assert.equal(by["11°C"].deadAt, new Date(T("12:00")).toISOString());
  assert.equal(by["12°C"].status, "contains_observed_max");
  assert.equal(by["12°C"].deadAt, undefined);
});

test("alerts: ruled-out brackets (favourite flagged), rounding edge; filtered by since; newest first; stable ids", () => {
  const now = T("12:30");
  const all = A.alertsFrom([reportAt(now)], T("07:00"), now);
  const types = all.map((e) => `${e.type}${e.bracket ? ":" + e.bracket : ""}`);
  assert.ok(types.includes("bracket_ruled_out:9°C or below"));
  assert.ok(types.includes("bracket_ruled_out:10°C"));
  assert.ok(types.includes("favourite_ruled_out:11°C"), types.join(","));
  assert.ok(types.includes("rounding_edge"));
  for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].at >= all[i].at, "newest first");
  // Since 11:00: the 10:00 event is gone.
  const recent = A.alertsFrom([reportAt(now)], T("11:00"), now);
  assert.ok(!recent.some((e) => e.bracket === "9°C or below"));
  assert.ok(recent.some((e) => e.bracket === "10°C"));
  // Same events, same ids, on a later call.
  const again = A.alertsFrom([reportAt(T("12:40"))], T("11:00"), T("12:40"));
  assert.deepEqual(again.map((e) => e.id).sort(), recent.map((e) => e.id).sort());
  assert.ok(all.every((e) => e.marketId === londonEvent.slug && e.unit === "C" && e.observed?.maxMarketValue === 12));
});

test("alerts: stale reports and the last hour of the local day", () => {
  // 15:00: last report 12:00, 180 minutes old -> stale since 13:15.
  const r = reportAt(T("15:00"));
  const stale = A.alertsFrom([r], T("13:00"), T("15:00")).find((e) => e.type === "stale_observations")!;
  assert.equal(stale.at, new Date(T("13:15")).toISOString());
  const late = reportAt(T("23:30"));
  const e = A.alertsFrom([late], T("22:00"), T("23:30")).find((x) => x.type === "late_in_day")!;
  assert.equal(e.at, new Date(T("23:00")).toISOString());
});

test("alertsWindow: default one hour, clamp at 36 hours, bad or future since rejected", () => {
  const now = T("12:00");
  assert.deepEqual(A.alertsWindow(undefined, now), { from: now - 3600_000, clamped: false });
  assert.deepEqual(A.alertsWindow(new Date(now - 5 * 3600_000).toISOString(), now), { from: now - 5 * 3600_000, clamped: false });
  assert.deepEqual(A.alertsWindow("2026-12-01T00:00:00Z", now), { from: now - 36 * 3600_000, clamped: true });
  assert.throws(() => A.alertsWindow("yesterday-ish", now), A.AlertsInputError);
  assert.throws(() => A.alertsWindow("2027-01-01T00:00:00Z", now), /future/);
  assert.throws(() => A.alertsWindow("x".repeat(100), now), A.AlertsInputError);
});

function app(now: number) {
  return createApp({
    facilitator: mockFacilitator("eip155:42220").facilitator,
    briefing: async (city: string) => ({ city }),
    weather: async () => ({}) as any,
    settlement: async () => ({}) as any,
    settlementAll: async () => ({ markets: [reportAt(now)] }) as any,
    settlementCityList: async () => ({ cities: [] }) as any,
    settlementHistory: async () => ({}),
    now: () => now,
  });
}

test("GET /settlement/alerts and MCP get_settlement_alerts answer free; 400 on a bad since; listed in discovery", async () => {
  const now = T("12:30");
  const a = app(now);
  const res = await a.request(`/settlement/alerts?since=${encodeURIComponent(new Date(T("11:00")).toISOString())}`);
  assert.equal(res.status, 200);
  const body: any = await res.json();
  assert.equal(body.until, new Date(now).toISOString());
  assert.equal(body.count, body.events.length);
  assert.ok(body.events.some((e: any) => e.type === "favourite_ruled_out"));
  assert.match(body.disclaimer, /Not financial advice/i);
  assert.equal((await a.request("/settlement/alerts?since=nope")).status, 400);
  const mcp: any = await (await a.request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_settlement_alerts", arguments: { since: new Date(T("11:00")).toISOString() } } }) })).json();
  assert.deepEqual(JSON.parse(mcp.result.content[0].text).events, body.events);
  const info: any = await (await a.request("/")).json();
  assert.ok(Object.keys(info.routes).some((k) => k.startsWith("GET /settlement/alerts")));
  const llms = await (await a.request("/llms.txt")).text();
  assert.match(llms, /settlement\/alerts/);
  const spec: any = await (await a.request("/openapi.json")).json();
  assert.ok(spec.paths["/settlement/alerts"]);
  const card: any = await (await a.request("/.well-known/agent-card.json")).json();
  assert.ok(card.endpoints.settlementAlerts);
  const x402: any = await (await a.request("/.well-known/x402")).json();
  assert.ok(x402.freeResources.some((r: any) => r.resource.includes("/settlement/alerts")));
  const tools: any = await (await a.request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })).json();
  assert.ok(tools.result.tools.some((t: any) => t.name === "get_settlement_alerts"));
});
