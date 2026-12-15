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
let networkCalls = 0;
globalThis.fetch = (async (u: any) => {
  networkCalls++;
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
  assert.doesNotMatch(withStatus, /Live agent status/);
  assert.doesNotMatch(withStatus, /2\.6137 CELO/);
  assert.doesNotMatch(withStatus, /Agent #10170/);
  assert.doesNotMatch(withStatus, /Active until 2026-12-12 13:37 UTC/);
  assert.doesNotMatch(withStatus, /paid 0\.01 USDT/);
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

// Regression (audit): an expired session made the daily job fail, retry every
// 30 minutes all day, and still try the ERC-8004 update with the dead key.
test("an expired session skips the daily job without any chain call or signing, and says why", async () => {
  const { runDailyJob, lastJob, SESSION_MARGIN_MS } = await import("../src/agent-job.js");
  const expiry = 1797499508; // 2026-12-17 09:25:08 UTC, the renewed grant
  const s = loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: generatePrivateKey(), AGENT_SESSION_EXPIRY: String(expiry) })!;
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    const before = networkCalls;
    const r = await runDailyJob(s, () => expiry * 1000 + 60_000);
    assert.equal(r.status, "skipped");
    assert.equal(r.date, "2026-12-17");
    assert.match(r.reason!, /expired at 2026-12-17T09:25:08\.000Z/);
    assert.match(r.reason!, /renew/);
    assert.equal(r.nextRetryAt, undefined);
    assert.equal(networkCalls, before, "no RPC, seller or ERC-8004 call");
    // Inside the safety margin before expiry it is skipped too.
    const soon = await runDailyJob(s, () => expiry * 1000 - SESSION_MARGIN_MS + 1000);
    assert.equal(soon.status, "skipped");
    assert.match(soon.reason!, /expires at/);
    assert.equal(lastJob()?.status, "skipped");
    assert.equal(networkCalls, before);
  } finally {
    console.warn = realWarn;
  }
});

test("session info gives the expiry as ISO, hours left, and a warning near or after expiry", () => {
  const expiry = 1797499508;
  const far = sessionInfo(expiry, Date.UTC(2026, 11, 13, 7, 0, 0));
  assert.equal(far.expiresAt, "2026-12-17T09:25:08.000Z");
  assert.equal(far.expired, false);
  assert.equal(far.hoursLeft, 98.4);
  assert.equal(far.warning, undefined);
  const near = sessionInfo(expiry, Date.UTC(2026, 11, 16, 9, 0, 0));
  assert.match(near.warning!, /expires in 24\.4 hours/);
  const gone = sessionInfo(expiry, Date.UTC(2026, 11, 18, 0, 0, 0));
  assert.equal(gone.expired, true);
  assert.equal(gone.hoursLeft, 0);
  assert.match(gone.warning!, /expired at 2026-12-17T09:25:08\.000Z.*paused/);
  const base = { network: "eip155:42220", payTo: TEST_PAY_TO, cities: ["NYC"], mainnet: true, baseUrl: "https://example.org" };
  const html = landingHtml({ ...base, status: { ...fakeStatus, session: gone, lastJob: { date: "2026-12-18", status: "skipped", at: "2026-12-18T06:00:00.000Z", reason: "session key expired at 2026-12-17T09:25:08.000Z; renew" } } as any });
  assert.doesNotMatch(html, /Expired until 2026-12-17 09:25 UTC/);
  assert.doesNotMatch(html, /daily job is paused/);
  assert.doesNotMatch(html, /2026-12-18: skipped, session key expired/);
});

// Regression (audit): the daily job lives in the web process and a free Render
// instance sleeps after 15 idle minutes, so without a wake around 06:00 UTC the
// job (and its 30-minute retry) only ran when a visitor happened to come by.
test("a wake schedule covers the daily job's first run and its 30-minute retries", async () => {
  const fs = await import("node:fs");
  const { RETRY_MS } = await import("../src/agent-job.js");
  const yml = fs.readFileSync(new URL("../.github/workflows/wake.yml", import.meta.url), "utf8");
  const minutes = [...yml.matchAll(/cron:\s*"(\d+) (\d+) \* \* \*"/g)].map((m) => Number(m[2]) * 60 + Number(m[1])).sort((a, b) => a - b);
  const jobHour = 6; // AGENT_JOB_HOUR default, UTC
  assert.ok(minutes.length >= 2);
  assert.ok(minutes[0] >= jobHour * 60 && minutes[0] < jobHour * 60 + 15, "first wake shortly after the job hour");
  for (let i = 1; i < minutes.length; i++) assert.ok(minutes[i] - minutes[i - 1] >= RETRY_MS / 60_000, "each wake lands after a retry is due");
  assert.match(yml, /\/health/);
  assert.doesNotMatch(yml, /briefing/, "free routes only, never the paid route");
  assert.ok(minutes.length <= 4, "a few wakes, not a 24/7 keep-alive");
});

// Regression (PR #20 deploy): a restart re-runs the daily job, which finds the
// day's payment onchain and reported "already-paid" with lastJob.at set to the
// time of that check, so /status showed the current time instead of when the
// job paid. `at` must be the payment's own (block) time; the check time goes in
// checkedAt, and both stay ISO 8601 UTC for clients.
test("an already-paid daily job keeps the payment's time in lastJob.at, not the time of the check", async () => {
  const { runDailyJob, lastJob, alreadyPaidReport } = await import("../src/agent-job.js");
  const expiry = 1804925716; // the live 90-day grant
  const s = loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: generatePrivateKey(), AGENT_SESSION_EXPIRY: String(expiry) })!;
  const paidAt = new Date(Date.UTC(2026, 11, 13, 8, 22, 27, 0)).toISOString();
  const checkNow = Date.UTC(2026, 11, 13, 17, 34, 28, 206); // restart after the deploy
  const tx = "0x438b898bd944c1e1bd292fc21d25aa2882a270e9cebf69eab1e4c52ca3aa09dc";
  let uriCalls = 0;
  const before = networkCalls;
  const r = await runDailyJob(s, () => checkNow, {
    paidToday: async () => ({ tx, block: 85245171, at: paidAt }),
    ensureAgentUri: async () => (uriCalls++, null),
  });
  assert.equal(r.status, "already-paid");
  assert.equal(r.date, "2026-12-13");
  assert.equal(r.at, paidAt, "the stored payment time, not now");
  assert.notEqual(r.at, new Date(checkNow).toISOString());
  assert.equal(r.checkedAt, new Date(checkNow).toISOString());
  assert.equal(r.tx, tx);
  assert.equal(r.block, 85245171);
  assert.match(r.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(lastJob()?.at, paidAt);
  assert.equal(uriCalls, 0, "returns before the ERC-8004 step, as before");
  assert.equal(networkCalls, before);
  // /status serves lastJob unchanged, so the time survives the JSON round trip.
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, status: async () => ({ ...fakeStatus, lastJob: lastJob() }) as any });
  const body = await (await app.request("/status")).json();
  assert.equal(body.lastJob.at, paidAt);
  assert.equal(body.lastJob.checkedAt, new Date(checkNow).toISOString());
  // Without a readable block time it falls back to the check time.
  assert.equal(alreadyPaidReport("2026-12-13", { tx, block: 1 }, checkNow).at, new Date(checkNow).toISOString());
});
