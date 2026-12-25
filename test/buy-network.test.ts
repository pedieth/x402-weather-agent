// The daily data purchase on Base and Celo: one purchase per network per UTC
// day, each network checked on its own chain before paying. All offline: no key is real, no
// request leaves the process, nothing is paid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyTypedData, getAddress, type Address } from "viem";
import { setTestEnv, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { BUY_NETWORKS } = await import("../src/buy-network.js");
const { loadBaseBuyer, selectBaseRequirement, signBasePayment, buyBlockNumberBase, paidTodayBase, BuyError, DATA_SELLER_BASE_URL, BASE_MAX_PRICE } = await import("../src/base-buy.js");
const { runDailyJob, DATA_SELLER_PAY_TO, summarizeRun, RETRY_MS } = await import("../src/agent-job.js");
const { loadAgentSession } = await import("../src/agent-session.js");
const { mergeBase } = await import("../src/ledger.js");
const { BASE_USDC } = await import("../src/config.js");
const TG = await import("../src/telegram.js");

const BASE_DAY = "2026-12-20";
const CELO_DAY = "2026-12-21";
const at = (d: string) => Date.parse(`${d}T08:00:00Z`);
const session = () => loadAgentSession({ AGENT_SESSION_PRIVATE_KEY: generatePrivateKey(), AGENT_SESSION_EXPIRY: "4102444800" })!;
const OK = { status: "ok" as const, checkedAt: "2026-12-20T08:00:00.000Z" };
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { log, error } = console;
  const realFetch = globalThis.fetch;
  console.log = () => {};
  console.error = () => {};
  // The briefings built after a purchase must not reach the network in tests.
  globalThis.fetch = (async () => { throw new Error("offline test"); }) as typeof fetch;
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
    globalThis.fetch = realFetch;
  }
};

