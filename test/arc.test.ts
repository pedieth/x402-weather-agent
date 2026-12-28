// Arc USDC payments (src/arc.ts, Circle grant Milestone 1). Off by default;
// these tests switch it on with fakes only. No network, no transaction: the
// facilitator is a mock and every key is generated for the test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyTypedData, keccak256, toBytes, getAddress } from "viem";
import { setTestEnv, mockFacilitator, decodeHeader, appFetch } from "./helpers.js";

setTestEnv("mainnet");
const { createApp, buildRoutes } = await import("../src/app.js");
const arcMod = await import("../src/arc.js");
const { readArcConfig, arcAccept, circleSellerProof, createArcFacilitator, ARC_CHAINS, ARC_USDC, CIRCLE_FACILITATOR_URL, SELLER_PROOF_TYPES, SELLER_PROOF_DOMAIN_NAME } = arcMod;
const { routingFacilitator } = await import("../src/facilitator.js");
const { x402Client } = await import("@x402/core/client");
const { ExactEvmScheme } = await import("@x402/evm/exact/client");
const { wrapFetchWithPayment } = await import("@x402/fetch");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const KEY = generatePrivateKey();
const SELLER = privateKeyToAccount(KEY).address;
const TESTNET = "eip155:5042002";

test("Arc is off by default and on any unknown ARC_PAYMENTS value", () => {
  assert.deepEqual(readArcConfig({}, true), {});
  assert.deepEqual(readArcConfig({ ARC_PAYMENTS: "yes" }, true), {});
  assert.equal(buildRoutes(undefined, false)["GET /briefing"].accepts.some((a: any) => String(a.network).startsWith("eip155:5042")), false);
});

test("Arc testnet is refused on a mainnet service (faucet USDC must never buy real data)", () => {
  const r = readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: SELLER, ARC_SELLER_PRIVATE_KEY: KEY }, true);
  assert.equal(r.config, undefined);
  assert.match(r.error!, /refused on a mainnet service/);
  assert.match(readArcConfig({ ARC_PAYMENTS: "mainnet", ARC_PAY_TO: SELLER, ARC_SELLER_PRIVATE_KEY: KEY }, false).error!, /needs X402_NETWORK=mainnet/);
});

test("Arc config: Circle facilitator needs the key that controls payTo; values match Arc and Circle docs", () => {
  const ok = readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: SELLER, ARC_SELLER_PRIVATE_KEY: KEY }, false).config!;
  assert.equal(ok.network, TESTNET);
  assert.equal(ok.chainId, 5042002);
  assert.equal(ok.asset, "0x3600000000000000000000000000000000000000");
  assert.equal(ok.facilitatorUrl, CIRCLE_FACILITATOR_URL);
  assert.equal(ok.usesCircle, true);
  assert.equal(ARC_CHAINS.mainnet.network, "eip155:5042");
  assert.match(readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: SELLER }, false).error!, /ARC_SELLER_PRIVATE_KEY is required/);
  const other = privateKeyToAccount(generatePrivateKey()).address;
  assert.match(readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: other, ARC_SELLER_PRIVATE_KEY: KEY }, false).error!, /does not control/);
  assert.match(readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: "0x0000000000000000000000000000000000000000" }, false).error!, /ARC_PAY_TO/);
  assert.match(readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: SELLER, ARC_FACILITATOR_URL: "http://x.example" }, false).error!, /https/);
  // Another facilitator (no seller proof) needs no key.
  const custom = readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: other, ARC_FACILITATOR_URL: "https://facilitator.example/" }, false).config!;
  assert.equal(custom.usesCircle, false);
  assert.equal(custom.facilitatorUrl, "https://facilitator.example");
  // The config never carries the key itself.
  assert.ok(!JSON.stringify(ok).includes(KEY.slice(2)));
});

