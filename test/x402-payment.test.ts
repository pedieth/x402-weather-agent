// x402 payment flow, end to end in-process: 402 challenge -> client signs an
// EIP-3009 authorization -> facilitator verify/settle (mocked) -> 200 + briefing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress, getAddress } from "viem";
import { setTestEnv, mockFacilitator, decodeHeader, appFetch, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { createBuyerFetch } = await import("../src/buyer-client.js");
const { USDC, USDT, USDT_DOMAIN } = await import("../src/config.js");

const fakeBriefing = async (city: string) => {
  if (city === "Nowhere") throw new Error(`unknown city: ${city}`);
  return { city, unit: "F", currentTemp: 70, todayMax: 75, todayMin: 60, tomorrowMax: 74, note: "test" };
};

// Stop any accidental real network call (RPC, facilitator, weather APIs).
const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

test("GET / and GET /health are free and answer even if the facilitator hangs", async () => {
  let paidCalls = 0;
  const hanging = {
    getSupported: () => new Promise<never>(() => {}), // facilitator unreachable
    verify: async () => { paidCalls++; throw new Error("should not verify"); },
    settle: async () => { paidCalls++; throw new Error("should not settle"); },
  } as any;
  const app = createApp({ facilitator: hanging, briefing: fakeBriefing });
  const root = await app.request("/");
  assert.equal(root.status, 200);
  const info = await root.json();
  assert.equal(info.service, "x402-weather-agent");
  assert.equal(info.network, "eip155:42220");
  assert.equal(info.payTo, TEST_PAY_TO);
  assert.ok(info.routes["GET /briefing?city=NYC"].includes("x402"));
  const health = await app.request("/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  assert.equal(paidCalls, 0);
});

test("GET /sample is free and returns the London sample", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const res = await app.request("/sample");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.city, "London");
  assert.equal(body.sample, true);
});

test("GET /briefing without payment returns 402 with USDC + USDT requirements", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const res = await app.request("/briefing?city=NYC");
  assert.equal(res.status, 402);
  const req = decodeHeader(res.headers.get("payment-required"));
  assert.equal(req.x402Version, 2);
  const assets = req.accepts.map((a: any) => getAddress(a.asset));
  assert.deepEqual(assets, [USDC, USDT]);
  for (const a of req.accepts) {
    assert.equal(a.scheme, "exact");
    assert.equal(a.network, "eip155:42220");
    assert.equal(a.amount, "10000");
    assert.equal(getAddress(a.payTo), TEST_PAY_TO);
  }
});

test("buyer pays the 402 with a valid EIP-3009 signature and gets the briefing", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let recovered: string | undefined;
  const { facilitator, calls } = mockFacilitator("eip155:42220", async (payload, req) => {
    // Do what a real facilitator does off-chain: recover the EIP-712 signer.
    const auth = payload.payload.authorization;
    recovered = await recoverTypedDataAddress({
      domain: { name: req.extra.name, version: req.extra.version, chainId: 42220, verifyingContract: getAddress(req.asset) },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: {
        from: auth.from,
        to: auth.to,
        value: BigInt(auth.value),
        validAfter: BigInt(auth.validAfter),
        validBefore: BigInt(auth.validBefore),
        nonce: auth.nonce,
      },
      signature: payload.payload.signature,
    });
    return { isValid: getAddress(recovered) === account.address, payer: auth.from };
  });
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app) });

  const res = await payFetch("http://localhost/briefing?city=Miami");
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(body.city, "Miami");

  assert.equal(calls.verify.length, 1);
  assert.equal(calls.settle.length, 1);
  const { payload, req } = calls.verify[0];
  // Buyer prefers USDT (the asset the agent holds) and pays exactly the price to payTo.
  assert.equal(getAddress(req.asset), USDT);
  assert.equal(req.extra.name, USDT_DOMAIN.name);
  assert.equal(getAddress(payload.payload.authorization.to), TEST_PAY_TO);
  assert.equal(payload.payload.authorization.value, "10000");
  assert.equal(getAddress(recovered!), account.address);

  const settlement = decodeHeader(res.headers.get("payment-response"));
  assert.equal(settlement.success, true);
  assert.match(settlement.transaction, /^0x[0-9a-f]{64}$/);
});

