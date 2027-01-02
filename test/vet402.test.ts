// The optional vet402 question before the daily purchase. All offline: no key is
// real, no request leaves the process, nothing is paid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { vet402Recommendation } = await import("../src/vet402.js");
const { runDailyJob, DATA_SELLER_URL } = await import("../src/agent-job.js");
const { DATA_SELLER_BASE_URL } = await import("../src/base-buy.js");
const { loadAgentSession } = await import("../src/agent-session.js");

const env = { VET402_API_KEY: "test-key" };
const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

test("vet402: no key, no request", async () => {
  const never = (async () => { throw new Error("must not be called"); }) as unknown as typeof fetch;
  let calls = 0;
  const counted = ((...a: Parameters<typeof fetch>) => { calls++; return never(...a); }) as typeof fetch;
  assert.equal(await vet402Recommendation(DATA_SELLER_URL, "eip155:42220", { env: {}, fetch: counted }), null);
  assert.equal(calls, 0);
});

test("vet402: asks for the seller URL, method and network with the key in the header only", async () => {
  let seen: { url: URL; auth: string | null } | undefined;
  const f = (async (u: string, init: RequestInit) => {
    seen = { url: new URL(u), auth: new Headers(init.headers).get("authorization") };
    return new Response(JSON.stringify({ recommendation: "ALLOW" }));
  }) as unknown as typeof fetch;
  assert.equal(await vet402Recommendation(DATA_SELLER_URL, "eip155:42220", { env, fetch: f }), "ALLOW");
  assert.equal(seen!.url.origin + seen!.url.pathname, "https://vet402.com/api/v1/decision");
  assert.deepEqual(Object.fromEntries(seen!.url.searchParams), { url: DATA_SELLER_URL, method: "POST", network: "eip155:42220" });
  assert.equal(seen!.auth, "Bearer test-key");
});

test("vet402: an error, no verdict or a network failure is null", async () => {
  const down = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  for (const f of [answer(500, {}), answer(401, { error: "invalid_api_key" }), answer(200, { recommendation: null, not_in_catalog: true }), down]) {
    assert.equal(await vet402Recommendation(DATA_SELLER_URL, "eip155:42220", { env, fetch: f }), null);
  }
});

async function run(verdicts: Record<string, string | null>, paid = false) {
  const session = loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: generatePrivateKey(), AGENT_SESSION_EXPIRY: "4102444800" })!;
  const asked: string[][] = [];
  const bought: string[] = [];
  const existing = { tx: "0xabc", block: 1 };
  const buy = (n: string) => async () => { bought.push(n); return { block: 2, delivery: { status: "ok" as const, checkedAt: "2027-01-01T08:00:00.000Z" } }; };
  const { log, error } = console;
  console.log = console.error = () => {};
  try {
    const report = await runDailyJob(session, () => Date.parse("2027-01-01T08:00:00Z"), {
      paidToday: async () => (paid ? existing : null),
      paidTodayBase: async () => (paid ? existing : null),
      baseBuyer: privateKeyToAccount(generatePrivateKey()),
      celoFunded: async () => true,
      baseFunded: async () => true,
      buyCelo: buy("celo"),
      buyBase: buy("base"),
      ensureAgentUri: async () => null,
      buildBriefings: async () => 0,
      checkSeller: async (url, network) => { asked.push([url, network]); return verdicts[network] ?? null; },
    });
    return { report, asked, bought };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("daily job: BLOCK on Celo stops the Celo purchase only, with the reason in the report", async () => {
  const { report, asked, bought } = await run({ "eip155:42220": "BLOCK", "eip155:8453": "ALLOW" });
  assert.deepEqual(asked, [[DATA_SELLER_URL, "eip155:42220"], [DATA_SELLER_BASE_URL, "eip155:8453"]]);
  assert.deepEqual(bought, ["base"]);
  const celo = report.purchases!.find((p) => p.network === "celo")!;
  assert.equal(celo.status, "failed");
  assert.match(celo.error!, /vet402 answers BLOCK/);
});

test("daily job: ALLOW, WARN and no answer all pay", async () => {
  for (const v of ["ALLOW", "WARN", null]) {
    const { report, bought } = await run({ "eip155:42220": v, "eip155:8453": v });
    assert.deepEqual(bought, ["celo", "base"]);
    assert.equal(report.status, "paid");
  }
});

test("daily job: a day already paid asks nothing", async () => {
  const { asked, bought } = await run({ "eip155:42220": "ALLOW" }, true);
  assert.deepEqual(asked, []);
  assert.deepEqual(bought, []);
});
