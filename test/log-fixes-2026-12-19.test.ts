// Fixes for the production log errors of 2026-12-17..19, all offline.
//   1. ERC-8004 update failed daily once the on-chain agentURI became an https URL.
//   2. The daily job failed on "Block at number ... could not be found" (RPC lag).
//   3. The Celo commit failed 5 times a day on the same relay "asset deficits" quote.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { generatePrivateKey } from "viem/accounts";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { agentUriAction, ensureAgentUri, HOSTED_AGENT_URIS, PUBLIC_URL, paidToday, retryChainRead, isTransientChainError, runDailyJob } =
  await import("../src/agent-job.js");
const { encodeErc8004AgentUri } = await import("@altananetwork/sdk");
const { loadAgentSession } = await import("../src/agent-session.js");
const { classifyCommitError, annotateCommitFailure, commitGaveUp, commitJobIdle, FUNDS_OR_CAP_CODE, commitSnapshotDay, setCommitJobStateForTest, commitJobStatus } =
  await import("../src/commit.js");
const { registrationFile } = await import("../src/registration.js");

const HOSTED = "https://x402-weather-agent.onrender.com/.well-known/agent-registration.json";
const session = () => loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: generatePrivateKey(), AGENT_SESSION_EXPIRY: "4102444800" })!;
const dataUri = (endpoint: string) =>
  encodeErc8004AgentUri({ type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name: "x", description: "x", services: [{ name: "briefing", endpoint, version: "1.0.0" }], registrations: [] } as any);

// ---- 1. ERC-8004 https agentURI ----

test("ERC-8004: the hosted https registration URL counts as current (no decode error, no tx)", async () => {
  assert.ok(HOSTED_AGENT_URIS.includes(HOSTED));
  assert.equal(agentUriAction(HOSTED), "current");
  assert.equal(agentUriAction(`${HOSTED}/`), "current");
  let sent = 0;
  const r = await ensureAgentUri(session(), { getAgent: async () => ({ agentUri: HOSTED }), setUri: async () => (sent++, { transactionHash: "0x1" }) });
  assert.equal(r, null);
  assert.equal(sent, 0, "never sends a transaction for the hosted URI");
});

test("ERC-8004: an external https agentURI is never overwritten with a data: URI", async () => {
  const other = "https://example.org/agent.json";
  assert.equal(agentUriAction(other), "external");
  let sent = 0;
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = await ensureAgentUri(session(), { getAgent: async () => ({ agentUri: other }), setUri: async () => (sent++, { transactionHash: "0x1" }) });
    assert.equal(r, null);
  } finally {
    console.warn = warn;
  }
  assert.equal(sent, 0);
});

test("ERC-8004: legacy data: URI behaviour is unchanged (current = no-op, stale = one update)", async () => {
  assert.equal(agentUriAction(dataUri(PUBLIC_URL)), "current");
  assert.equal(agentUriAction(dataUri("https://old.example")), "update");
  let sentUri = "";
  const tx = await ensureAgentUri(session(), {
    getAgent: async () => ({ agentUri: dataUri("https://old.example") }),
    setUri: async (u) => ((sentUri = u), { transactionHash: "0xabc" }),
  });
  assert.equal(tx, "0xabc");
  assert.match(sentUri, /^data:application\/json;base64,/);
});

test("ERC-8004: a malformed non-https URI still surfaces as an error (not silently ignored)", () => {
  assert.throws(() => agentUriAction("ipfs://something"), /base64 JSON data URI/);
});