test("Arc accept matches @x402/evm's default asset for Arc (USDC, EIP-712 name USDC, version 2)", async () => {
  const arc = readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: SELLER, ARC_SELLER_PRIVATE_KEY: KEY }, false).config!;
  const a = arcAccept(arc, "10000");
  assert.deepEqual(a, { scheme: "exact", network: TESTNET, payTo: SELLER, price: { asset: ARC_USDC, amount: "10000", extra: { name: "USDC", version: "2" } } });
  const evm: any = await import("@x402/evm/exact/server");
  const scheme = new evm.ExactEvmScheme();
  const parsed = await scheme.parsePrice("$0.01", TESTNET);
  assert.equal(parsed.asset.toLowerCase(), ARC_USDC.toLowerCase());
  assert.equal(parsed.amount, "10000");
  assert.equal(parsed.extra?.name, "USDC");
  assert.equal(parsed.extra?.version, "2");
});

test("Circle seller proof: EIP-712 by payTo's key, bound to purpose and body, 5-minute expiry", async () => {
  const body = JSON.stringify({ hello: "arc" });
  const proof = await circleSellerProof({ key: KEY, network: TESTNET, chainId: 5042002, payTo: SELLER, purpose: "settle", method: "post", body }, 1_800_000_000, new Uint8Array(32).fill(7));
  const env = JSON.parse(Buffer.from(proof, "base64url").toString("utf8"));
  assert.equal(env.version, 1);
  assert.equal(env.payTo, SELLER);
  assert.equal(env.expiresAt - env.issuedAt, 300);
  const message = { purpose: "settle", method: "POST", bodyHash: keccak256(toBytes(body)), network: TESTNET, payTo: SELLER, nonce: env.nonce, issuedAt: BigInt(env.issuedAt), expiresAt: BigInt(env.expiresAt) };
  const domain = { name: SELLER_PROOF_DOMAIN_NAME, version: "1", chainId: 5042002 };
  assert.equal(await verifyTypedData({ address: SELLER, domain, types: SELLER_PROOF_TYPES, primaryType: "SellerRequest", message, signature: env.signature }), true);
  // A different body does not verify with the same signature.
  assert.equal(await verifyTypedData({ address: SELLER, domain, types: SELLER_PROOF_TYPES, primaryType: "SellerRequest", message: { ...message, bodyHash: keccak256(toBytes("{}")) }, signature: env.signature }), false);
});

test("Arc facilitator client: proof header on settle, only Arc kinds, pending is not success", async () => {
  const arc = readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: SELLER, ARC_SELLER_PRIVATE_KEY: KEY }, false).config!;
  const seen: { url: string; headers: any; body?: string }[] = [];
  let settleAnswer: any = { success: true, transaction: "0x" + "cd".repeat(32), network: TESTNET, payer: "0x1" };
  const fake = (async (url: string, init: any = {}) => {
    seen.push({ url, headers: init.headers, body: init.body });
    if (url.endsWith("/supported")) return new Response(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: TESTNET }, { x402Version: 2, scheme: "exact", network: "eip155:8453" }, { x402Version: 2, scheme: "upto", network: TESTNET }] }));
    if (url.endsWith("/settle")) return new Response(JSON.stringify(settleAnswer));
    return new Response(JSON.stringify({ isValid: true, payer: "0x1" }));
  }) as any;
  const fac = createArcFacilitator(arc, { ARC_SELLER_PRIVATE_KEY: KEY }, { fetch: fake });
  const sup: any = await fac.getSupported();
  assert.deepEqual(sup.kinds.map((k: any) => `${k.scheme}:${k.network}`), [`exact:${TESTNET}`]);
  const payload = { x402Version: 2, payload: { signature: "0x", authorization: { value: 10000n } } } as any;
  const req = { scheme: "exact", network: TESTNET } as any;
  assert.equal((await fac.settle(payload, req)).success, true);
  const call = seen.find((s) => s.url === `${CIRCLE_FACILITATOR_URL}/settle`)!;
  const proof = JSON.parse(Buffer.from(call.headers["facilitator-seller-proof"], "base64url").toString("utf8"));
  assert.equal(proof.payTo, SELLER);
  assert.equal(JSON.parse(call.body!).paymentPayload.payload.authorization.value, "10000"); // bigint made JSON-safe
  assert.ok(!JSON.stringify(seen).includes(KEY.slice(2)), "the key never leaves the process");
  settleAnswer = { success: false, errorReason: "settlement_pending", transaction: "", network: TESTNET };
  const pending = await fac.settle(payload, req);
  assert.equal(pending.success, false);
});

