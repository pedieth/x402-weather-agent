// GET /health reports the same primary network as GET / (live 2026-12-19:
// /health said eip155:42220 while / said eip155:8453 with Base payments on).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { BASE_NETWORK } = await import("../src/config.js");

for (const basePayments of [true, false]) {
  test(`/health network matches / (Base payments ${basePayments ? "on" : "off"}); ok and service unchanged`, async () => {
    const app = createApp({ facilitator: mockFacilitator("eip155:42220").facilitator, basePayments, baseFacilitator: mockFacilitator(BASE_NETWORK).facilitator, briefing: async (city: string) => ({ city }) });
    const root = await (await app.request("/")).json();
    const health = await (await app.request("/health")).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, "x402-weather-agent");
    assert.equal(health.network, root.network);
    assert.deepEqual(health.networks, root.networks);
    assert.equal(health.network, basePayments ? BASE_NETWORK : "eip155:42220");
  });
}