// The live Base 402 of /chainstack-base/celo (v1 body), 2026-12-19.
const base402 = (over: Record<string, unknown> = {}) => ({
  x402Version: 1,
  accepts: [
    { scheme: "exact", network: "base", maxAmountRequired: "10000", resource: DATA_SELLER_BASE_URL, description: "Celo mainnet JSON-RPC, batch of up to 2000 calls", mimeType: "application/json", payTo: "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B", maxTimeoutSeconds: 60, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", extra: { name: "USD Coin", version: "2" }, ...over },
  ],
  error: "payment_required",
});

// ---- networks ----

test("networks: Celo then Base, each paid once a day (no alternation by day)", () => {
  assert.deepEqual([...BUY_NETWORKS], ["celo", "base"]);
});

// ---- Base buyer key ----

test("Base buyer: the explicit key is a dedicated low-balance EOA, any valid key; off when unset or malformed", () => {
  const key = generatePrivateKey();
  const wallet = privateKeyToAccount(key).address;
  assert.equal(loadBaseBuyer({}, wallet).account, null);
  assert.match(loadBaseBuyer({}, wallet).reason!, /not set/);
  const bad = loadBaseBuyer({ AGENT_BASE_BUYER_PRIVATE_KEY: "0x1234" }, wallet);
  assert.equal(bad.account, null);
  assert.match(bad.reason!, /not a 32-byte hex key/);
  // A dedicated buyer that is NOT the agent wallet is exactly the point.
  const dedicatedKey = generatePrivateKey();
  const dedicated = loadBaseBuyer({ AGENT_BASE_BUYER_PRIVATE_KEY: dedicatedKey }, wallet);
  assert.equal(dedicated.account?.address, privateKeyToAccount(dedicatedKey).address);
  assert.notEqual(dedicated.account?.address, wallet);
  assert.equal(dedicated.source, "AGENT_BASE_BUYER_PRIVATE_KEY");
  assert.equal(loadBaseBuyer({ AGENT_BASE_BUYER_PRIVATE_KEY: dedicatedKey, AGENT_JOB_BASE: "off" }, wallet).account, null);
  // The agent wallet's own key still works if that is what is set.
  assert.equal(loadBaseBuyer({ AGENT_BASE_BUYER_PRIVATE_KEY: key }, wallet).account?.address, wallet);
  assert.equal(loadBaseBuyer({ AGENT_BASE_BUYER_PRIVATE_KEY: dedicatedKey }).account?.address, privateKeyToAccount(dedicatedKey).address);
});

test("Base buyer: falls back to the Celo buyer key (AGENT_SESSION_PRIVATE_KEY) only when it is the agent wallet's key; the explicit key wins", () => {
  const key = generatePrivateKey();
  const wallet = privateKeyToAccount(key).address;
  // Unset + the Celo key derives to the wallet: Base on with that key.
  const fb = loadBaseBuyer({ AGENT_SESSION_PRIVATE_KEY: key }, wallet);
  assert.equal(fb.account?.address, wallet);
  assert.equal(fb.source, "AGENT_SESSION_PRIVATE_KEY");
  // Unset + the Celo key is some other key (a scoped session key): Base stays off, reason logged, no key echoed.
  const otherKey = generatePrivateKey();
  const mismatch = loadBaseBuyer({ AGENT_SESSION_PRIVATE_KEY: otherKey }, wallet);
  assert.equal(mismatch.account, null);
  assert.match(mismatch.reason!, /AGENT_BASE_BUYER_PRIVATE_KEY not set; the Celo buyer key AGENT_SESSION_PRIVATE_KEY signs for 0x[0-9a-fA-F]{40}, not the agent wallet/);
  assert.ok(!mismatch.reason!.includes(otherKey.slice(2)), "never echoes a key");
  assert.equal(loadBaseBuyer({ AGENT_SESSION_PRIVATE_KEY: "0x1234" }, wallet).account, null);
  assert.match(loadBaseBuyer({ AGENT_SESSION_PRIVATE_KEY: "0x1234" }, wallet).reason!, /not a 32-byte hex key/);
  // The explicit variable still wins over the fallback, both ways.
  const explicit = loadBaseBuyer({ AGENT_BASE_BUYER_PRIVATE_KEY: key, AGENT_SESSION_PRIVATE_KEY: otherKey }, wallet);
  assert.equal(explicit.account?.address, wallet);
  assert.equal(explicit.source, "AGENT_BASE_BUYER_PRIVATE_KEY");
  const explicitDedicated = loadBaseBuyer({ AGENT_BASE_BUYER_PRIVATE_KEY: otherKey, AGENT_SESSION_PRIVATE_KEY: key }, wallet);
  assert.equal(explicitDedicated.account?.address, privateKeyToAccount(otherKey).address, "the explicit dedicated buyer wins over the fallback");
  assert.equal(explicitDedicated.source, "AGENT_BASE_BUYER_PRIVATE_KEY");
  // AGENT_JOB_BASE=off still turns Base off with the fallback.
  assert.equal(loadBaseBuyer({ AGENT_SESSION_PRIVATE_KEY: key, AGENT_JOB_BASE: "off" }, wallet).account, null);
  // Production default wallet: a random Celo key never matches it.
  assert.equal(loadBaseBuyer({ AGENT_SESSION_PRIVATE_KEY: key }).account, null);
});

// ---- Base requirement and signature ----

test("Base requirement: Base USDC, pinned payTo, at most $0.01; Celo options never match", () => {
  assert.equal(selectBaseRequirement(base402(), DATA_SELLER_PAY_TO)?.asset, BASE_USDC);
  assert.equal(selectBaseRequirement(base402({ network: "eip155:8453", maxAmountRequired: undefined, amount: "10000" }), DATA_SELLER_PAY_TO)?.amount, "10000");
  assert.equal(selectBaseRequirement(base402({ maxAmountRequired: String(BASE_MAX_PRICE + 1n) }), DATA_SELLER_PAY_TO), null, "price above $0.01 refused");
  assert.equal(selectBaseRequirement(base402({ payTo: "0x000000000000000000000000000000000000dEaD" }), DATA_SELLER_PAY_TO), null, "unknown payTo refused");
  assert.equal(selectBaseRequirement(base402({ network: "celo", asset: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e" }), DATA_SELLER_PAY_TO), null);
  assert.equal(selectBaseRequirement({ accepts: "nope" }, DATA_SELLER_PAY_TO), null);
});

test("Base payment header: EIP-3009 for Base USDC signed by the wallet itself", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const req = selectBaseRequirement(base402(), DATA_SELLER_PAY_TO);
  const header = await signBasePayment(account, req, { x402Version: 1, nowSec: 1_800_000_000, nonce: `0x${"11".repeat(32)}` });
  const p = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  assert.equal(p.x402Version, 1);
  assert.equal(p.network, "base");
  assert.equal(p.payload.authorization.from, account.address);
  assert.equal(getAddress(p.payload.authorization.to), DATA_SELLER_PAY_TO);
  assert.equal(p.payload.authorization.value, "10000");
  assert.equal(p.payload.authorization.validBefore, String(1_800_000_000 + 60));
  const ok = await verifyTypedData({
    address: account.address,
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: BASE_USDC },
    types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
    primaryType: "TransferWithAuthorization",
    message: { ...p.payload.authorization, value: 10000n, validAfter: 0n, validBefore: BigInt(p.payload.authorization.validBefore) },
    signature: p.payload.signature,
  });
  assert.equal(ok, true);
});

// ---- Base purchase ----

const chainWith = (balance: bigint, transfers: { tx: `0x${string}`; block: bigint }[] = []) => {
  const calls: any[] = [];
  return {
    calls,
    chain: {
      head: async () => ({ number: 100_000n, timestamp: BigInt(at(BASE_DAY) / 1000) }),
      transfers: async (from: Address, to: Address, fromBlock: bigint, toBlock: bigint) => (calls.push({ from, to, fromBlock, toBlock }), transfers),
      blockTime: async () => at(BASE_DAY) / 1000 - 60,
      usdcBalance: async () => balance,
    },
  };
};

test("Base purchase: pays once and returns the settlement tx and the delivered block", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const sent: any[] = [];
  const f = (async (_u: any, init: any) => {
    sent.push(init);
    if (!new Headers(init.headers).get("X-PAYMENT")) return Response.json(base402(), { status: 402 });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x51c9f2a" }), { status: 200, headers: { "payment-response": Buffer.from(JSON.stringify({ transaction: "0xbase" })).toString("base64") } });
  }) as typeof fetch;
  const r = await buyBlockNumberBase(account, DATA_SELLER_PAY_TO, { fetch: f, chain: chainWith(220_000n).chain });
  assert.equal(r.tx, "0xbase");
  assert.equal(r.result.result, "0x51c9f2a");
  assert.equal(sent.length, 2, "one challenge, one paid request");
});

test("Base purchase: low balance or a bad offer stops before anything signed is sent", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  for (const [balance, body] of [[5_000n, base402()], [220_000n, base402({ maxAmountRequired: "20000" })]] as const) {
    let paidRequests = 0;
    const f = (async (_u: any, init: any) => {
      if (new Headers(init.headers).get("X-PAYMENT")) paidRequests++;
      return Response.json(body, { status: 402 });
    }) as typeof fetch;
    const e: any = await buyBlockNumberBase(account, DATA_SELLER_PAY_TO, { fetch: f, chain: chainWith(balance).chain }).catch((x) => x);
    assert.ok(e instanceof BuyError);
    assert.equal(e.beforePayment, true);
    assert.equal(paidRequests, 0);
  }
});

test("Base purchase: a refused paid request is not marked safe to retry elsewhere", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const f = (async () => Response.json(base402(), { status: 402 })) as typeof fetch;
  const e: any = await buyBlockNumberBase(account, DATA_SELLER_PAY_TO, { fetch: f, chain: chainWith(220_000n).chain }).catch((x) => x);
  assert.ok(e instanceof BuyError);
  assert.equal(e.beforePayment, false);
  assert.match(e.message, /answered 402/);
});

