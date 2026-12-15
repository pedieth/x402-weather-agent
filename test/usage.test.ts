// Free-route usage counter (src/usage.ts), GET /stats, and the snapshot step
// of the scoreboard job (src/scoreboard-job.ts). No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTestEnv, mockFacilitator, appFetch } from "./helpers.js";
setTestEnv("mainnet");
const U = await import("../src/usage.js");
const { createApp, mcpUsageKey, settlementUsageKey } = await import("../src/app.js");
const { snapshotUsage } = await import("../src/scoreboard-job.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const T0 = Date.parse("2026-12-15T10:00:00Z");
const clock = (start = T0) => {
  let t = start;
  return { now: () => t, set: (x: number) => (t = x), add: (ms: number) => (t += ms) };
};

test("counter: totals and per-day counts per key; distinct clients per UTC day from salted hashes; no address kept", () => {
  const c = clock();
  const u = new U.UsageCounter(c.now, { bootId: "a".repeat(24) });
  u.record("weather", "203.0.113.7");
  u.record("weather", "203.0.113.7");
  u.record("settlement/today", "198.51.100.1");
  u.record("429:weather", "203.0.113.7");
  u.record("Bad Key!", "1.1.1.1"); // ignored
  let live = u.live();
  assert.deepEqual(live.totals, { "429:weather": 1, "settlement/today": 1, weather: 2 });
  assert.deepEqual(live.days["2026-12-15"], { requests: { "429:weather": 1, "settlement/today": 1, weather: 2 }, uniqueClients: 2 });
  assert.ok(!JSON.stringify(live).includes("203.0.113.7") && !JSON.stringify(live).includes("198.51.100"), "no address in the counters");
  // Next UTC day: a new salt and a new set; yesterday keeps its count.
  c.set(Date.parse("2026-12-16T00:00:01Z"));
  u.record("weather", "203.0.113.7");
  live = u.live();
  assert.equal(live.days["2026-12-15"].uniqueClients, 2);
  assert.equal(live.days["2026-12-16"].uniqueClients, 1);
  assert.equal(live.totals.weather, 3);
  // No client: counted, not as a distinct client.
  u.record("sample");
  assert.equal(u.live().days["2026-12-16"].uniqueClients, 1);
  assert.equal(u.live().bootId, "a".repeat(24));
  assert.equal(u.live().bootedAt, new Date(T0).toISOString());
});

test("counter: distinct clients capped per day; days kept bounded", () => {
  const c = clock();
  const u = new U.UsageCounter(c.now, { maxUniques: 3 });
  for (let i = 0; i < 10; i++) u.record("weather", `10.0.0.${i}`);
  assert.equal(u.live().days["2026-12-15"].uniqueClients, 3);
  assert.equal(u.live().totals.weather, 10);
  for (let d = 0; d < 120; d++) {
    c.add(86400_000);
    u.record("weather", "x");
  }
  assert.equal(Object.keys(u.live().days).length, U.USAGE_KEEP_DAYS);
});

const live = (bootId: string, n: number, day = "2026-12-15", bootedAt = "2026-12-15T08:00:00.000Z") => ({ bootId, bootedAt, totals: { weather: n }, days: { [day]: { requests: { weather: n }, uniqueClients: 1 } } });

test("mergeUsage: same boot never double-counts, a new boot closes the old one, since is the first boot", () => {
  const A = "a".repeat(24);
  const B = "b".repeat(24);
  const f1 = U.mergeUsage(null, live(A, 5), T0);
  assert.equal(f1.since, "2026-12-15T08:00:00.000Z");
  assert.deepEqual(f1.closed, { totals: {}, days: {} });
  const f2 = U.mergeUsage(f1, live(A, 9), T0 + 1);
  assert.equal(f2.current!.totals.weather, 9, "same boot read twice: replaced, not added");
  assert.deepEqual(f2.closed.totals, {});
  const f3 = U.mergeUsage(f2, live(B, 2, "2026-12-16", "2026-12-16T01:00:00.000Z"), T0 + 2);
  assert.equal(f3.closed.totals.weather, 9);
  assert.equal(f3.current!.bootId, B);
  assert.equal(f3.since, "2026-12-15T08:00:00.000Z");
  // The file's whole view: closed + current.
  const all = U.addBlocks(f3.closed, f3.current!);
  assert.equal(all.totals.weather, 11);
  assert.equal(all.days["2026-12-15"].requests.weather, 9);
  assert.equal(all.days["2026-12-16"].requests.weather, 2);
  // A stale reading of the same boot cannot lower a counter.
  const f4 = U.mergeUsage(f3, live(B, 1, "2026-12-16", "2026-12-16T01:00:00.000Z"), T0 + 3);
  assert.equal(f4.current!.totals.weather, 2);
  // What a booted process adds on top of: everything except its own boot.
  assert.equal(U.persistedBase(f3, B).totals.weather, 9);
  assert.equal(U.persistedBase(f3, "c".repeat(24)).totals.weather, 11);
  assert.deepEqual(U.persistedBase(null, B), { totals: {}, days: {} });
  // Round trip through the validator.
  assert.deepEqual(U.parseUsageFile(JSON.parse(JSON.stringify(f3))), f3);
});

test("validation: malformed counters and files are rejected whole", () => {
  const good = live("a".repeat(24), 1);
  assert.ok(U.parseLive(good));
  assert.equal(U.parseLive({ ...good, bootId: "nothex" }), undefined);
  assert.equal(U.parseLive({ ...good, bootedAt: "yesterday" }), undefined);
  assert.equal(U.parseLive({ ...good, totals: { weather: -1 } }), undefined);
  assert.equal(U.parseLive({ ...good, totals: { weather: 1.5 } }), undefined);
  assert.equal(U.parseLive({ ...good, totals: { "<script>": 1 } }), undefined);
  assert.equal(U.parseLive({ ...good, days: { "15-12-2026": { requests: {}, uniqueClients: 0 } } }), undefined);
  assert.equal(U.parseLive({ ...good, days: [] }), undefined);
  assert.equal(U.parseLive(null), undefined);
  assert.equal(U.parseUsageFile({ version: 2 }), undefined);
  const f = U.mergeUsage(null, good, T0);
  assert.equal(U.parseUsageFile({ ...f, current: { ...f.current, bootId: "x" } }), undefined);
  assert.ok(U.parseUsageFile({ ...f, current: null }));
});

test("UsageStats: memory mode, then saved totals + since boot; a failed read retries after 5 minutes", async () => {
  const c = clock();
  const mem = new U.UsageStats({ now: c.now });
  mem.record("weather", "1.2.3.4");
  mem.record("429:settlement", "1.2.3.4");
  const s1: any = await mem.stats();
  assert.equal(s1.persistence.mode, "memory");
  assert.equal(s1.totals.requests, 1);
  assert.deepEqual(s1.totals.rateLimited, { settlement: 1 });
  assert.equal(s1.days[0].uniqueClients, 1);
  assert.match(s1.privacy, /No IP addresses are stored/);

  const saved = U.mergeUsage(null, live("e".repeat(24), 40, "2026-12-14", "2026-12-14T00:00:00.000Z"), T0 - 3600_000);
  let attempts = 0;
  let fail = true;
  const st = new U.UsageStats({ now: c.now, load: async () => { attempts++; if (fail) throw new Error("raw down"); return saved; } });
  st.record("weather", "9.9.9.9");
  const err = console.error;
  console.error = () => {};
  const a: any = await st.stats();
  console.error = err;
  assert.equal(a.persistence.loaded, false);
  assert.equal(a.totals.requests, 1);
  fail = false;
  c.add(60_000);
  await st.stats();
  assert.equal(attempts, 1, "no retry within 5 minutes");
  c.add(5 * 60_000);
  const b: any = await st.stats();
  assert.equal(attempts, 2);
  assert.equal(b.persistence.loaded, true);
  assert.equal(b.totals.byRoute.weather, 41);
  assert.equal(b.sinceBoot.byRoute.weather, 1);
  assert.equal(b.since, "2026-12-14T00:00:00.000Z");
  assert.equal(b.persistence.lastSnapshotAt, saved.updatedAt);
  assert.deepEqual(b.days.map((d: any) => d.date), ["2026-12-15", "2026-12-14"]);
  // Cached for 30 s.
  st.record("weather", "9.9.9.9");
  assert.equal(((await st.stats()) as any).totals.byRoute.weather, 41);
  c.add(31_000);
  assert.equal(((await st.stats()) as any).totals.byRoute.weather, 42);
  // No file yet (404): loaded, totals = since boot.
  const none = new U.UsageStats({ now: c.now, load: async () => null });
  none.record("weather");
  const n: any = await none.stats();
  assert.equal(n.persistence.loaded, true);
  assert.equal(n.totals.requests, 1);
});

test("httpUsageLoader: 404 = no file, other errors and malformed files throw", async () => {
  const saved = U.mergeUsage(null, live("e".repeat(24), 4), T0);
  assert.equal(await U.httpUsageLoader("https://raw.test/u.json", (async () => new Response("404: Not Found", { status: 404 })) as any)(), null);
  assert.deepEqual(await U.httpUsageLoader("https://raw.test/u.json", (async () => Response.json(saved)) as any)(), saved);
  await assert.rejects(U.httpUsageLoader("https://raw.test/u.json", (async () => new Response("x", { status: 500 })) as any)(), /500/);
  await assert.rejects(U.httpUsageLoader("https://raw.test/u.json", (async () => Response.json({ version: 1 })) as any)(), /malformed/);
});

test("mcpUsageKey and settlementUsageKey only produce known keys", () => {
  assert.equal(mcpUsageKey({ method: "tools/call", params: { name: "get_settlement_status" } }), "mcp:get_settlement_status");
  assert.equal(mcpUsageKey({ method: "tools/call", params: { name: "get_weather_briefing" } }), "mcp:get_weather_briefing");
  assert.equal(mcpUsageKey({ method: "tools/call", params: { name: "drop table" } }), "mcp:unknown_tool");
  assert.equal(mcpUsageKey({ method: "tools/list" }), "mcp:tools/list");
  assert.equal(mcpUsageKey({ method: "initialize" }), "mcp:initialize");
  assert.equal(mcpUsageKey({ method: "ping" }), "mcp:other");
  assert.equal(mcpUsageKey([{ method: "x" }]), "mcp:other");
  assert.equal(settlementUsageKey("/settlement"), "settlement");
  assert.equal(settlementUsageKey("/settlement/today/"), "settlement/today");
  assert.equal(settlementUsageKey("/settlement/history"), "settlement/history");
  assert.equal(settlementUsageKey("/settlement/whatever"), "settlement/other");
});

function setup(usage = new U.UsageStats()) {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({
    facilitator,
    usage,
    briefing: async (city: string) => ({ city }),
    weather: async (q: any) => ({ city: q.city }) as any,
    settlement: async () => ({ report: {}, sources: [], disclaimer: "d" }) as any,
    settlementAll: async () => ({ markets: [] }) as any,
    settlementCityList: async () => ({ cities: [] }) as any,
    settlementHistory: async () => ({ dates: [] }),
  });
  return { app, usage };
}

test("GET /stats counts free routes, MCP tools and 429s; /health, /stats and paid routes are not counted; no IPs in the answer", async () => {
  const { app } = setup();
  const h = (ip: string) => ({ "x-forwarded-for": ip });
  await app.request("/weather?city=Lagos", { headers: h("203.0.113.5") });
  await app.request("/weather?city=Lagos", { headers: h("203.0.113.6") });
  await app.request("/settlement?city=London", { headers: h("203.0.113.5") });
  await app.request("/settlement/today", { headers: h("203.0.113.5") });
  await app.request("/settlement/cities", { headers: h("203.0.113.5") });
  await app.request("/settlement/history", { headers: h("203.0.113.5") });
  await app.request("/sample", { headers: h("203.0.113.5") });
  await app.request("/health", { headers: h("203.0.113.5") });
  await app.request("/briefing?city=NYC", { headers: h("203.0.113.5") }); // paid: 402, not counted
  const mcp = (body: any) => app.request("/mcp", { method: "POST", headers: { ...h("203.0.113.7"), "content-type": "application/json" }, body: JSON.stringify(body) });
  await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await mcp({ jsonrpc: "2.0", method: "notifications/initialized" });
  await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_weather", arguments: { city: "Lagos" } } });
  await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope" } });
  await app.request("/mcp", { method: "POST", headers: { ...h("203.0.113.7"), "content-type": "application/json" }, body: "{not json" });
  // Rate limit: 30 a minute per client on /weather, then 429s.
  for (let i = 0; i < 32; i++) await app.request("/weather?city=X", { headers: h("198.51.100.9") });
  const res = await app.request("/stats", { headers: h("203.0.113.5") });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") ?? "", /max-age=60/);
  const text = await res.text();
  assert.ok(!/203\.0\.113|198\.51\.100/.test(text), "no client address in /stats");
  const s = JSON.parse(text);
  assert.deepEqual(s.totals.byRoute, {
    "mcp:get_weather": 1,
    "mcp:initialize": 1,
    "mcp:other": 1,
    "mcp:tools/list": 1,
    "mcp:unknown_tool": 1,
    sample: 1,
    settlement: 1,
    "settlement/cities": 1,
    "settlement/history": 1,
    "settlement/today": 1,
    weather: 32,
  });
  assert.deepEqual(s.totals.rateLimited, { weather: 2 });
  assert.equal(s.totals.requests, 42);
  assert.equal(s.days[0].uniqueClients, 4);
  assert.equal(s.persistence.mode, "memory");
  assert.ok(U.parseLive(s.live), "the live block is what the snapshot job reads");
});

test("snapshot job: writes usage.json from /stats, never double-counts, survives a restart, skips safely", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-"));
  const file = path.join(dir, "scoreboard", "stats", "usage.json");
  const c = clock();
  // Boot 1.
  const s1 = new U.UsageStats({ now: c.now });
  const one = setup(s1);
  for (let i = 0; i < 3; i++) await one.app.request("/weather?city=Lagos", { headers: { "x-forwarded-for": `10.1.0.${i}` } });
  assert.equal(await snapshotUsage(dir, { fetch: appFetch(one.app), now: c.now, url: "http://svc/stats" }), "written");
  c.add(60_000);
  assert.equal(await snapshotUsage(dir, { fetch: appFetch(one.app), now: c.now, url: "http://svc/stats" }), "unchanged");
  await one.app.request("/weather?city=Lagos", { headers: { "x-forwarded-for": "10.1.0.9" } });
  c.add(60_000);
  assert.equal(await snapshotUsage(dir, { fetch: appFetch(one.app), now: c.now, url: "http://svc/stats" }), "written");
  let saved = U.parseUsageFile(JSON.parse(fs.readFileSync(file, "utf8")))!;
  assert.equal(U.addBlocks(saved.closed, saved.current!).totals.weather, 4, "read three times, counted once");

  // Restart: boot 2 reads the file back and shows saved + since boot.
  c.add(3600_000);
  const s2 = new U.UsageStats({ now: c.now, load: U.httpUsageLoader("http://raw/usage.json", (async () => new Response(fs.readFileSync(file, "utf8"))) as any) });
  await s2.loadPersisted();
  const two = setup(s2);
  await two.app.request("/settlement/today", { headers: { "x-forwarded-for": "10.2.0.1" } });
  const view: any = await (await two.app.request("/stats", { headers: { "x-forwarded-for": "10.2.0.1" } })).json();
  assert.equal(view.totals.byRoute.weather, 4);
  assert.equal(view.totals.byRoute["settlement/today"], 1);
  assert.equal(view.sinceBoot.requests, 1);
  assert.equal(view.persistence.loaded, true);
  c.add(60_000);
  assert.equal(await snapshotUsage(dir, { fetch: appFetch(two.app), now: c.now, url: "http://svc/stats" }), "written");
  saved = U.parseUsageFile(JSON.parse(fs.readFileSync(file, "utf8")))!;
  const all = U.addBlocks(saved.closed, saved.current!);
  assert.deepEqual(all.totals, { "settlement/today": 1, weather: 4 });
  assert.equal(saved.closed.totals.weather, 4);

  // Skips: service without /stats, network error, garbage, malformed file on disk.
  assert.match(await snapshotUsage(dir, { fetch: (async () => new Response("nf", { status: 404 })) as any, url: "http://svc/stats" }), /skipped: \/stats answered 404/);
  assert.match(await snapshotUsage(dir, { fetch: (async () => { throw new Error("ECONNRESET"); }) as any, url: "http://svc/stats" }), /skipped: ECONNRESET/);
  assert.match(await snapshotUsage(dir, { fetch: (async () => Response.json({ live: { bootId: "x" } })) as any, url: "http://svc/stats" }), /no valid live block/);
  const before = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, "{\"version\":1}");
  assert.match(await snapshotUsage(dir, { fetch: appFetch(two.app), now: c.now, url: "http://svc/stats" }), /malformed/);
  assert.equal(fs.readFileSync(file, "utf8"), "{\"version\":1}", "a file it cannot read is left alone");
  fs.writeFileSync(file, before);
});
