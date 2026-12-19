// The daily data purchase on Base and Celo: network choice, fallback, and the
// one-purchase-a-day rule across both chains. All offline: no key is real, no
// request leaves the process, nothing is paid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyTypedData, getAddress, type Address } from "viem";
import { setTestEnv, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { chooseBuyNetworks, preferredNetwork, dayNumber } = await import("../src/buy-network.js");
const { loadBaseBuyer, selectBaseRequirement, signBasePayment, buyBlockNumberBase, paidTodayBase, BuyError, DATA_SELLER_BASE_URL, BASE_MAX_PRICE } = await import("../src/base-buy.js");
const { runDailyJob, DATA_SELLER_PAY_TO, failedNetworksToday } = await import("../src/agent-job.js");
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

// ---- network choice ----

test("network choice: days alternate deterministically, Base on odd days (2026-12-20 is a Base day)", () => {
  assert.equal(preferredNetwork(BASE_DAY), "base");
  assert.equal(preferredNetwork(CELO_DAY), "celo");
  assert.equal(dayNumber(CELO_DAY) - dayNumber(BASE_DAY), 1);
  assert.deepEqual(chooseBuyNetworks(BASE_DAY, { celo: true, base: true }), ["base", "celo"]);
  assert.deepEqual(chooseBuyNetworks(CELO_DAY, { celo: true, base: true }), ["celo", "base"]);
});

test("network choice: only networks that can pay; a network that failed today goes last", () => {
  assert.deepEqual(chooseBuyNetworks(BASE_DAY, { celo: true, base: false }), ["celo"]);
  assert.deepEqual(chooseBuyNetworks(CELO_DAY, { celo: false, base: true }), ["base"]);
  assert.deepEqual(chooseBuyNetworks(BASE_DAY, { celo: false, base: false }), []);
  assert.deepEqual(chooseBuyNetworks(BASE_DAY, { celo: true, base: true }, new Set(["base"] as const)), ["celo", "base"]);
  assert.deepEqual(chooseBuyNetworks(CELO_DAY, { celo: true, base: true }, new Set(["celo"] as const)), ["base", "celo"]);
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
  const secondsToday = 8 * 3600;
  assert.equal(none.calls[0].toBlock, 100_000n);
  assert.equal(none.calls.at(-1).fromBlock, 100_000n - BigInt(secondsToday / 2 + 60));
  assert.equal(none.calls[0].from, TEST_PAY_TO);
  assert.equal(none.calls[0].to, DATA_SELLER_PAY_TO);
  const found = await paidTodayBase(TEST_PAY_TO, DATA_SELLER_PAY_TO, chainWith(0n, [{ tx: "0xpaidbase", block: 99_000n }]).chain);
  assert.equal(found?.tx, "0xpaidbase");
  assert.equal(found?.block, 99_000);
});

// ---- the daily job ----

const jobDeps = (o: { buyer?: any; base?: "ok" | "before" | "after"; celo?: "ok" | "before"; celoFunded?: boolean; paidBase?: any; paidBaseThrows?: boolean } = {}) => {
  const calls = { celo: 0, base: 0, paidTodayBase: 0 };
  const paidBaseWallets: string[] = [];
  return {
    calls,
    paidBaseWallets,
    deps: {
      paidToday: async () => null,
      ensureAgentUri: async () => null,
      baseBuyer: o.buyer === undefined ? null : o.buyer,
      paidTodayBase: async (w: string) => {
        calls.paidTodayBase++;
        paidBaseWallets.push(w);
        if (o.paidBaseThrows) throw new Error("HTTP request failed. Status: 503");
        return o.paidBase ?? null;
      },
      celoFunded: async () => o.celoFunded ?? true,
      buyCelo: async () => {
        calls.celo++;
        if (o.celo === "before") throw new BuyError("data seller answered 500, expected 402", true);
        return { tx: "0xcelo", block: 1, delivery: OK };
      },
      buyBase: async () => {
        calls.base++;
        if (o.base === "before") throw new BuyError("Base USDC balance 0 below price 10000", true);
        if (o.base === "after") throw new BuyError("paid request on Base answered 402", false);
        return { tx: "0xbase", block: 2, delivery: OK };
      },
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
    assert.equal(r.amount, "0.01 USDT");
    assert.equal(r.seller, "Chainstack Celo RPC via buy");
    assert.deepEqual(calls, { celo: 1, base: 0, paidTodayBase: 0 });
  }
});

test("daily job: Base is chosen on its day when accepted and funded; Celo on the other day", async () => {
  const a = jobDeps({ buyer });
  const r = await quiet(() => runDailyJob(session(), () => at("2026-12-22"), a.deps));
  assert.equal(r.status, "paid");
  assert.equal(r.network, "base");
  assert.equal(r.tx, "0xbase");
  assert.equal(r.amount, "0.01 USDC");
  assert.deepEqual(a.calls, { celo: 0, base: 1, paidTodayBase: 2 });
  assert.equal(a.paidBaseWallets[0], buyer.address, "already-paid check reads the dedicated buyer first");
  assert.equal(a.paidBaseWallets.length, 2, "and the agent wallet, for rotation day");
  const b = jobDeps({ buyer });
  const r2 = await quiet(() => runDailyJob(session(), () => at("2026-12-23"), b.deps));
  assert.equal(r2.network, "celo");
  assert.deepEqual(b.calls, { celo: 1, base: 0, paidTodayBase: 2 });
});

test("daily job: Celo short of USDT uses Base even on a Celo day", async () => {
  const { deps, calls } = jobDeps({ buyer, celoFunded: false });
  const r = await quiet(() => runDailyJob(session(), () => at("2026-12-25"), deps));
  assert.equal(r.network, "base");
  assert.deepEqual(calls, { celo: 0, base: 1, paidTodayBase: 2 });
});

test("daily job: Base failing before payment falls back to Celo in the same run, one purchase", async () => {
  const { deps, calls } = jobDeps({ buyer, base: "before" });
  const r = await quiet(() => runDailyJob(session(), () => at("2026-12-26"), deps));
  assert.equal(r.status, "paid");
  assert.equal(r.network, "celo");
  assert.deepEqual(calls, { celo: 1, base: 1, paidTodayBase: 2 });
});

test("daily job: no double spend when Base fails after sending; the next run checks both chains first", async () => {
  const day = "2026-12-28";
  const first = jobDeps({ buyer, base: "after" });
  const r = await quiet(() => runDailyJob(session(), () => at(day), first.deps));
  assert.equal(r.status, "failed");
  assert.deepEqual(first.calls, { celo: 0, base: 1, paidTodayBase: 2 }, "no Celo payment in the same run");
  assert.ok(failedNetworksToday(day).has("base"));
  // If the Base payment did land, the retry finds it and pays nothing.
  const landed = jobDeps({ buyer, paidBase: { tx: "0xbase", block: 2, at: "2026-12-28T08:00:05.000Z" } });
  const r2 = await quiet(() => runDailyJob(session(), () => at(day) + 31 * 60_000, landed.deps));
  assert.equal(r2.status, "already-paid");
  assert.equal(r2.network, "base");
  assert.equal(r2.amount, "0.01 USDC");
  assert.deepEqual(landed.calls, { celo: 0, base: 0, paidTodayBase: 1 }, "found on the buyer, wallet check skipped");
  // If it did not, the retry falls back to Celo first.
  const retry = jobDeps({ buyer });
  const r3 = await quiet(() => runDailyJob(session(), () => at(day) + 31 * 60_000, retry.deps));
  assert.equal(r3.network, "celo");
  assert.deepEqual(retry.calls, { celo: 1, base: 0, paidTodayBase: 2 });
});

test("daily job: a payment already made on Celo or Base today means no purchase anywhere", async () => {
  const celoPaid = jobDeps({ buyer });
  const r = await quiet(() => runDailyJob(session(), () => at("2026-12-30"), { ...celoPaid.deps, paidToday: async () => ({ tx: "0xc", block: 1 }) }));
  assert.equal(r.status, "already-paid");
  assert.equal(r.network, "celo");
  assert.deepEqual(celoPaid.calls, { celo: 0, base: 0, paidTodayBase: 0 });
  const basePaid = jobDeps({ buyer, paidBase: { tx: "0xb", block: 2 } });
  const r2 = await quiet(() => runDailyJob(session(), () => at("2026-12-30"), basePaid.deps));
  assert.equal(r2.status, "already-paid");
  assert.equal(r2.network, "base");
  assert.deepEqual(basePaid.calls, { celo: 0, base: 0, paidTodayBase: 1 });
});

test("daily job: Base unreadable fails the run before paying anywhere", async () => {
  const { deps, calls } = jobDeps({ buyer, paidBaseThrows: true });
  const r = await quiet(() => runDailyJob(session(), () => at("2027-01-01"), deps));
  assert.equal(r.status, "failed");
  assert.equal(r.tx, undefined);
  assert.deepEqual(calls, { celo: 0, base: 0, paidTodayBase: 1 }, "first Base read throws, run fails before paying");
});

test("daily job: a Celo error after sending is not retried on Base in the same run", async () => {
  const { deps, calls } = jobDeps({ buyer });
  deps.buyCelo = async () => { calls.celo++; throw new BuyError("paid request answered 402", false); };
  const r = await quiet(() => runDailyJob(session(), () => at("2027-01-02"), deps));
  assert.equal(r.status, "failed");
  assert.match(r.error!, /answered 402/);
  assert.deepEqual(calls, { celo: 1, base: 0, paidTodayBase: 2 });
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