test("paidTodayBase scans from the start of the UTC day and finds a payment to the seller", async () => {
  const none = chainWith(0n);
  assert.equal(await paidTodayBase(TEST_PAY_TO, DATA_SELLER_PAY_TO, none.chain), null);
  // Every fake block is stamped today (08:00 - 60 s), so the day starts at
  // genesis: the scan covers all of it (day start is found by timestamp, see
  // test/base-day-start.test.ts for realistic chains).
  assert.equal(none.calls[0].toBlock, 100_000n);
  assert.equal(none.calls.at(-1).fromBlock, 0n);
  assert.equal(none.calls[0].from, TEST_PAY_TO);
  assert.equal(none.calls[0].to, DATA_SELLER_PAY_TO);
  const found = await paidTodayBase(TEST_PAY_TO, DATA_SELLER_PAY_TO, chainWith(0n, [{ tx: "0xpaidbase", block: 99_000n }]).chain);
  assert.equal(found?.tx, "0xpaidbase");
  assert.equal(found?.block, 99_000);
});

// ---- the daily job ----

// Fake chains for the job. `paid` holds the networks with a payment on chain
// today; a successful buy adds to it, so a second run sees the first one's
// payment exactly as the real chain check would.
const jobDeps = (o: { buyer?: any; base?: "ok" | "before" | "after"; celo?: "ok" | "before" | "after"; celoFunded?: boolean; baseFunded?: boolean; paid?: Set<string>; paidBaseThrows?: boolean; paidCeloThrows?: boolean } = {}) => {
  const calls = { celo: 0, base: 0, paidToday: 0, paidTodayBase: 0, briefings: 0, uri: 0 };
  const paid = o.paid ?? new Set<string>();
  const paidBaseWallets: string[] = [];
  return {
    calls,
    paid,
    paidBaseWallets,
    deps: {
      paidToday: async () => {
        calls.paidToday++;
        if (o.paidCeloThrows) throw new Error("HTTP request failed. Status: 503");
        return paid.has("celo") ? { tx: "0xcelo", block: 1, at: "2026-12-20T06:01:00.000Z" } : null;
      },
      ensureAgentUri: async () => (calls.uri++, null),
      baseBuyer: o.buyer === undefined ? null : o.buyer,
      paidTodayBase: async (w: string) => {
        calls.paidTodayBase++;
        paidBaseWallets.push(w);
        if (o.paidBaseThrows) throw new Error("HTTP request failed. Status: 503");
        return paid.has("base") ? { tx: "0xbase", block: 2, at: "2026-12-20T06:02:00.000Z" } : null;
      },
      celoFunded: async () => o.celoFunded ?? true,
      baseFunded: async () => o.baseFunded ?? true,
      buyCelo: async () => {
        calls.celo++;
        if (o.celo === "before") throw new BuyError("data seller answered 500, expected 402", true);
        if (o.celo === "after") throw new BuyError("paid request answered 402", false);
        paid.add("celo");
        return { tx: "0xcelo", block: 1, delivery: OK };
      },
      buyBase: async () => {
        calls.base++;
        if (o.base === "before") throw new BuyError("Base USDC balance 0 below price 10000", true);
        if (o.base === "after") throw new BuyError("paid request on Base answered 402", false);
        paid.add("base");
        return { tx: "0xbase", block: 2, delivery: OK };
      },
      buildBriefings: async () => (calls.briefings++, 7),
    },
  };
};
const buyer = privateKeyToAccount(generatePrivateKey());

