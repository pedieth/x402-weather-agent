// Base Builder Code (ERC-8021) on x402: the app code declared in Base-listing
// 402s, the client service code on the agent's own Base data purchase, and
// the calldata suffix a builder-code facilitator (CDP) builds from each.
// All offline: no key is real, no request leaves the process, nothing is paid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { setTestEnv, mockFacilitator, decodeHeader, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
delete process.env.BASE_BUILDER_CODE;
delete process.env.BUILDER_CODE;
const { createApp, buildRoutes, builderCodeExtension } = await import("../src/app.js");
const { BASE_NETWORK, BUILDER_CODE, DEFAULT_BASE_BUILDER_CODE, BASE_BUILDER_CODE, resolveBaseBuilderCode } = await import("../src/config.js");
const { selectBaseRequirement, signBasePayment, buyBlockNumberBase } = await import("../src/base-buy.js");
const { DATA_SELLER_PAY_TO } = await import("../src/agent-job.js");
const { BuilderCodeFacilitatorExtension, parseBuilderCodeSuffixFromCalldata, ERC_8021_MARKER } = await import("@x402/extensions/builder-code");

const CELO_CODE = "celo_94e8e232cbb1";
const decode = (h: string) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));
// What CDP does at settlement: build the schema 2 suffix from the payload
// (w = its own wallet code, cdp_facil1 on mainnet) and append it to calldata.
const cdpSuffix = (payload: any, requirements: any = {}) =>
  new BuilderCodeFacilitatorExtension({ builderCode: "cdp_facil1" }).buildDataSuffix({ paymentPayload: payload, paymentRequirements: requirements });
const settle = (payload: any) => {
  const suffix = cdpSuffix(payload)!;
  const calldata = `0xe3ee160e${"00".repeat(32)}${suffix.replace(/^0x/, "")}` as `0x${string}`;
  return { calldata, parsed: parseBuilderCodeSuffixFromCalldata(calldata) };
};

test("Base builder code: default, BASE_BUILDER_CODE / BUILDER_CODE override, off, invalid ignored", () => {
  assert.equal(DEFAULT_BASE_BUILDER_CODE, "bc_basj6rjz");
  assert.equal(BASE_BUILDER_CODE, DEFAULT_BASE_BUILDER_CODE);
  assert.equal(resolveBaseBuilderCode({} as any), "bc_basj6rjz");
  assert.equal(resolveBaseBuilderCode({ BASE_BUILDER_CODE: " bc_2rqobep8 " } as any), "bc_2rqobep8");
  assert.equal(resolveBaseBuilderCode({ BUILDER_CODE: "bc_2rqobep8" } as any), "bc_2rqobep8");
  assert.equal(resolveBaseBuilderCode({ BASE_BUILDER_CODE: "bc_a", BUILDER_CODE: "bc_b" } as any), "bc_a", "BASE_BUILDER_CODE wins");
  assert.equal(resolveBaseBuilderCode({ BASE_BUILDER_CODE: "off" } as any), undefined);
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const bad of ["BC_UPPER", "bc x", "a,b", "x".repeat(33)]) assert.equal(resolveBaseBuilderCode({ BASE_BUILDER_CODE: bad } as any), undefined, bad);
  } finally {
    console.warn = warn;
  }
});

test("402 extension: Base listed -> a = Base code, Celo code kept as service code; Celo-only unchanged", () => {
  assert.deepEqual(builderCodeExtension(true)["builder-code"].info, { a: "bc_basj6rjz", s: [CELO_CODE] });
  assert.deepEqual(builderCodeExtension(false)["builder-code"].info, { a: BUILDER_CODE });
  assert.deepEqual(builderCodeExtension(true, null)["builder-code"].info, { a: BUILDER_CODE }, "attribution off keeps the Celo declaration");
  for (const [route, cfg] of Object.entries(buildRoutes(TEST_PAY_TO, true)) as [string, any][]) {
    assert.equal(cfg.extensions["builder-code"].info.a, "bc_basj6rjz", route);
    assert.ok(cfg.extensions.bazaar, `${route} keeps bazaar`);
  }
  for (const [route, cfg] of Object.entries(buildRoutes(TEST_PAY_TO, false)) as [string, any][]) {
    assert.deepEqual(cfg.extensions["builder-code"].info, { a: CELO_CODE }, route);
  }
});