test("daily job: an https agentURI no longer logs 'ERC-8004 update failed'", async () => {
  const errs: string[] = [];
  const err = console.error;
  console.error = (...a: any[]) => errs.push(a.join(" "));
  try {
    await runDailyJob(session(), () => Date.parse("2026-12-19T07:00:00Z"), {
      paidToday: async () => ({ tx: "0xpaid", block: 1, at: "2026-12-19T06:01:00.000Z" }),
      ensureAgentUri: (s) => ensureAgentUri(s, { getAgent: async () => ({ agentUri: HOSTED }), setUri: async () => assert.fail("must not send") }),
    });
  } finally {
    console.error = err;
  }
  assert.deepEqual(errs.filter((e) => /ERC-8004/.test(e)), []);
});

// ---- 2. RPC lag on the already-paid check ----

const noSleep = async () => {};
const notFound = () => Object.assign(new Error('Block at number "85759330" could not be found.'), { name: "BlockNotFoundError" });

test("paidToday reads the head with blockTag latest and retries a lagging node", async () => {
  let blockCalls = 0;
  const seen: any[] = [];
  const chain = {
    getBlock: async (args: any) => {
      seen.push(args);
      if (++blockCalls === 1) throw notFound();
      return { number: 85759330n, timestamp: BigInt(Date.parse("2026-12-19T06:05:00Z") / 1000) };
    },
    getLogs: async () => [],
  };
  const r = await paidToday("0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51", chain, { sleep: noSleep });
  assert.equal(r, null);
  assert.equal(blockCalls, 2, "one retry after the not-found error");
  assert.deepEqual(seen[0], { blockTag: "latest" });
});

test("paidToday still finds an existing payment after a transient getLogs error (idempotent, never pays twice)", async () => {
  let logCalls = 0;
  const head = { number: 85759330n, timestamp: BigInt(Date.parse("2026-12-19T06:35:00Z") / 1000) };
  const chain = {
    getBlock: async () => head,
    getLogs: async () => {
      if (++logCalls === 1) throw new Error("HTTP request failed. Status: 503");
      return [{ transactionHash: "0xpaid", blockNumber: 85759330n }];
    },
  };
  const r = await paidToday("0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51", chain, { sleep: noSleep });
  assert.equal(r?.tx, "0xpaid");
  assert.equal(r?.at, "2026-12-19T06:35:00.000Z");
});

test("retryChainRead is bounded and does not retry non-transient errors", async () => {
  let n = 0;
  await assert.rejects(retryChainRead(async () => { n++; throw notFound(); }, { delaysMs: [1, 1, 1], sleep: noSleep }), /could not be found/);
  assert.equal(n, 4, "first try + 3 retries");
  n = 0;
  await assert.rejects(retryChainRead(async () => { n++; throw new Error("execution reverted"); }, { sleep: noSleep }), /reverted/);
  assert.equal(n, 1);
  assert.equal(isTransientChainError(notFound()), true);
  assert.equal(isTransientChainError(new Error("execution reverted")), false);
});

test("daily job: a paidToday failure still fails before any payment (no blind pay)", async () => {
  const err = console.error;
  console.error = () => {};
  try {
    const r = await runDailyJob(session(), () => Date.parse("2026-12-19T07:00:00Z"), {
      paidToday: async () => { throw notFound(); },
      ensureAgentUri: async () => null,
    });
    assert.equal(r.status, "failed");
    assert.equal(r.tx, undefined);
  } finally {
    console.error = err;
  }
});

// ---- 3. Celo commit: asset deficits ----

const DEFICIT = "Quote has asset deficits and is expected to fail. Add funds and try again.";

test("commit: a relay asset deficit is classified with a clear code and hint", () => {
  const c = classifyCommitError(DEFICIT)!;
  assert.equal(c.code, FUNDS_OR_CAP_CODE);
  assert.equal(c.code, "insufficient_funds_or_cap");
  assert.match(c.hint, /CELO/);
  assert.match(c.hint, /0\.1 CELO\/day/);
  assert.equal(classifyCommitError("HTTP request failed"), null);
});