test("daily job without a Base buyer: Celo only, Base never read (unchanged behaviour)", async () => {
  for (const day of [BASE_DAY, CELO_DAY]) {
    const { deps, calls } = jobDeps();
    const r = await quiet(() => runDailyJob(session(), () => at(day), deps));
    assert.equal(r.status, "paid");
    assert.equal(r.network, "celo");
    assert.equal(r.tx, "0xcelo");
    assert.equal(r.amount, "0.01 USDT");
    assert.equal(r.seller, "Chainstack Celo RPC via buy");
    assert.equal(r.delivery?.status, "ok");
    assert.equal(r.cities, 7);
    assert.deepEqual(r.purchases?.map((p) => [p.network, p.status]), [["celo", "paid"], ["base", "skipped"]]);
    assert.deepEqual(calls, { celo: 1, base: 0, paidToday: 1, paidTodayBase: 0, briefings: 1, uri: 1 });
  }
});

test("daily job without a Base buyer: Celo already paid -> already-paid, nothing bought (unchanged)", async () => {
  const { deps, calls } = jobDeps({ paid: new Set(["celo"]) });
  const r = await quiet(() => runDailyJob(session(), () => at(BASE_DAY), deps));
  assert.equal(r.status, "already-paid");
  assert.equal(r.network, "celo");
  assert.equal(r.at, "2026-12-20T06:01:00.000Z");
  assert.deepEqual(calls, { celo: 0, base: 0, paidToday: 1, paidTodayBase: 0, briefings: 0, uri: 0 });
});

