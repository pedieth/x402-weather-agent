// MiniPay: the page, the onchain check behind POST /minipay/briefing, replay
// protection, and MiniPay sales in the ledger. Offline: the chain is a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData, encodeEventTopics, encodeAbiParameters, erc20Abi, type Address, type Hash } from "viem";
import { setTestEnv, mockFacilitator, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { RedeemedStore, verifyMiniPayPayment, REDEEM_WINDOW_MS, blockscoutChainReader, withFallback } = await import("../src/minipay.js");
const { toEntries, summarize } = await import("../src/ledger.js");
const { USDC, USDT } = await import("../src/config.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const PAYER = "0x576099D18f380677E341C1915bcD7d7791e11Ee0" as Address;
const OTHER = "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B" as Address;
const NOW = Date.UTC(2026, 11, 6, 6, 0, 0);
const hash = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as Hash;

interface FakeTx {
  token?: Address;
  to?: Address;
  amount?: bigint;
  input?: `0x${string}`;
  status?: "success" | "reverted";
  ageMs?: number;
  logTo?: Address;
  logValue?: bigint;
}

// A fake Celo: each hash maps to one transaction, its receipt and its block time.
function fakeChain(txs: Record<string, FakeTx>, opts: { failRpc?: boolean } = {}) {
  const calls = { tx: 0, receipt: 0, block: 0 };
  const get = (h: string) => txs[h.toLowerCase()];
  return {
    calls,
    reader: {
      async getTransaction(h: Hash) {
        calls.tx++;
        if (opts.failRpc) throw new Error("rpc down");
        const t = get(h);
        if (!t) return null;
        const token = t.token ?? USDT;
        const input = t.input ?? encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [t.to ?? TEST_PAY_TO, t.amount ?? 10000n] });
        return { to: token, input, from: PAYER };
      },
      async getTransactionReceipt(h: Hash) {
        calls.receipt++;
        if (opts.failRpc) throw new Error("rpc down");
        const t = get(h);
        if (!t) return null;
        const token = t.token ?? USDT;
        const topics = encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: PAYER, to: t.logTo ?? t.to ?? TEST_PAY_TO } });
        const data = encodeAbiParameters([{ type: "uint256" }], [t.logValue ?? t.amount ?? 10000n]);
        return { status: t.status ?? "success", blockNumber: BigInt(h.length), logs: [{ address: token, topics, data }] } as any;
      },
      async getBlockTimestamp() {
        calls.block++;
        return 0; // replaced below per test via ageMs
      },
    },
  };
}

// The block timestamp follows the single tx under test.
function chainFor(h: string, t: FakeTx, opts: { failRpc?: boolean } = {}) {
  const c = fakeChain({ [h.toLowerCase()]: t }, opts);
  c.reader.getBlockTimestamp = async () => Math.floor((NOW - (t.ageMs ?? 60_000)) / 1000);
  return c;
}

const briefings: string[] = [];
const fakeBriefing = async (city: string) => {
  briefings.push(city);
  return { city, unit: "F", currentTemp: 70, todayMax: 75, todayMin: 60, tomorrowMax: 74, tomorrowMin: 61, note: "test" };
};

function appWith(chain: any, extra: Record<string, unknown> = {}) {
  const { facilitator } = mockFacilitator("eip155:42220");
  return createApp({ facilitator, briefing: fakeBriefing, chain, now: () => NOW, redeemed: new RedeemedStore(REDEEM_WINDOW_MS, 5000, () => NOW), ...extra });
}
const redeem = (app: any, body: unknown) =>
  app.request("/minipay/briefing", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("GET /minipay is a light MiniPay page: auto-connect, USDT first, no address shown, operator line", async () => {
  const app = appWith(chainFor(hash(1), {}).reader);
  const res = await app.request("/minipay");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("isMiniPay"), "detects MiniPay");
  assert.ok(html.includes("eth_requestAccounts"), "connects on load");
  assert.ok(!/connect wallet/i.test(html), "no connect button");
  assert.ok(!html.includes("personal_sign") && !html.includes("eth_signTypedData"), "no message signing");
  assert.ok(html.indexOf(USDT) < html.indexOf(USDC), "USDT is tried first");
  assert.ok(html.includes("0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72"), "USDT fee adapter for the network fee");
  assert.ok(html.includes("network fee") && !/\bgas\b/i.test(html.replace(/eth_estimateGas|eth_gasPrice/g, "")), "says network fee, not gas");
  assert.ok(html.includes("link.minipay.xyz/add_cash"), "deposit link on a shortfall");
  assert.ok(html.includes("not by Opera or MiniPay"), "operator line");
  for (const a of ["#about", "#how", "/terms", "#privacy", "/issues"]) assert.ok(html.includes(a), `footer links ${a}`);
  assert.ok(!html.includes("\u2014") && !html.includes("\u2013"), "no long dashes");
  assert.ok(html.length < 20_000, `page stays light (${html.length} bytes)`);
});

