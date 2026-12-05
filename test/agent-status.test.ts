// The agent's own session, status page and daily-job switch. Offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey } from "viem/accounts";
import { setTestEnv, mockFacilitator, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { loadAgentSession, sessionInfo } = await import("../src/agent-session.js");
const { createApp } = await import("../src/app.js");
const { landingHtml } = await import("../src/landing.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

test("no session is configured unless both key and expiry are valid", () => {
  assert.equal(loadAgentSession({}), null);
  assert.equal(loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: generatePrivateKey() }), null);
  assert.equal(loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: "not-a-key", AGENT_SESSION_EXPIRY: "1797082677" }), null);
  assert.equal(loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: '{"walletAddress":"0x"}', AGENT_SESSION_EXPIRY: "1797082677" }), null);
});

test("a valid key and expiry rebuild the session for the agent wallet", () => {
  const s = loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: generatePrivateKey(), AGENT_SESSION_EXPIRY: "1797082677" });
  assert.ok(s);
  assert.equal(s!.walletAddress, TEST_PAY_TO);
  assert.equal(s!.expiry, 1797082677);
  assert.equal(s!.publicKey, s!.signer.publicKey);
});

test("session info reports expiry and the daily caps", () => {
  const info = sessionInfo(1797082677, Date.parse("2026-12-05T00:00:00Z"));
  assert.equal(info.expired, false);
  assert.deepEqual(info.caps.map((c) => c.asset), ["USDC", "USDT", "CELO (gas)"]);
  assert.equal(sessionInfo(1797082677, Date.parse("2026-12-13T00:00:00Z")).expired, true);
});

const fakeStatus = {
  checkedAt: "2026-12-05T15:00:00.000Z",
  wallet: TEST_PAY_TO,
  balances: { CELO: "2.6137", USDT: "0.4115", USDC: "0.0000" },
  identity: { agentId: "10170", owner: TEST_PAY_TO, ownedByWallet: true, endpoint: "https://x402-weather-agent.onrender.com" },
  session: sessionInfo(1797082677, Date.parse("2026-12-05T00:00:00Z")),
  lastJob: { date: "2026-12-05", status: "paid" as const, at: "2026-12-05T15:00:00.000Z", tx: "0x" + "ab".repeat(32), amount: "0.01 USDT", seller: "Chainstack Celo RPC via buy", block: 84000000, cities: 12 },
};

test("landing page shows live status when available and omits it otherwise", () => {
  const base = { network: "eip155:42220", payTo: TEST_PAY_TO, cities: ["NYC"], mainnet: true, baseUrl: "https://example.org" };
  const withStatus = landingHtml({ ...base, status: fakeStatus as any });
  assert.match(withStatus, /Live agent status/);
  assert.match(withStatus, /2\.6137 CELO/);
  assert.match(withStatus, /Agent #10170/);
  assert.match(withStatus, /Active until 2026-12-12 13:37 UTC/);
  assert.match(withStatus, /paid 0\.01 USDT/);
  assert.doesNotMatch(landingHtml({ ...base, status: null }), /Live agent status/);
});

test("GET /status serves the provider's status, and 503 when there is none", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const withStatus = createApp({ facilitator, status: async () => fakeStatus as any });
  const res = await withStatus.request("/status");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).identity.agentId, "10170");
  const without = createApp({ facilitator });
  assert.equal((await without.request("/status")).status, 503);
});

test("a slow status source never blocks the landing page", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, status: () => new Promise(() => {}) });
  const t0 = Date.now();
  const res = await app.request("/", { headers: { accept: "text/html" } });
  assert.equal(res.status, 200);
  assert.ok(Date.now() - t0 < 6000);
  assert.doesNotMatch(await res.text(), /Live agent status/);
});
