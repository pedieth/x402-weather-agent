// Capped session-key wallet and the x402 buyer. Offline: fake fetch, fake SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sessionPermissions, sessionInfo, loadSession, DailyBudget, payX402, BuyError, readPaymentRequired,
  CELO_NETWORKS, celoAccepts, usd, formatUsd, checkJsonShape, type SpendCap,
} from "../src/index.js";

const USDC = CELO_NETWORKS.mainnet.usdc.address;
const USDT = CELO_NETWORKS.mainnet.usdt!.address;
const WALLET = "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51" as const;
const CAPS: SpendCap[] = [
  { token: USDC, symbol: "USDC", decimals: 6, perDay: 100000n },
  { symbol: "CELO", decimals: 18, perDay: 10n ** 17n },
];

test("sessionPermissions: extra calls, token calls, trailing calls; one daily cap per asset", () => {
  const p = sessionPermissions({ caps: CAPS, extraCalls: [{ signature: "register(string)" }], trailingCalls: [{ to: WALLET }] });
  assert.deepEqual(p.calls, [{ signature: "register(string)" }, { to: USDC }, { to: WALLET }]);
  assert.deepEqual(p.spend, [{ token: USDC, limit: 100000n, period: "day" }, { limit: 10n ** 17n, period: "day" }]);
});

test("sessionInfo: hours left, warning near expiry, expired, caps formatted", () => {
  const expiry = 2_000_000_000;
  const far = sessionInfo(expiry, CAPS, { now: (expiry - 10 * 86400) * 1000 });
  assert.equal(far.expired, false);
  assert.equal(far.warning, undefined);
  assert.deepEqual(far.caps, [{ asset: "USDC", perDay: "0.10" }, { asset: "CELO (gas)", perDay: "0.1" }]);
  const near = sessionInfo(expiry, CAPS, { now: (expiry - 3600) * 1000 });
  assert.equal(near.hoursLeft, 1);
  assert.match(near.warning!, /expires in 1 hours/);
  const gone = sessionInfo(expiry, CAPS, { now: expiry * 1000 + 1, messages: { expired: () => "custom", expiring: () => "x" } });
  assert.equal(gone.expired, true);
  assert.equal(gone.warning, "custom");
});

test("loadSession needs a 32-byte key and a positive expiry", () => {
  const signer = (k: `0x${string}`) => ({ publicKey: (`0x04${k.slice(2)}`) as `0x${string}` });
  const perms = sessionPermissions({ caps: CAPS });
  assert.equal(loadSession({ privateKey: undefined, expiry: "1", walletAddress: WALLET, permissions: perms, signerFromPrivateKey: signer }), null);
  assert.equal(loadSession({ privateKey: "0x12", expiry: "1", walletAddress: WALLET, permissions: perms, signerFromPrivateKey: signer }), null);
  assert.equal(loadSession({ privateKey: "0x" + "11".repeat(32), expiry: "abc", walletAddress: WALLET, permissions: perms, signerFromPrivateKey: signer }), null);
  const s = loadSession({ privateKey: ` 0x${"11".repeat(32)} `, expiry: "1797082677", walletAddress: WALLET, permissions: perms, signerFromPrivateKey: signer })!;
  assert.equal(s.walletAddress, WALLET);
  assert.equal(s.expiry, 1797082677);
  assert.equal(s.permissions, perms);
});

test("DailyBudget: reserve, refuse over cap, release, resets on a new UTC day", () => {
  let now = Date.UTC(2027, 0, 1, 12);
  const b = new DailyBudget({ [USDT.toLowerCase()]: 20000n }, () => now);
  assert.equal(b.reserve(USDT, 10000n), true);
  assert.equal(b.reserve(USDT, 15000n), false);
  assert.equal(b.remaining(USDT), 10000n);
  b.release(USDT, 10000n);
  assert.equal(b.remaining(USDT), 20000n);
  assert.equal(b.reserve(USDC, 1n), false, "no cap set = nothing allowed");
  b.reserve(USDT, 20000n);
  now += 86400_000;
  assert.equal(b.remaining(USDT), 20000n);
});

test("usd / formatUsd / celoAccepts", () => {
  assert.equal(usd("0.01"), 10000n);
  assert.equal(usd("1.5"), 1500000n);
  assert.throws(() => usd("0.0000001"));
  assert.equal(formatUsd(10000n), "0.01");
  assert.equal(formatUsd(-1234567n), "-1.23");
  const a = celoAccepts({ chain: "mainnet", payTo: WALLET, amount: 10000n });
  assert.equal(a.length, 2);
  assert.deepEqual(a[1], { scheme: "exact", network: "eip155:42220", payTo: WALLET, price: { asset: USDT, amount: "10000", extra: { name: "Tether USD", version: "1" } } });
  assert.equal(celoAccepts({ chain: "sepolia", payTo: WALLET, amount: "1" }).length, 1, "no USDT on Sepolia");
});