test("regression: with a Base buyer, both networks pay on the same day (every day), briefings built once", async () => {
  for (const day of [BASE_DAY, CELO_DAY, "2026-12-22"]) {
    const a = jobDeps({ buyer });
    const r = await quiet(() => runDailyJob(session(), () => at(day), a.deps));
    assert.equal(r.status, "paid");
    assert.deepEqual(a.calls, { celo: 1, base: 1, paidToday: 1, paidTodayBase: 2, briefings: 1, uri: 1 });
    assert.deepEqual(r.purchases?.map((p) => [p.network, p.status, p.tx, p.amount]), [
      ["celo", "paid", "0xcelo", "0.01 USDT"],
      ["base", "paid", "0xbase", "0.01 USDC"],
    ]);
    // The single-purchase fields show the last successful purchase.
    assert.equal(r.network, "base");
    assert.equal(r.tx, "0xbase");
    assert.equal(r.block, 2);
    assert.equal(r.amount, "0.01 USDC");
    assert.equal(r.seller, "Chainstack Celo RPC via buy (paid on Base)");
    assert.equal(r.delivery?.status, "ok");
    assert.equal(a.paidBaseWallets[0], buyer.address, "Base check reads the dedicated buyer first");
    assert.equal(a.paidBaseWallets.length, 2, "and the agent wallet, for rotation day");
    // A second run the same day (restart) pays nothing on either network.
    const again = jobDeps({ buyer, paid: a.paid });
    const r2 = await quiet(() => runDailyJob(session(), () => at(day) + 3600_000, again.deps));
    assert.equal(r2.status, "already-paid");
    assert.equal(again.calls.celo + again.calls.base, 0);
    assert.deepEqual(r2.purchases?.map((p) => p.status), ["already-paid", "already-paid"]);
  }
});

test("regression: already paid on one network only pays the other", async () => {
  const celoDone = jobDeps({ buyer, paid: new Set(["celo"]) });
  const r = await quiet(() => runDailyJob(session(), () => at("2026-12-23"), celoDone.deps));
  assert.equal(r.status, "paid");
  assert.equal(celoDone.calls.celo, 0, "Celo not paid twice");
  assert.equal(celoDone.calls.base, 1);
  assert.equal(r.network, "base");
  assert.deepEqual(r.purchases?.map((p) => [p.network, p.status]), [["celo", "already-paid"], ["base", "paid"]]);
  const baseDone = jobDeps({ buyer, paid: new Set(["base"]) });
  const r2 = await quiet(() => runDailyJob(session(), () => at("2026-12-23"), baseDone.deps));
  assert.equal(r2.status, "paid");
  assert.equal(baseDone.calls.base, 0, "Base not paid twice");
  assert.equal(baseDone.calls.celo, 1);
  assert.equal(baseDone.calls.paidTodayBase, 1, "found on the buyer, wallet check skipped");
  assert.equal(r2.network, "celo");
  assert.equal(r2.tx, "0xcelo");
  assert.deepEqual(r2.purchases?.map((p) => [p.network, p.status]), [["celo", "paid"], ["base", "already-paid"]]);
});

test("regression: one network failing does not stop the other; the retry does not re-pay", async () => {
  for (const failing of ["celo", "base"] as const) {
    for (const when of ["before", "after"] as const) {
      const day = "2026-12-26";
      const paid = new Set<string>();
      const first = jobDeps({ buyer, paid, [failing]: when });
      const r = await quiet(() => runDailyJob(session(), () => at(day), first.deps));
      const other = failing === "celo" ? "base" : "celo";
      assert.equal(r.status, "failed", `${failing} ${when}`);
      assert.equal(first.calls[other], 1, `${other} still paid when ${failing} fails ${when} payment`);
      assert.ok(paid.has(other) && !paid.has(failing));
      assert.match(r.error!, new RegExp(`^${failing}: `));
      assert.ok(r.nextRetryAt && Date.parse(r.nextRetryAt) - Date.parse(r.at) === RETRY_MS);
      assert.equal(r.network, other, "the successful purchase stays visible");
      assert.equal(first.calls.briefings, 1);
      // Retry 31 minutes later: the paid network is found on chain and skipped.
      const retry = jobDeps({ buyer, paid });
      const r2 = await quiet(() => runDailyJob(session(), () => at(day) + 31 * 60_000, retry.deps));
      assert.equal(r2.status, "paid");
      assert.equal(retry.calls[other], 0, `${other} not paid twice on retry`);
      assert.equal(retry.calls[failing], 1);
      assert.deepEqual(r2.purchases?.map((p) => [p.network, p.status]), failing === "celo" ? [["celo", "paid"], ["base", "already-paid"]] : [["celo", "already-paid"], ["base", "paid"]]);
    }
  }
});