test("commit: same deficit twice on one day -> retry:false, job idles; a new day retries", () => {
  const day = "2026-12-19";
  const first = annotateCommitFailure({ status: "failed", day, error: DEFICIT }, undefined, "celo");
  assert.equal(first.code, FUNDS_OR_CAP_CODE);
  assert.equal(first.retry, undefined, "the first failure keeps one retry");
  assert.equal(commitJobIdle(day, { celo: true, base: false }, { celo: first }), false);
  const second = annotateCommitFailure({ status: "failed", day, error: DEFICIT }, first, "celo");
  assert.equal(second.retry, false);
  assert.equal(commitGaveUp(second, day), true);
  assert.equal(commitJobIdle(day, { celo: true, base: false }, { celo: second }), true);
  // Next day starts fresh.
  assert.equal(commitGaveUp(second, "2026-12-20"), false);
  assert.equal(commitJobIdle("2026-12-20", { celo: true, base: false }, { celo: second }), false);
  // Other failures keep the existing backoff/retry behaviour.
  const rpc = annotateCommitFailure({ status: "failed", day, error: "HTTP request failed" }, first, "celo");
  assert.equal(rpc.code, undefined);
  assert.equal(rpc.retry, undefined);
  assert.equal(commitJobIdle(day, { celo: true, base: false }, { celo: rpc }), false);
});

test("commit: /status.commits.celo carries the code and hint", () => {
  setCommitJobStateForTest({ celo: true, base: false }, { celo: annotateCommitFailure({ status: "failed", day: "2026-12-19", error: DEFICIT }, undefined, "celo") });
  try {
    const s = commitJobStatus()!;
    assert.equal(s.celo?.code, "insufficient_funds_or_cap");
    assert.ok(s.celo?.hint);
    assert.match(s.celo!.error!, /asset deficits/);
  } finally {
    setCommitJobStateForTest(null);
  }
});

test("commit: fee token stays NATIVE_TOKEN and the CELO cap stays 0.1/day", async () => {
  const src = fs.readFileSync(new URL("../src/commit.ts", import.meta.url), "utf8");
  assert.match(src, /feeToken: NATIVE_TOKEN/);
  // The session caps now come from the agent kit (SESSION_CAPS -> kit
  // sessionPermissions); check the rebuilt permissions instead of the source.
  const { sessionPermissions } = await import("../src/agent-session.js");
  const gas = sessionPermissions({} as any).spend.filter((p: any) => !p.token);
  assert.deepEqual(gas, [{ limit: 100000000000000000n, period: "day" }]);
});

test("commitSnapshotDay itself still returns plain failed (annotation happens in the job)", async () => {
  const r = await commitSnapshotDay("2026-12-19", null, {
    readOnchain: async () => null,
    fetch: (async () => new Response(JSON.stringify({ day: "2026-12-19", takenAt: new Date().toISOString(), markets: [{ closesAt: "2099-01-01T00:00:00Z" }] }))) as any,
    sendCommit: async () => { throw new Error(DEFICIT); },
  });
  assert.equal(r.status, "failed");
  assert.match(r.error!, /asset deficits/);
});

// ---- Public copy: no "market scores better" claims ----

test("public copy makes no 'market scores better' claim and no 'agent beats the market' claim", () => {
  const files = ["src/app.ts", "src/discovery.ts", "src/landing.ts", "src/registration.ts", "src/mcp.ts", "src/mcp-paid.ts", "README.md"];
  for (const f of files) {
    if (!fs.existsSync(new URL(`../${f}`, import.meta.url))) continue;
    const s = fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(s, /so far the market (has )?scor(es|ed|ing) better|market scoring better than the agent|scores better than the agent/i, f);
    assert.doesNotMatch(s, /agent (beats|outperforms|scores better than) the market/i, f);
  }
  const reg = registrationFile("https://x402-weather-agent.onrender.com");
  assert.match(reg.description, /scoreboard/);
  assert.match(reg.description, /Not financial advice/);
  assert.match(reg.description, /not affiliated with Polymarket/i);
});