test("a valid $0.01 USDT transfer returns the briefing once, then 409", async () => {
  briefings.length = 0;
  const h = hash(2);
  const app = appWith(chainFor(h, {}).reader);
  const ok = await redeem(app, { tx: h, city: "london" });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.city, "London");
  assert.equal(ok.headers.get("x-payment-tx"), h);
  assert.deepEqual(briefings, ["London"]);
  const again = await redeem(app, { tx: h.toUpperCase().replace("0X", "0x"), city: "NYC" });
  assert.equal(again.status, 409);
  assert.deepEqual(briefings, ["London"], "no second briefing");
});

test("USDC works too, and an overpayment is accepted", async () => {
  const h = hash(3);
  const app = appWith(chainFor(h, { token: USDC, amount: 25000n }).reader);
  assert.equal((await redeem(app, { tx: h, city: "Miami" })).status, 200);
});

test("rejects bad input before any chain read", async () => {
  const c = chainFor(hash(4), {});
  const app = appWith(c.reader);
  assert.equal((await redeem(app, { tx: "0x1234", city: "NYC" })).status, 400);
  assert.equal((await redeem(app, { tx: hash(4), city: "Gotham" })).status, 400);
  assert.equal((await app.request("/minipay/briefing", { method: "POST", body: "not json" })).status, 400);
  assert.deepEqual(c.calls, { tx: 0, receipt: 0, block: 0 });
});

test("rejects transfers that are not a $0.01 payment to the agent", async () => {
  const cases: [string, FakeTx, number][] = [
    ["wrong recipient", { to: OTHER }, 402],
    ["below price", { amount: 9999n }, 402],
    ["not a stablecoin", { token: OTHER }, 402],
    ["reverted", { status: "reverted" }, 402],
    ["x402 settlement replay", { input: encodeFunctionData({ abi: erc20Abi, functionName: "transferFrom", args: [PAYER, TEST_PAY_TO, 10000n] }) }, 402],
    ["log does not match the call", { logTo: OTHER }, 402],
    ["older than the window", { ageMs: REDEEM_WINDOW_MS + 1000 }, 410],
  ];
  let n = 10;
  for (const [name, t, status] of cases) {
    const h = hash(n++);
    const res = await redeem(appWith(chainFor(h, t).reader), { tx: h, city: "NYC" });
    assert.equal(res.status, status, name);
    assert.ok(typeof (await res.json()).error === "string", `${name} has an error message`);
  }
});

test("a bogus hash is a clean 404, an RPC outage is 503, and both can be retried", async () => {
  const h = hash(30);
  const store = new RedeemedStore(REDEEM_WINDOW_MS, 5000, () => NOW);
  const missing = await redeem(appWith(fakeChain({}).reader, { redeemed: store }), { tx: h, city: "NYC" });
  assert.equal(missing.status, 404);
  const down = await redeem(appWith(chainFor(h, {}, { failRpc: true }).reader, { redeemed: store }), { tx: h, city: "NYC" });
  assert.equal(down.status, 503);
  const later = await redeem(appWith(chainFor(h, {}).reader, { redeemed: store }), { tx: h, city: "NYC" });
  assert.equal(later.status, 200, "a failed check does not burn the payment");
});

test("if the weather upstream fails, the payment stays valid for a retry", async () => {
  const h = hash(31);
  const store = new RedeemedStore(REDEEM_WINDOW_MS, 5000, () => NOW);
  const failing = async () => {
    throw new Error("upstream down");
  };
  const first = await redeem(appWith(chainFor(h, {}).reader, { redeemed: store, briefing: failing }), { tx: h, city: "NYC" });
  assert.equal(first.status, 502);
  const second = await redeem(appWith(chainFor(h, {}).reader, { redeemed: store }), { tx: h, city: "NYC" });
  assert.equal(second.status, 200);
});