test("routing facilitator sends Arc payments to the Arc client and keeps Celo/Base separate", async () => {
  const celo = mockFacilitator("eip155:42220");
  const arcF = mockFacilitator(TESTNET);
  const r = routingFacilitator(celo.facilitator, null, [{ network: TESTNET, client: arcF.facilitator }]);
  await r.settle({} as any, { network: TESTNET } as any);
  await r.settle({} as any, { network: "eip155:42220" } as any);
  assert.equal(arcF.calls.settle.length, 1);
  assert.equal(celo.calls.settle.length, 1);
  const sup: any = await r.getSupported();
  assert.deepEqual(sup.kinds.map((k: any) => k.network).sort(), ["eip155:42220", TESTNET].sort());
  // Arc facilitator down: Celo still listed.
  const down = routingFacilitator(celo.facilitator, null, [{ network: TESTNET, client: { getSupported: async () => { throw new Error("down"); } } as any }]);
  assert.deepEqual(((await down.getSupported()) as any).kinds.map((k: any) => k.network), ["eip155:42220"]);
});

function arcApp(opts: { arcDown?: boolean } = {}) {
  const arc = readArcConfig({ ARC_PAYMENTS: "testnet", ARC_PAY_TO: SELLER, ARC_SELLER_PRIVATE_KEY: KEY }, false).config!;
  const celo = mockFacilitator("eip155:42220");
  const arcF = mockFacilitator(TESTNET);
  if (opts.arcDown) arcF.facilitator.getSupported = async () => { throw new Error("down"); };
  const app = createApp({ facilitator: celo.facilitator, basePayments: false, arc, arcFacilitator: arcF.facilitator, briefing: async (city: string) => ({ city, ok: true }) });
  return { app, celo, arcF, arc };
}

test("with Arc on: 402 lists Celo options unchanged and Arc USDC last; /health names Arc", async () => {
  const { app } = arcApp();
  const res = await app.request("/briefing?city=NYC");
  assert.equal(res.status, 402);
  const accepts = decodeHeader(res.headers.get("payment-required")).accepts;
  assert.deepEqual(accepts.map((a: any) => a.network), ["eip155:42220", "eip155:42220", TESTNET]);
  const last = accepts[2];
  assert.equal(last.asset, ARC_USDC);
  assert.equal(last.amount, "10000");
  assert.equal(getAddress(last.payTo), SELLER);
  assert.deepEqual(last.extra?.name, "USDC");
  const health = await (await app.request("/health")).json();
  assert.ok(health.networks.includes(TESTNET));
  assert.equal(health.arc.enabled, true);
  assert.ok(!JSON.stringify(health).includes(KEY.slice(2)));
});

test("with Arc on: a buyer pays in Arc USDC and the Arc facilitator settles it (mock, no tx)", async () => {
  const { app, celo, arcF } = arcApp();
  const buyer = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v: number, accepts: any[]) => accepts.find((a) => a.network === TESTNET)!);
  client.register("eip155:*", new ExactEvmScheme(buyer as any));
  const payFetch = wrapFetchWithPayment(appFetch(app), client);
  const res = await payFetch("http://localhost/briefing?city=NYC");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { city: "NYC", ok: true });
  assert.equal(arcF.calls.settle.length, 1);
  assert.equal(celo.calls.settle.length, 0);
  const auth = arcF.calls.settle[0].payload.payload.authorization;
  assert.equal(getAddress(auth.to), SELLER);
  assert.equal(auth.value, "10000");
});

test("with Arc on but its facilitator down: paid routes keep selling on Celo", async () => {
  const { app } = arcApp({ arcDown: true });
  const res = await app.request("/briefing?city=NYC");
  assert.equal(res.status, 402);
  const nets = decodeHeader(res.headers.get("payment-required")).accepts.map((a: any) => a.network);
  assert.deepEqual(nets, ["eip155:42220", "eip155:42220"]);
});