test("a payment the facilitator rejects is not served and not settled", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let served = 0;
  const { facilitator, calls } = mockFacilitator("eip155:42220", async () => ({ isValid: false, invalidReason: "insufficient_funds" }));
  const app = createApp({ facilitator, briefing: async (c) => (served++, fakeBriefing(c)) });
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app) });
  const res = await payFetch("http://localhost/briefing?city=NYC");
  assert.equal(res.status, 402);
  assert.equal(served, 0);
  assert.equal(calls.settle.length, 0);
});

test("buyer falls back to USDC (a default asset under the $0.05 cap) when the USDT cap is below the price", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app), maxAmountPerPayment: "5000" });
  const res = await payFetch("http://localhost/briefing?city=NYC");
  assert.equal(res.status, 200);
  assert.equal(getAddress(calls.verify[0].req.asset), USDC);
});

test("buyer spend controls refuse to sign when every option exceeds its caps", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app), maxAmountPerPayment: "5000", maxUsdPerPayment: "$0.005" });
  await assert.rejects(() => payFetch("http://localhost/briefing?city=NYC"));
  assert.equal(calls.verify.length, 0);
  assert.equal(calls.settle.length, 0);
});

test("unknown city is rejected with 400 before any payment is requested", async () => {
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const res = await app.request("/briefing?city=Nowhere");
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("payment-required"), null);
  const body = await res.json();
  assert.match(body.error, /unknown city/);
  assert.ok(body.examples.includes("NYC"));
  assert.match(body.hint, /any city/);
  assert.equal(calls.verify.length, 0);
  assert.equal(calls.settle.length, 0);
});

test("city names are case-insensitive", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app) });
  const res = await payFetch("http://localhost/briefing?city=nyc");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).city, "NYC");
});

test("upstream failure returns 502 and the payment is NOT settled", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const failing = async () => { throw new Error("upstream down"); };
  const app = createApp({ facilitator, briefing: failing });
  const payFetch = createBuyerFetch(account, { fetch: appFetch(app) });
  const res = await payFetch("http://localhost/briefing?city=NYC");
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /upstream down/);
  assert.equal(calls.settle.length, 0);
});

test("GET / serves an HTML landing page to browsers and JSON to agents", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const html = await app.request("/", { headers: { accept: "text/html,application/xhtml+xml" } });
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type") ?? "", /text\/html/);
  const page = await html.text();
  assert.match(page, /x402 Weather Agent/);
  assert.ok(page.includes(TEST_PAY_TO));
  const forced = await app.request("/?format=json", { headers: { accept: "text/html" } });
  assert.equal((await forced.json()).service, "x402-weather-agent");
  const agent = await app.request("/", { headers: { accept: "*/*" } });
  assert.equal((await agent.json()).service, "x402-weather-agent");
});

test("GET /terms is free and lists support, refunds and data licences", async () => {
  let paidCalls = 0;
  const facilitator = {
    getSupported: () => new Promise<never>(() => {}),
    verify: async () => { paidCalls++; throw new Error("should not verify"); },
    settle: async () => { paidCalls++; throw new Error("should not settle"); },
  } as any;
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const res = await app.request("/terms");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(res.headers.get("payment-required"), null);
  const page = await res.text();
  assert.match(page, /github\.com\/pedieth\/x402-weather-agent\/issues/);
  assert.match(page, /refunded manually/);
  assert.match(page, /CC BY 4\.0/);
  assert.match(page, /National Weather Service/);
  assert.equal(paidCalls, 0);
  const info = await (await app.request("/", { headers: { accept: "*/*" } })).json();
  assert.ok(info.routes["GET /terms"].startsWith("free"));
  const landing = await (await app.request("/", { headers: { accept: "text/html" } })).text();
  assert.ok(landing.includes('href="/terms"'));
  assert.match(landing, /MET Norway/);
});