test("live 402 with Base on: builder-code extension carries the Base app code; Base off: Celo code", async () => {
  for (const basePayments of [true, false]) {
    const app = createApp({
      facilitator: mockFacilitator("eip155:42220").facilitator,
      basePayments,
      baseFacilitator: mockFacilitator(BASE_NETWORK).facilitator,
      briefing: async (city: string) => ({ city }),
      marketBrief: async (city: string) => ({ city }),
    });
    for (const path of ["/briefing?city=London", "/market-brief?city=NYC"]) {
      const res = await app.request(path, { headers: { accept: "application/json" } });
      assert.equal(res.status, 402, path);
      const info = decodeHeader(res.headers.get("payment-required")).extensions["builder-code"].info;
      assert.deepEqual(info, basePayments ? { a: "bc_basj6rjz", s: [CELO_CODE] } : { a: CELO_CODE }, `${path} base=${basePayments}`);
    }
  }
});

test("x402 v2 client paying on Base echoes the code; the settlement suffix attributes the sale to the agent", async () => {
  const app = createApp({
    facilitator: mockFacilitator("eip155:42220").facilitator,
    basePayments: true,
    baseFacilitator: mockFacilitator(BASE_NETWORK).facilitator,
    briefing: async (city: string) => ({ city }),
  });
  const res = await app.request("/briefing?city=London", { headers: { accept: "application/json" } });
  const required = decodeHeader(res.headers.get("payment-required"));
  const { x402Client } = await import("@x402/core/client");
  const { ExactEvmScheme } = await import("@x402/evm/exact/client");
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client((_v: number, accepts: any[]) => accepts.find((a) => a.network === BASE_NETWORK));
  client.register("eip155:*", new ExactEvmScheme(account as any, { rpcUrl: "http://127.0.0.1:1" }) as any);
  const payload: any = await client.createPaymentPayload(required);
  assert.equal(payload.accepted.network, BASE_NETWORK);
  assert.equal(payload.extensions["builder-code"].info.a, "bc_basj6rjz");
  const { calldata, parsed } = settle(payload);
  assert.equal(parsed?.a, "bc_basj6rjz");
  assert.equal(parsed?.w, "cdp_facil1");
  assert.ok(calldata.endsWith(ERC_8021_MARKER), "calldata ends with the 8021 marker");
});

// ---- the agent's own Base data purchase ----

const base402 = () => ({
  x402Version: 1,
  accepts: [{ scheme: "exact", network: "base", maxAmountRequired: "10000", resource: "https://gateway.usebuy.ai/chainstack-base/celo", description: "d", mimeType: "application/json", payTo: "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B", maxTimeoutSeconds: 60, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", extra: { name: "USD Coin", version: "2" } }],
  error: "payment_required",
});

test("Base purchase payload: service code s only when given, signed authorization identical", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const req = selectBaseRequirement(base402(), DATA_SELLER_PAY_TO);
  const opts = { x402Version: 1, nowSec: 1_800_000_000, nonce: `0x${"22".repeat(32)}` as const };
  const plain = decode(await signBasePayment(account, req, opts));
  const tagged = decode(await signBasePayment(account, req, { ...opts, builderCode: "bc_basj6rjz" }));
  assert.equal("extensions" in plain, false, "no code: payload unchanged");
  assert.deepEqual(tagged.extensions, { "builder-code": { info: { s: ["bc_basj6rjz"] } } });
  assert.deepEqual(tagged.payload, plain.payload, "signature and authorization unchanged");
  // v1 payload: a builder-code facilitator still reads s (a is v2-only).
  const { calldata, parsed } = settle(tagged);
  assert.deepEqual(parsed?.s, ["bc_basj6rjz"]);
  assert.equal(parsed?.w, "cdp_facil1");
  assert.ok(calldata.endsWith("80218021802180218021802180218021"));
});

test("Base purchase sends the agent's Base builder code by default; null sends none", async () => {
  const chain = { head: async () => ({ number: 1n, timestamp: 0n }), transfers: async () => [], blockTime: async () => 0, usdcBalance: async () => 1_000_000n };
  for (const [builderCode, expected] of [[undefined, ["bc_basj6rjz"]], [null, undefined], ["bc_2rqobep8", ["bc_2rqobep8"]]] as const) {
    let paid: any = null;
    const f = (async (_u: any, init: any) => {
      const h = new Headers(init.headers).get("X-PAYMENT");
      if (!h) return Response.json(base402(), { status: 402 });
      paid = decode(h);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }), { status: 200 });
    }) as typeof fetch;
    const account = privateKeyToAccount(generatePrivateKey());
    await buyBlockNumberBase(account, DATA_SELLER_PAY_TO, { fetch: f, chain, ...(builderCode === undefined ? {} : { builderCode }) });
    assert.deepEqual(paid.extensions?.["builder-code"]?.info?.s, expected, String(builderCode));
  }
});
