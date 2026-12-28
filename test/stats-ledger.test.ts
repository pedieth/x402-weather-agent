// v1.5.0: GET /stats carries the paid sales and purchases from the on-chain
// ledger next to the request counts. Fake ledger, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";
setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");

const ledger = async () => ({
  wallet: "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51",
  checkedAt: "Mon 2026-12-28 7:30 PM (UTC+03:30)",
  source: "test",
  stale: false,
  totals: { sales: 21, purchases: 38, earned: "0.54", spent: "0.38", net: "0.16" },
  entries: [],
  note: "",
  byNetwork: { base: { sales: 15, purchases: 14, earned: "0.38", spent: "0.14", net: "0.24", source: "x", stale: false, available: true } },
}) as any;

test("/stats includes ledger totals; without a ledger source it leaves them out", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, ledger });
  const body = await (await app.request("/stats")).json();
  assert.equal(body.ledger.sales, 21);
  assert.equal(body.ledger.earnedUsd, "0.54");
  assert.equal(body.ledger.byNetwork.base.sales, 15);
  assert.ok(body.totals, "request counts still there");
  const bare = await (await createApp({ facilitator }).request("/stats")).json();
  assert.equal("ledger" in bare, false);
});

test("/stats never waits on a hung ledger for more than a few seconds", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, ledger: () => new Promise(() => {}) });
  const t = Date.now();
  const body = await (await app.request("/stats")).json();
  assert.ok(Date.now() - t < 6000);
  assert.equal(body.ledger, null);
});

test("landing page links the public ledger and the demo video", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const html = await (await createApp({ facilitator }).request("/", { headers: { accept: "text/html" } })).text();
  assert.match(html, /href="\/ledger"/);
  assert.match(html, /youtu\.be\/f6z5Hmz5UhY/);
});
