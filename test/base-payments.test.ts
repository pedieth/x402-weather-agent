// Base payments on the paid routes /briefing, /market-brief and /signal
// (BASE_PAYMENTS, default off): Base USDC listed first, Celo second and
// unchanged; routing facilitator isolates outages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getAddress } from "viem";
import { setTestEnv, mockFacilitator, decodeHeader, appFetch, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { createApp, buildRoutes } = await import("../src/app.js");
const { BASE_NETWORK, BASE_USDC, BASE_PAY_TO, USDC, USDT } = await import("../src/config.js");
const { cdpJwt, routingFacilitator, createBaseFacilitator } = await import("../src/facilitator.js");

const NOW = Date.parse("2026-12-13T19:30:00Z");
const ID = "highest-temperature-in-nyc-on-december-14-2026";
const fakeReport = { generatedAt: new Date(NOW).toISOString(), model: "m", markets: [{ marketId: ID }], skipped: [], disclaimer: "d" };

function setup(opts: { basePayments?: boolean; signals?: () => Promise<any>; baseDown?: boolean } = {}) {
  const celo = mockFacilitator("eip155:42220");
  const base = mockFacilitator(BASE_NETWORK);
  if (opts.baseDown) {
    base.facilitator.getSupported = async () => { throw new Error("CDP down"); };
    base.facilitator.verify = async () => { throw new Error("CDP down"); };
  }
  const app = createApp({
    facilitator: celo.facilitator,
    basePayments: opts.basePayments ?? true,
    baseFacilitator: base.facilitator,
    briefing: async (city: string) => ({ city }),
    marketBrief: async (city: string) => ({ city }),
    signals: opts.signals ?? (async () => fakeReport as any),
    now: () => NOW,
  });
  return { app, celo, base };
}

const PAID = [
  ["/briefing", "10000"],
  ["/briefing?city=London", "10000"],
  ["/market-brief", "30000"],
  ["/market-brief?city=NYC", "30000"],
  ["/signal/weather-markets", "50000"],
  [`/signal/${ID}`, "20000"],
] as const;

for (const [path, amount] of PAID) {
  test(`flag on: GET ${path} 402 lists Base USDC first, then Celo USDC and USDT, same price`, async () => {
    const { app } = setup();
    const res = await app.request(path);
    assert.equal(res.status, 402);
    const req = decodeHeader(res.headers.get("payment-required"));
    assert.deepEqual(req.accepts.map((a: any) => [a.network, getAddress(a.asset)]), [
      [BASE_NETWORK, BASE_USDC],
      ["eip155:42220", USDC],
      ["eip155:42220", USDT],
    ]);
    for (const a of req.accepts) {
      assert.equal(a.scheme, "exact");
      assert.equal(a.amount, amount);
      assert.equal(getAddress(a.payTo), TEST_PAY_TO);
    }
    assert.equal(getAddress(req.accepts[0].payTo), BASE_PAY_TO);
    assert.deepEqual(req.accepts[0].extra, { name: "USD Coin", version: "2" });
  });
}

test("flag off: signal accepts are exactly the Celo options as before", async () => {
  const { app } = setup({ basePayments: false });
  const req = decodeHeader((await app.request("/signal/weather-markets")).headers.get("payment-required"));
  assert.deepEqual(req.accepts.map((a: any) => [a.network, getAddress(a.asset)]), [
    ["eip155:42220", USDC],
    ["eip155:42220", USDT],
  ]);
  assert.equal(buildRoutes(TEST_PAY_TO, false)["GET /briefing"].accepts.length, 2);
});

test("flag off: briefing and market-brief accepts are exactly the Celo options as before", async () => {
  const { app } = setup({ basePayments: false });
  for (const path of ["/briefing", "/market-brief"]) {
    const req = decodeHeader((await app.request(path)).headers.get("payment-required"));
    assert.deepEqual(req.accepts.map((a: any) => [a.network, getAddress(a.asset)]), [
      ["eip155:42220", USDC],
      ["eip155:42220", USDT],
    ], path);
  }
  const routes = buildRoutes(TEST_PAY_TO, false);
  assert.ok(!routes["GET /briefing"].tags.includes("base"));
  assert.ok(!routes["GET /market-brief"].tags.includes("base"));
});

test("flag on: briefing and market-brief 402 keep the Bazaar input/output schema and builder code, body mirrors header", async () => {
  const { app } = setup();
  for (const [path, city] of [["/briefing", "London"], ["/market-brief", "NYC"]] as const) {
    const res = await app.request(path, { headers: { accept: "application/json" } });
    assert.equal(res.status, 402, path);
    const req = decodeHeader(res.headers.get("payment-required"));
    assert.equal(req.accepts[0].network, BASE_NETWORK, path);
    const bazaar = req.extensions?.bazaar;
    assert.ok(bazaar, `${path} has the bazaar extension`);
    assert.equal(bazaar.info.input.queryParams.city, city, path);
    assert.deepEqual(bazaar.schema.properties.input.properties.queryParams.required, ["city"], path);
    assert.ok(bazaar.info.output.example, `${path} has an output example`);
    assert.ok(req.extensions["builder-code"], `${path} has the builder code`);
    assert.deepEqual(await res.json(), req, `${path} body mirrors header`);
  }
  const routes = buildRoutes(TEST_PAY_TO, true);
  assert.ok(routes["GET /briefing"].tags.includes("base"));
  assert.ok(routes["GET /market-brief"].tags.includes("base"));
});

test("flag on: a Base payment on /briefing and /market-brief settles on the Base facilitator only", async () => {
  for (const path of ["/briefing?city=London", "/market-brief?city=NYC"]) {
    const { app, celo, base } = setup();
    const challenge = decodeHeader((await app.request(path)).headers.get("payment-required"));
    const header = await payHeader(challenge, () => {});
    const res = await app.request(path, { headers: { "payment-signature": header } });
    assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`);
    assert.equal(base.calls.settle.length, 1, path);
    assert.equal(base.calls.settle[0].req.network, BASE_NETWORK, path);
    assert.equal(celo.calls.settle.length, 0, path);
  }
});

test("Base facilitator down: briefing and market-brief fall back to Celo-only accepts", async () => {
  const { app } = setup({ baseDown: true });
  for (const path of ["/briefing", "/market-brief"]) {
    const req = decodeHeader((await app.request(path)).headers.get("payment-required"));
    assert.ok(req.accepts.length > 0 && req.accepts.every((a: any) => a.network === "eip155:42220"), path);
  }
});

// Craft a payment-signature header for a chosen requirement, signed by a
// throwaway account, to prove rejection paths never reach settlement.
async function payHeader(req: any, mutate: (p: any) => void) {
  const { x402Client } = await import("@x402/fetch");
  const { ExactEvmScheme } = await import("@x402/evm/exact/client");
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v: number, accepts: any[]) => accepts[0]);
  client.register("eip155:*", new ExactEvmScheme(account as any, { rpcUrl: "http://127.0.0.1:1" }));
  const payload: any = await (client as any).createPaymentPayload(req);
  mutate(payload);
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

test("wrong network, wrong payTo and underpayment are rejected and never settled", async () => {
  const { app, celo, base } = setup();
  const challenge = decodeHeader((await app.request("/signal/weather-markets")).headers.get("payment-required"));
  const cases: [string, (p: any) => void][] = [
    ["wrong network", (p) => { p.accepted.network = "eip155:1"; }],
    ["wrong payTo", (p) => { p.accepted.payTo = "0x000000000000000000000000000000000000dEaD"; p.payload.authorization.to = "0x000000000000000000000000000000000000dEaD"; }],
    ["underpayment", (p) => { p.payload.authorization.value = "1"; }],
  ];
  for (const [name, mutate] of cases) {
    const header = await payHeader(challenge, mutate);
    const res = await app.request("/signal/weather-markets", { headers: { "payment-signature": header } });
    assert.notEqual(res.status, 200, name);
  }
  assert.equal(base.calls.settle.length + celo.calls.settle.length, 0);
});

test("Base facilitator down: Celo payment still settles; supported merge tolerates the outage", async () => {
  const { app, celo } = setup({ baseDown: true });
  const { createBuyerFetch } = await import("../src/buyer-client.js");
  const account = privateKeyToAccount(generatePrivateKey());
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app), maxAmountPerPayment: "50000" });
  const challenge = decodeHeader((await app.request("/signal/weather-markets")).headers.get("payment-required"));
  assert.ok(challenge.accepts.every((a: any) => a.network === "eip155:42220"), "CDP down drops Base from 402");
  const res = await payFetch("http://localhost/signal/weather-markets");
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(celo.calls.settle.length, 1);
  const routing = routingFacilitator(celo.facilitator, { getSupported: async () => { throw new Error("down"); } } as any);
  const supported = await routing.getSupported();
  assert.ok(supported.kinds.some((k: any) => k.network === "eip155:42220"));
  assert.ok(!supported.kinds.some((k: any) => k.network === BASE_NETWORK), "down CDP must not declare Base");
  const routing2 = routingFacilitator({ getSupported: async () => { throw new Error("down"); } } as any, mockFacilitator(BASE_NETWORK).facilitator);
  const supported2 = await routing2.getSupported();
  assert.ok(!supported2.kinds.some((k: any) => k.network === "eip155:42220"), "down Celo facilitator must not declare Celo");
});

test("brief failure on a Base payment: not settled", async () => {
  const { app, base } = setup({ signals: async () => { throw new Error("gamma down"); } });
  const challenge = decodeHeader((await app.request("/signal/weather-markets")).headers.get("payment-required"));
  const header = await payHeader(challenge, () => {});
  const res = await app.request("/signal/weather-markets", { headers: { "payment-signature": header } });
  assert.equal(res.status, 502);
  assert.equal(base.calls.settle.length, 0);
});

test("agent card and homepage show Base first when enabled", async () => {
  const { app } = setup();
  const card = await (await app.request("/.well-known/agent-card.json")).json();
  assert.deepEqual(card.payment.networks, [BASE_NETWORK, "eip155:42220"]);
  assert.equal(card.payment.network, BASE_NETWORK);
  assert.match(card.payment.prices.signals, /^.*Base.*Celo/);
  const html = await (await app.request("/", { headers: { accept: "text/html" } })).text();
  assert.match(html, /USDC on Base, or USDC or USDT on Celo/);
  assert.match(html, /\$0\.01 USDC on Base, or USDC or USDT on Celo/);
  assert.match(html, /\$0\.03 USDC on Base, or USDC or USDT on Celo/);
  const info = await (await app.request("/", { headers: { accept: "application/json" } })).json();
  assert.equal(info.network, BASE_NETWORK);
  assert.deepEqual(info.networks, [BASE_NETWORK, "eip155:42220"]);
  assert.match(info.routes["GET /signal/weather-markets"], /Base.*Celo/);
  assert.match(info.routes["GET /verify?day=YYYY-MM-DD"], /Base and Celo/);
  assert.match(info.prices["/signal/weather-markets"], /Base.*Celo/);
  assert.match(info.prices["/briefing"], /Base.*Celo/);
  assert.match(info.prices["/market-brief"], /Base.*Celo/);
  assert.match(card.payment.prices.briefing, /Base.*Celo/);
  assert.match(card.payment.prices.marketBrief, /Base.*Celo/);
  const brief = card.skills.find((s: any) => s.id === "weather-briefing");
  assert.deepEqual(brief.tags.slice(2, 4), ["base", "celo"]);
});

test("CDP JWT: Ed25519 and ES256 signatures verify, claims scoped to method and path", () => {
  const ed = generateKeyPairSync("ed25519");
  const jwk: any = ed.privateKey.export({ format: "jwk" });
  const seed = Buffer.from(jwk.d, "base64url");
  const pub = Buffer.from(jwk.x, "base64url");
  const secret = Buffer.concat([seed, pub]).toString("base64");
  const token = cdpJwt("key-id-1", secret, "POST", "/platform/v2/x402/verify", 1_700_000_000);
  const [h, c, sig] = token.split(".");
  assert.equal(JSON.parse(Buffer.from(h, "base64url").toString()).alg, "EdDSA");
  const claims = JSON.parse(Buffer.from(c, "base64url").toString());
  assert.deepEqual(claims.uris, ["POST api.cdp.coinbase.com/platform/v2/x402/verify"]);
  assert.equal(claims.exp - claims.nbf, 120);
  assert.ok(cryptoVerify(null, Buffer.from(`${h}.${c}`), ed.publicKey, Buffer.from(sig, "base64url")));

  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = ec.privateKey.export({ format: "pem", type: "sec1" }) as string;
  const token2 = cdpJwt("key-id-2", pem, "GET", "/platform/v2/x402/supported", 1_700_000_000);
  const [h2, c2, sig2] = token2.split(".");
  assert.equal(JSON.parse(Buffer.from(h2, "base64url").toString()).alg, "ES256");
  assert.ok(cryptoVerify("sha256", Buffer.from(`${h2}.${c2}`), { key: createPublicKey(pem), dsaEncoding: "ieee-p1363" }, Buffer.from(sig2, "base64url")));
  assert.throws(() => cdpJwt("k", "aGVsbG8=", "POST", "/x"));
});

test("invalid CDP credentials: no Base facilitator, Base stays unlisted", () => {
  assert.equal(createBaseFacilitator({ CDP_API_KEY_ID: "x", CDP_API_KEY_SECRET: "aGVsbG8=" } as any), null);
  assert.equal(createBaseFacilitator({} as any), null);
});