test("daily job: a payment sent but failed, then found on chain, is never paid again", async () => {
  // Base fails after sending; the payment did land, so the retry finds it.
  const day = "2026-12-28";
  const first = jobDeps({ buyer, base: "after" });
  const r = await quiet(() => runDailyJob(session(), () => at(day), first.deps));
  assert.equal(r.status, "failed");
  const landed = jobDeps({ buyer, paid: new Set(["celo", "base"]) });
  const r2 = await quiet(() => runDailyJob(session(), () => at(day) + 31 * 60_000, landed.deps));
  assert.equal(r2.status, "already-paid");
  assert.equal(landed.calls.base + landed.calls.celo, 0);
});

test("daily job: an unreadable chain fails only that network, never a blind payment there", async () => {
  const b = jobDeps({ buyer, paidBaseThrows: true });
  const r = await quiet(() => runDailyJob(session(), () => at("2027-01-01"), b.deps));
  assert.equal(r.status, "failed");
  assert.equal(b.calls.base, 0, "no Base payment without the Base check");
  assert.equal(b.calls.celo, 1, "Celo still paid");
  assert.match(r.error!, /^base: HTTP request failed/);
  const c = jobDeps({ buyer, paidCeloThrows: true });
  const r2 = await quiet(() => runDailyJob(session(), () => at("2027-01-01"), c.deps));
  assert.equal(r2.status, "failed");
  assert.equal(c.calls.celo, 0, "no Celo payment without the Celo check");
  assert.equal(c.calls.base, 1, "Base still paid");
});

test("daily job: a network short of funds is skipped, not failed", async () => {
  const celoLow = jobDeps({ buyer, celoFunded: false });
  const r = await quiet(() => runDailyJob(session(), () => at("2026-12-25"), celoLow.deps));
  assert.equal(r.status, "paid");
  assert.equal(r.network, "base");
  assert.equal(celoLow.calls.celo, 0);
  assert.deepEqual(r.purchases?.map((p) => [p.network, p.status]), [["celo", "skipped"], ["base", "paid"]]);
  const baseLow = jobDeps({ buyer, baseFunded: false });
  const r2 = await quiet(() => runDailyJob(session(), () => at("2026-12-25"), baseLow.deps));
  assert.equal(r2.status, "paid");
  assert.equal(r2.network, "celo");
  assert.equal(baseLow.calls.base, 0);
  // Neither can pay: the run fails (and retries), as before.
  const none = jobDeps({ buyer, celoFunded: false, baseFunded: false });
  const r3 = await quiet(() => runDailyJob(session(), () => at("2026-12-25"), none.deps));
  assert.equal(r3.status, "failed");
  assert.match(r3.error!, /no network can pay today/);
  assert.equal(none.calls.celo + none.calls.base, 0);
});

test("summarizeRun: status from the per-network results; single-purchase fields from the last success", () => {
  const p = (network: "celo" | "base", status: any, extra: any = {}) => ({ network, status, ...extra });
  assert.equal(summarizeRun("2026-12-20", [p("celo", "paid", { tx: "0xc" }), p("base", "skipped")]).status, "paid");
  assert.equal(summarizeRun("2026-12-20", [p("celo", "already-paid", { tx: "0xc", at: "2026-12-20T06:00:00.000Z" }), p("base", "skipped")]).at, "2026-12-20T06:00:00.000Z");
  const f = summarizeRun("2026-12-20", [p("celo", "paid", { tx: "0xc", amount: "0.01 USDT" }), p("base", "failed", { error: "boom" })]);
  assert.equal(f.status, "failed");
  assert.equal(f.error, "base: boom");
  assert.equal(f.tx, "0xc");
  assert.equal(f.network, "celo");
  // A new payment is shown over an earlier one found on chain.
  assert.equal(summarizeRun("2026-12-20", [p("celo", "paid", { tx: "0xc" }), p("base", "already-paid", { tx: "0xb" })]).tx, "0xc");
});

// ---- /ledger ----

