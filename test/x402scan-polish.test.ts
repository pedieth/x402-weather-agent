// x402scan polish: root favicon, OpenAPI contact, free routes marked
// "security": [] while the paid routes stay as they were.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTestEnv } from "./helpers.js";
setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { openApi, OPENAPI_PAID_PATHS } = await import("../src/discovery.js");
const facilitator: any = { verify: async () => ({ isValid: false }), settle: async () => ({}), getSupported: async () => ({ kinds: [] }) };
const app = createApp({ facilitator, briefing: async (city: string) => ({ city, unit: "C", currentTemp: 10 }) });
const get = (path: string) => app.request(`https://example.com${path}`);

test("GET /favicon.ico serves the agent logo at the root with an image content type, free", async () => {
  const res = await get("/favicon.ico");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  const body = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(body, readFileSync(new URL("../assets/logo.png", import.meta.url)));
  assert.equal(body.subarray(1, 4).toString(), "PNG");
  // The existing logo routes are unchanged.
  assert.equal((await get("/logo.png")).status, 200);
  assert.equal((await get("/logo.svg")).headers.get("content-type"), "image/svg+xml");
});

test("/openapi.json has info.contact (name, url, email)", async () => {
  for (const spec of [await (await get("/openapi.json")).json(), openApi("https://example.com", true), openApi("https://example.com", false)] as any[]) {
    assert.deepEqual(spec.info.contact, { name: "pedieth", url: "https://github.com/pedieth/x402-weather-agent", email: "pedi.eth.dao@gmail.com" });
    assert.equal(spec.info.title, "x402 Weather Agent");
    assert.equal(spec.openapi, "3.1.0");
  }
});

test("/openapi.json: free routes carry security [], paid routes are unchanged", async () => {
  for (const spec of [await (await get("/openapi.json")).json(), openApi("https://example.com", true)] as any[]) {
    for (const p of ["/briefing", "/market-brief", "/signal/weather-markets", "/signal/{marketId}"]) {
      assert.ok(spec.paths[p]?.get, `${p} still listed`);
      assert.equal(spec.paths[p].get.security, undefined, `${p} is paid: no security override`);
      assert.ok(spec.paths[p].get.responses["402"], `${p} still answers 402`);
    }
    const free = Object.keys(spec.paths).filter((p) => !OPENAPI_PAID_PATHS.includes(p));
    for (const p of ["/settlement/today", "/settlement", "/settlement/alerts", "/settlement/cities", "/settlement/history", "/stats", "/weather", "/sample", "/scoreboard", "/scoreboard/yesterday", "/status", "/ledger", "/health"]) {
      assert.ok(free.includes(p), `${p} listed as free`);
    }
    for (const p of free) assert.deepEqual(spec.paths[p].get.security, [], `${p} is free: security []`);
  }
});