test("two requests racing on one transaction get one briefing", async () => {
  const h = hash(32);
  const app = appWith(chainFor(h, {}).reader);
  const [a, b] = await Promise.all([redeem(app, { tx: h, city: "NYC" }), redeem(app, { tx: h, city: "NYC" })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
});

test("the redeemed set is bounded and forgets entries older than twice the window", () => {
  let now = NOW;
  const store = new RedeemedStore(1000, 3, () => now);
  for (let i = 0; i < 5; i++) assert.equal(store.claim(hash(100 + i)), true);
  assert.equal(store.size, 3, "capped");
  assert.equal(store.has(hash(104)), true);
  assert.equal(store.claim(hash(104)), false);
  now += 2001;
  store.claim(hash(200));
  assert.equal(store.size, 1, "old entries pruned");
});

test("verifyMiniPayPayment reports the token, amount and payer", async () => {
  const h = hash(40);
  const r = await verifyMiniPayPayment(h, { payTo: TEST_PAY_TO as Address, chain: chainFor(h, { token: USDC }).reader, now: () => NOW });
  assert.deepEqual(r, { ok: true, token: "USDC", amount: 10000n, payer: PAYER });
});

test("the x402 route is unchanged: /briefing still answers 402 and / lists /minipay", async () => {
  const app = appWith(chainFor(hash(1), {}).reader);
  assert.equal((await app.request("/briefing?city=NYC")).status, 402);
  const info = await (await app.request("/")).json();
  assert.ok(info.routes["GET /minipay"]);
  assert.ok(info.routes["POST /minipay/briefing"]);
});

test("ledger counts a direct $0.01 transfer as a MiniPay sale, not wallet funding", () => {
  const item = (o: { value: string; method: string; tx: number; from?: string; to?: string }) => ({
    from: { hash: o.from ?? PAYER },
    to: { hash: o.to ?? TEST_PAY_TO },
    token: { address_hash: USDT },
    total: { value: o.value, decimals: "6" },
    method: o.method,
    transaction_hash: hash(o.tx),
    log_index: 0,
    block_number: 1000 - o.tx,
    timestamp: "2026-12-06T06:00:00.000Z",
  });
  const entries = toEntries(
    [
      item({ value: "10000", method: "transfer", tx: 1 }), // MiniPay sale
      item({ value: "485000", method: "transfer", tx: 2 }), // funding
      item({ value: "10000", method: "transferWithAuthorization", tx: 3 }), // x402 sale
      item({ value: "10000", method: "transfer", tx: 4, from: TEST_PAY_TO, to: OTHER }), // outgoing plain transfer
    ],
    TEST_PAY_TO as Address,
  );
  assert.deepEqual(
    entries.map((e) => [e.kind, e.via, e.label ?? null, e.tx]),
    [
      ["sale", "minipay", "MiniPay transfer", hash(1)],
      ["sale", "x402", null, hash(3)],
    ],
  );
  const l = summarize(entries, TEST_PAY_TO as Address);
  assert.equal(l.totals.sales, 2);
  assert.equal(l.totals.earned, "0.02");
  assert.ok(l.note.includes("MiniPay"));
});

// Blockscout fallback: Forno has answered "receipt not found" for a transaction
// it still returns, so the reader falls back to the explorer API. Fake fetch.
function fakeBlockscout(pages: Record<string, any>) {
  const seen: string[] = [];
  const f = (async (u: any) => {
    const path = String(u).replace("https://bs.test/api/v2", "");
    seen.push(path);
    const body = pages[path];
    if (body === undefined) return new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
    if (body instanceof Error) return new Response("boom", { status: 500 });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: f, seen };
}

function blockscoutPages(h: string, o: { to?: Address; amount?: bigint; ageMs?: number; result?: string; pending?: boolean } = {}) {
  const amount = o.amount ?? 10000n;
  const input = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [o.to ?? TEST_PAY_TO, amount] });
  return {
    [`/transactions/${h}`]: {
      status: o.result && o.result !== "success" ? "error" : "ok",
      result: o.result ?? "success",
      block_number: o.pending ? null : 555,
      from: { hash: PAYER },
      to: { hash: USDT },
      raw_input: input,
    },
    [`/transactions/${h}/token-transfers`]: {
      items: [{ token: { address_hash: USDT }, from: { hash: PAYER }, to: { hash: o.to ?? TEST_PAY_TO }, total: { value: String(amount), decimals: "6" } }],
    },
    "/blocks/555": { height: 555, timestamp: new Date(NOW - (o.ageMs ?? 60_000)).toISOString() },
  };
}

const emptyChain = {
  async getTransaction() {
    return null;
  },
  async getTransactionReceipt() {
    return null;
  },
  async getBlockTimestamp(): Promise<number> {
    throw new Error("rpc: block not found");
  },
};

test("blockscout reader: a valid transfer verifies from the explorer API alone", async () => {
  const h = hash(70);
  const bs = fakeBlockscout(blockscoutPages(h));
  const chain = blockscoutChainReader("https://bs.test/api/v2", bs.fetch);
  const r = await verifyMiniPayPayment(h, { payTo: TEST_PAY_TO as Address, chain, now: () => NOW });
  assert.deepEqual(r, { ok: true, token: "USDT", amount: 10000n, payer: PAYER });
});

test("blockscout reader: unknown is not found, pending is not found, reverted is refused, old is 410", async () => {
  const pay = (chain: any) => verifyMiniPayPayment(hash(71), { payTo: TEST_PAY_TO as Address, chain, now: () => NOW });
  const reader = (pages: any) => blockscoutChainReader("https://bs.test/api/v2", fakeBlockscout(pages).fetch);
  assert.equal(((await pay(reader({}))) as any).status, 404);
  assert.equal(((await pay(reader(blockscoutPages(hash(71), { pending: true })))) as any).status, 404);
  assert.equal(((await pay(reader(blockscoutPages(hash(71), { result: "execution reverted" })))) as any).status, 402);
  assert.equal(((await pay(reader(blockscoutPages(hash(71), { ageMs: REDEEM_WINDOW_MS + 60_000 })))) as any).status, 410);
  assert.equal(((await pay(reader(blockscoutPages(hash(71), { to: OTHER })))) as any).status, 402);
});

test("fallback: Forno's missing receipt and block are read from Blockscout", async () => {
  const h = hash(72);
  const bs = fakeBlockscout(blockscoutPages(h));
  const chain = withFallback(emptyChain, blockscoutChainReader("https://bs.test/api/v2", bs.fetch));
  const r = await verifyMiniPayPayment(h, { payTo: TEST_PAY_TO as Address, chain, now: () => NOW });
  assert.equal(r.ok, true);
  assert.ok(bs.seen.includes("/blocks/555"));
});

test("fallback: Blockscout is not called when Forno answers", async () => {
  const h = hash(73);
  const bs = fakeBlockscout({});
  const chain = withFallback(chainFor(h, {}).reader, blockscoutChainReader("https://bs.test/api/v2", bs.fetch));
  const r = await verifyMiniPayPayment(h, { payTo: TEST_PAY_TO as Address, chain, now: () => NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(bs.seen, []);
});

test("fallback: both sources down is a 503, Forno down with Blockscout up still works", async () => {
  const h = hash(74);
  const down = chainFor(h, {}, { failRpc: true }).reader;
  const bsDown = blockscoutChainReader("https://bs.test/api/v2", fakeBlockscout({ [`/transactions/${h}`]: new Error("x") }).fetch);
  const r1 = await verifyMiniPayPayment(h, { payTo: TEST_PAY_TO as Address, chain: withFallback(down, bsDown), now: () => NOW });
  assert.deepEqual([r1.ok, (r1 as any).status], [false, 503]);
  const bsUp = blockscoutChainReader("https://bs.test/api/v2", fakeBlockscout(blockscoutPages(h)).fetch);
  const r2 = await verifyMiniPayPayment(h, { payTo: TEST_PAY_TO as Address, chain: withFallback(down, bsUp), now: () => NOW });
  assert.equal(r2.ok, true);
});

test("fallback: through the app, a hash neither source knows is a clean 404", async () => {
  const chain = withFallback(emptyChain, blockscoutChainReader("https://bs.test/api/v2", fakeBlockscout({}).fetch));
  const res = await appWith(chain).request("/minipay/briefing", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tx: hash(75), city: "NYC" }) });
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /not found/);
});

test("fallback: Forno says not found and Blockscout is blocked (403) is a clean 404, not a 503", async () => {
  const h = hash(76);
  const blocked = blockscoutChainReader("https://bs.test/api/v2", (async () => new Response("Just a moment...", { status: 403 })) as any);
  const r = await verifyMiniPayPayment(h, { payTo: TEST_PAY_TO as Address, chain: withFallback(emptyChain, blocked), now: () => NOW });
  assert.deepEqual([r.ok, (r as any).status], [false, 404]);
});