test("/ledger: a Base purchase from the seller is labelled and counted under base", () => {
  const celo = { wallet: TEST_PAY_TO, checkedAt: "x", source: "celo", stale: false, totals: { sales: 0, purchases: 1, earned: "0.00", spent: "0.01", net: "-0.01" }, entries: [{ kind: "purchase", token: "USDT", amount: "0.01", counterparty: DATA_SELLER_PAY_TO, label: "Chainstack Celo RPC via buy", via: "x402", tx: "0xc", block: 1, at: "2026-12-19T06:36:00.000Z" }], note: "" } as any;
  const base = { entries: [{ kind: "purchase", token: "USDC", amount: "0.01", counterparty: DATA_SELLER_PAY_TO, via: "x402", network: "base", tx: "0xb", block: 2, at: "2026-12-20T06:36:00.000Z" }], stale: false, complete: true } as any;
  const l = mergeBase(celo, base)!;
  assert.equal(l.totals.purchases, 2);
  assert.equal(l.byNetwork!.base.purchases, 1);
  assert.equal(l.byNetwork!.celo.purchases, 1);
  assert.equal(l.entries[0].network, "base");
  assert.equal(l.entries[0].label, "Chainstack Celo RPC via buy");
});

// ---- Telegram 409 during a deploy (log clean-up) ----

test("telegram: a 409 from the deploy overlap is logged once as a handover, not as a failure", async () => {
  const logs: string[] = [];
  let n = 0;
  const f = (async (u: any) => {
    const method = String(u).split("/").pop();
    if (method === "getMe") return Response.json({ ok: true, result: { username: "Bot" } });
    if (++n <= 2) return Response.json({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" }, { status: 409 });
    return Response.json({ ok: true, result: [] });
  }) as typeof fetch;
  const h = TG.startTelegram({ token: "123:abc", channel: "@x" } as any, { fetch: f, log: (m) => logs.push(m), sleep: async () => {}, poll: false, tick: false, today: async () => ({ markets: [] }) as any })!;
  await h.pollOnce();
  await h.pollOnce();
  await h.pollOnce();
  const conflict = logs.filter((l) => /another instance is polling/.test(l));
  assert.equal(conflict.length, 1);
  assert.ok(!logs.some((l) => /getUpdates failed/.test(l)));
  // Real errors are still reported as failures.
  const logs2: string[] = [];
  const g = (async () => { throw new Error("connect ECONNREFUSED"); }) as typeof fetch;
  const h2 = TG.startTelegram({ token: "123:abc", channel: "@x" } as any, { fetch: g, log: (m) => logs2.push(m), sleep: async () => {}, poll: false, tick: false, today: async () => ({ markets: [] }) as any })!;
  await h2.pollOnce();
  assert.ok(logs2.some((l) => l.startsWith("telegram: getUpdates failed")));
});

test("Base buyer: an invalid-scalar key turns Base off with a static reason, never throws or echoes", () => {
  const zero = `0x${"00".repeat(32)}`;
  const r = loadBaseBuyer({ AGENT_BASE_BUYER_PRIVATE_KEY: zero });
  assert.equal(r.account, null);
  assert.match(r.reason!, /not a valid private key/);
  assert.ok(!r.reason!.includes(zero.slice(2)));
  const fb = loadBaseBuyer({ AGENT_SESSION_PRIVATE_KEY: zero });
  assert.equal(fb.account, null);
  assert.ok(!fb.reason!.includes(zero.slice(2)));
});

test("job history keeps the per-network purchases of a day's report", async () => {
  const { parseJob } = await import("../src/job-history.js");
  const tx = `0x${"ab".repeat(32)}`;
  const j = parseJob({
    date: "2026-12-20",
    status: "paid",
    at: "2026-12-20T06:05:00.000Z",
    tx,
    purchases: [
      { network: "celo", status: "paid", tx, block: 5, at: "2026-12-20T06:04:00.000Z", delivery: { status: "ok" } },
      { network: "base", status: "failed", error: "boom" },
      { network: "solana", status: "paid" },
    ],
  })!;
  assert.deepEqual(j.entry.purchases, [
    { network: "celo", status: "paid", tx, block: 5, at: "2026-12-20T06:04:00.000Z", delivery: { status: "ok" } },
    { network: "base", status: "failed", error: "boom" },
  ]);
});

test("startup log says one purchase on each network per UTC day, not alternating", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/agent-job.ts", import.meta.url), "utf8");
  assert.match(src, /daily job: pays on Celo and Base, one purchase on each per UTC day \(Base on, signs with \$\{b\.account\.address\}/);
  assert.doesNotMatch(src, /alternating/);
  assert.match(src, /`daily job: pays on Celo; Base off \(\$\{b\.reason\}\)`/);
});