// A seller that answers 402 then 200 with a settlement header.
function fakeSeller(opts: { price?: string; assets?: string[]; headerOnly?: boolean; paidStatus?: number; body?: unknown } = {}) {
  const calls: { headers: Headers }[] = [];
  const pr = {
    x402Version: 2,
    resource: { url: "https://seller.test/data" },
    accepts: (opts.assets ?? [USDT, USDC]).map((asset) => ({ scheme: "exact", network: "eip155:42220", asset, amount: opts.price ?? "10000", payTo: "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B" })),
  };
  const f = (async (_url: any, init: any) => {
    const headers = new Headers(init?.headers);
    calls.push({ headers });
    if (!headers.get("payment-signature")) {
      return opts.headerOnly
        ? new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") } })
        : new Response(JSON.stringify(pr), { status: 402 });
    }
    return new Response(JSON.stringify(opts.body ?? { quote: "hi", generatedAt: new Date().toISOString() }), {
      status: opts.paidStatus ?? 200,
      headers: { "payment-response": Buffer.from(JSON.stringify({ transaction: "0x" + "ab".repeat(32) })).toString("base64") },
    });
  }) as typeof fetch;
  return { f, calls };
}

function fakeSdk() {
  const signed: any[] = [];
  return {
    signed,
    sdk: {
      select: (options: any[]) => options[0],
      sign: async (_s: any, req: any) => (signed.push(req), { header: "signed-header" }),
      normalizeResource: (r: any) => r,
    },
  };
}
const session = { walletAddress: WALLET, signer: {}, publicKey: "0x04" as `0x${string}`, permissions: {}, expiry: 1 };

test("payX402: pays the allowed asset, sends both payment headers, reads the tx, runs the delivery check", async () => {
  const { f, calls } = fakeSeller();
  const { sdk, signed } = fakeSdk();
  const r = await payX402({
    session, url: "https://seller.test/data", assets: [USDC], maxAmount: 20000n, fetch: f, sdk,
    check: (b) => checkJsonShape(b, { required: ["quote"], timestampField: "generatedAt" }),
  });
  assert.equal(signed.length, 1);
  assert.equal(signed[0].asset, USDC, "USDT option filtered out");
  assert.equal(signed[0].x402Version, 2);
  assert.equal(calls[1].headers.get("x-payment"), "signed-header");
  assert.equal(calls[1].headers.get("payment-signature"), "signed-header");
  assert.equal(r.tx, "0x" + "ab".repeat(32));
  assert.equal(r.amount, 10000n);
  assert.equal(r.delivery?.status, "ok");
});

test("payX402: refuses a price above maxAmount before signing (beforeSigning = true)", async () => {
  const { f } = fakeSeller({ price: "30000" });
  const { sdk, signed } = fakeSdk();
  await assert.rejects(
    payX402({ session, url: "https://seller.test/data", maxAmount: 20000n, fetch: f, sdk, labels: { seller: "data seller", max: "$0.02" } }),
    (e: any) => e instanceof BuyError && e.beforeSigning === true && /data seller price above \$0\.02, refusing/.test(e.message),
  );
  assert.equal(signed.length, 0);
});

test("payX402: the daily budget stops a second purchase and releases on a failed sign", async () => {
  const budget = new DailyBudget({ [USDT.toLowerCase()]: 15000n });
  const { f } = fakeSeller({ assets: [USDT] });
  const { sdk } = fakeSdk();
  await payX402({ session, url: "https://seller.test/data", maxAmount: 20000n, fetch: f, sdk, budget });
  await assert.rejects(payX402({ session, url: "https://seller.test/data", maxAmount: 20000n, fetch: f, sdk, budget }), /daily budget/);
  const failing = { ...sdk, sign: async () => { throw new Error("signer down"); } };
  const b2 = new DailyBudget({ [USDT.toLowerCase()]: 15000n });
  await assert.rejects(payX402({ session, url: "https://seller.test/data", maxAmount: 20000n, fetch: f, sdk: failing, budget: b2 }), /signer down/);
  assert.equal(b2.remaining(USDT), 15000n, "reservation released");
});

test("payX402: no allowed option, non-402 challenge, header-only terms, failed paid call", async () => {
  const { sdk } = fakeSdk();
  await assert.rejects(payX402({ session, url: "u", assets: [USDC], maxAmount: 1n << 60n, fetch: fakeSeller({ assets: [USDT] }).f, sdk: { ...sdk, select: (o: any[]) => o[0] }, labels: { seller: "s", asset: "USDC" } }), /s offered no USDC option/);
  await assert.rejects(payX402({ session, url: "u", maxAmount: 1n, fetch: (async () => new Response("ok")) as any, sdk }), (e: any) => e.beforeSigning && /answered 200, expected 402/.test(e.message));
  const hdr = await payX402({ session, url: "u", maxAmount: 20000n, fetch: fakeSeller({ headerOnly: true }).f, sdk });
  assert.equal(hdr.status, 200);
  await assert.rejects(payX402({ session, url: "u", maxAmount: 20000n, fetch: fakeSeller({ paidStatus: 500 }).f, sdk }), (e: any) => e.beforeSigning === false && /paid request answered 500/.test(e.message));
});

test("readPaymentRequired: body first, then the base64 header, else null", () => {
  assert.deepEqual(readPaymentRequired({ accepts: [] }, null), { accepts: [] });
  assert.deepEqual(readPaymentRequired({}, Buffer.from(JSON.stringify({ accepts: [1] })).toString("base64")), { accepts: [1] });
  assert.equal(readPaymentRequired({}, "not base64 json"), null);
});
