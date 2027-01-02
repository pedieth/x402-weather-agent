// The daily Celo purchase now goes through the agent kit's payX402. Same
// rules as before: USDT only, EIP-3009, refuse above $0.02 before signing,
// X-PAYMENT and PAYMENT-SIGNATURE headers, tx from the settlement header,
// errors report whether anything signed left the process. Offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { buyBlockNumber, DATA_SELLER_URL } = await import("../src/agent-job.js");
const { BuyError } = await import("../src/base-buy.js");
const { USDT, USDC } = await import("../src/config.js");

const session: any = { walletAddress: "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51", signer: {}, publicKey: "0x04", permissions: {}, expiry: 2_000_000_000 };
const ok = async () => ({ status: "ok" as const, checkedAt: new Date().toISOString() });

function seller(price = "10000") {
  const seen: { url: string; headers: Headers; body: string }[] = [];
  const f = (async (url: any, init: any) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(url), headers, body: String(init?.body ?? "") });
    if (!headers.get("payment-signature")) {
      return new Response(JSON.stringify({ x402Version: 2, accepts: [
        { scheme: "exact", network: "eip155:42220", asset: USDC, amount: price, payTo: "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B" },
        { scheme: "exact", network: "eip155:42220", asset: USDT, amount: price, payTo: "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B" },
      ] }), { status: 402 });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x5208" }), { status: 200, headers: { "payment-response": Buffer.from(JSON.stringify({ transaction: "0x" + "ef".repeat(32) })).toString("base64") } });
  }) as typeof fetch;
  return { f, seen };
}

test("buys the block number in USDT with both payment headers and reads the tx and block", async () => {
  const { f, seen } = seller();
  const signed: any[] = [];
  const sdk = { select: (o: any[]) => o[0], sign: async (_s: any, req: any) => (signed.push(req), { header: "hdr" }) };
  const r = await buyBlockNumber(session, { fetch: f, sdk, checkDelivery: ok });
  assert.equal(seen[0].url, DATA_SELLER_URL);
  assert.match(seen[0].body, /eth_blockNumber/);
  assert.equal(signed[0].asset, USDT, "only the USDT option is offered to the selector");
  assert.equal(seen[1].headers.get("x-payment"), "hdr");
  assert.equal(seen[1].headers.get("payment-signature"), "hdr");
  assert.equal(seen[1].headers.get("content-type"), "application/json");
  assert.equal(r.tx, "0x" + "ef".repeat(32));
  assert.equal(r.block, 0x5208);
  assert.equal(r.delivery.status, "ok");
});

test("refuses above $0.02 before signing, with the same message and beforePayment = true", async () => {
  const { f } = seller("20001");
  let signedCount = 0;
  const sdk = { select: (o: any[]) => o[0], sign: async () => (signedCount++, { header: "x" }) };
  await assert.rejects(buyBlockNumber(session, { fetch: f, sdk, checkDelivery: ok }), (e: any) => e instanceof BuyError && e.beforePayment === true && e.message === "data seller price above $0.02, refusing");
  assert.equal(signedCount, 0);
});

test("a non-402 challenge and a failed paid call keep their messages", async () => {
  const sdk = { select: (o: any[]) => o[0], sign: async () => ({ header: "x" }) };
  await assert.rejects(buyBlockNumber(session, { fetch: (async () => new Response("{}", { status: 500 })) as any, sdk, checkDelivery: ok }), (e: any) => e.beforePayment === true && e.message === "data seller answered 500, expected 402");
  const { f } = seller();
  const failing = (async (u: any, init: any) => (new Headers(init?.headers).get("payment-signature") ? new Response("no", { status: 502 }) : f(u, init))) as typeof fetch;
  await assert.rejects(buyBlockNumber(session, { fetch: failing, sdk, checkDelivery: ok }), (e: any) => e.beforePayment === false && e.message === "paid request answered 502");
  await assert.rejects(buyBlockNumber(session, { fetch: f, sdk: { ...sdk, select: () => undefined }, checkDelivery: ok }), (e: any) => e.beforePayment === true && e.message === "data seller offered no USDT option");
});