// Regression (audit): /terms named only London and Toronto as MET Norway
// cities, so the licence notice missed Paris, Tokyo, Dubai and Istanbul.
test("GET /terms names every city served from MET Norway in its licence notice", async () => {
  const { CITIES } = await import("../src/briefing.js");
  const { facilitator } = mockFacilitator("eip155:42220");
  const page = await (await createApp({ facilitator, briefing: fakeBriefing }).request("/terms")).text();
  const metCities = Object.keys(CITIES).filter((c) => (CITIES as any)[c].unit === "C");
  assert.equal(metCities.length, 6);
  const notice = page.split("\n").find((l) => l.includes("api.met.no")) ?? "";
  for (const c of metCities) assert.ok(notice.includes(c), `licence notice names ${c}`);
});

// Regression (audit): the README still said the session expires 2026-12-12
// after it was renewed. The date and the unix value it gives must agree.
test("README session expiry date matches its unix timestamp", async () => {
  const fs = await import("node:fs");
  const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const line = readme.split("\n").find((l) => l.startsWith("- Session:")) ?? "";
  const m = line.match(/(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC \(unix (\d+)\)/);
  assert.ok(m, "session line states the expiry as a UTC date, time and unix value");
  assert.equal(new Date(Number(m![3]) * 1000).toISOString().slice(0, 16), `${m![1]}T${m![2]}`);
  assert.doesNotMatch(line, /2026-12-12/);
});

test("GET /.well-known/x402 is free and lists /briefing with the same accepts as the 402", async () => {
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const res = await app.request("/.well-known/x402");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("payment-required"), null);
  const manifest = await res.json();
  assert.equal(manifest.x402Version, 2);
  // /briefing, /market-brief, /signal/weather-markets, /signal/{marketId}
  assert.deepEqual(manifest.resources.map((x: any) => new URL(x.resource.replace("{marketId}", "id")).pathname), ["/briefing", "/market-brief", "/signal/weather-markets", "/signal/id"]);
  const [r] = manifest.resources;
  assert.equal(r.resource, "http://localhost/briefing");
  assert.equal(r.method, "GET");
  assert.ok(r.description.length > 0 && r.description.length < 500);
  for (const city of ["NYC", "London", "Toronto"]) assert.ok(r.description.includes(city));

  const challenge = await app.request("/briefing");
  assert.equal(challenge.status, 402);
  assert.deepEqual(r.accepts, decodeHeader(challenge.headers.get("payment-required")).accepts);
  assert.deepEqual(r.accepts.map((a: any) => getAddress(a.asset)), [USDC, USDT]);
  for (const a of r.accepts) {
    assert.equal(a.network, "eip155:42220");
    assert.equal(a.amount, "10000");
    assert.equal(getAddress(a.payTo), TEST_PAY_TO);
    assert.ok(a.maxTimeoutSeconds > 0);
    assert.ok(a.extra?.name);
  }
  assert.equal(calls.verify.length, 0);
  assert.equal(calls.settle.length, 0);
});

test("the manifest uses the public https origin behind a proxy", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const res = await app.request("/.well-known/x402", {
    headers: { "x-forwarded-proto": "https", "x-forwarded-host": "agent.example.com" },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).resources[0].resource, "https://agent.example.com/briefing");
});

test("bare GET /briefing (no city) returns 402 with a readable price; unknown city is 400 before payment", async () => {
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const bare = await app.request("/briefing");
  assert.equal(bare.status, 402);
  const req = decodeHeader(bare.headers.get("payment-required"));
  assert.equal(req.accepts[0].amount, "10000");
  assert.ok(req.extensions?.bazaar, "bazaar discovery extension is declared on the 402");
  assert.equal(req.extensions.bazaar.info.input.queryParams.city, "London");

  const unknown = await app.request("/briefing?city=Gotham");
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.get("payment-required"), null);
  assert.equal(calls.verify.length, 0);
});

test("GET / lists the discovery manifest route", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });
  const info = await (await app.request("/")).json();
  assert.ok(info.routes["GET /.well-known/x402"].includes("free"));
});
