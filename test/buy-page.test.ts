// /buy: the any-wallet buy page. The page's own protocol code (BUY_CORE_JS) is
// run here against the real paid routes and x402 middleware, with a mock
// facilitator that recovers the EIP-712 signer like a real one. Offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Script } from "node:vm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress, getAddress } from "viem";
import { setTestEnv, mockFacilitator, decodeHeader } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { BUY_CORE_JS, BUY_CHAINS, buyHtml, buyPayOptions } = await import("../src/buy-page.js");
const { BASE_NETWORK, BASE_USDC, BASE_PAY_TO, USDC, USDT, USDC_DOMAIN, USDT_DOMAIN, BASE_USDC_DOMAIN } = await import("../src/config.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const Core: any = new Function(`${BUY_CORE_JS}\nreturn BuyCore;`)();
const NOW = Date.parse("Sun 2026-12-13 11:00 PM (UTC+03:30)");

// A facilitator that does the off-chain part of verify for real: recover the
// signer of the EIP-3009 authorization and compare it with authorization.from.
function recoveringFacilitator(network: string) {
  const recovered: string[] = [];
  const f = mockFacilitator(network, async (payload, req) => {
    const auth = payload.payload.authorization;
    const who = await recoverTypedDataAddress({
      domain: { name: req.extra.name, version: req.extra.version, chainId: Number(String(req.network).split(":")[1]), verifyingContract: getAddress(req.asset) },
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      primaryType: "TransferWithAuthorization",
      message: { from: auth.from, to: auth.to, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore), nonce: auth.nonce },
      signature: payload.payload.signature,
    });
    recovered.push(who);
    const ok = getAddress(who) === getAddress(auth.from) && getAddress(auth.to) === getAddress(req.payTo) && auth.value === req.amount;
    return { isValid: ok, invalidReason: ok ? undefined : "invalid_exact_evm_payload_signature", payer: auth.from };
  });
  return { ...f, recovered };
}

function setup(basePayments: boolean) {
  const celo = recoveringFacilitator("eip155:42220");
  const base = recoveringFacilitator(BASE_NETWORK);
  let served = 0;
  const app = createApp({
    facilitator: celo.facilitator,
    basePayments,
    baseFacilitator: base.facilitator,
    briefing: async (city: string) => (served++, { city, unit: "F", currentTemp: 70, todayMax: 75, todayMin: 60, tomorrowMax: 74, tomorrowMin: 59 }),
    marketBrief: async (city: string) => (served++, { city, date: "2026-12-13" }),
    signals: async () => (served++, { generatedAt: new Date(NOW).toISOString(), model: "m", markets: [], skipped: [], disclaimer: "d" }) as any,
    now: () => NOW,
  });
  return { app, celo, base, served: () => served };
}

// What eth_signTypedData_v4 does in a wallet, with a local test key.
async function walletSign(account: ReturnType<typeof privateKeyToAccount>, json: string) {
  const d = JSON.parse(json);
  const { EIP712Domain: _drop, ...types } = d.types;
  return account.signTypedData({ domain: d.domain, types, primaryType: d.primaryType, message: d.message });
}

// The page's pay() flow, step for step, using the page's own BuyCore.
async function payLikeThePage(app: any, path: string, network: string, asset: string, account = privateKeyToAccount(generatePrivateKey())) {
  const challenge = await app.request(path, { headers: { accept: "application/json" } });
  assert.equal(challenge.status, 402);
  const required = Core.b64ToJson(challenge.headers.get("payment-required"));
  const accept = Core.pickAccept(required, network, asset);
  assert.ok(accept, `accept for ${network} ${asset}`);
  const auth = Core.authorizationFor(accept, account.address, Math.floor(Date.now() / 1000), "0x" + "11".repeat(32));
  const typed = Core.typedData(accept, auth);
  const sig = await walletSign(account, JSON.stringify(typed));
  const res = await app.request(path, { headers: { accept: "application/json", "payment-signature": Core.paymentHeader(required, accept, auth, sig) } });
  return { res, account, accept, typed };
}

test("GET /buy is free, 200 HTML, and carries Base 8453 and Celo 42220 chain params, wallet deep links and the MiniPay route", async () => {
  const { app } = setup(true);
  const res = await app.request("/buy");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  const html = await res.text();
  for (const s of ['"8453":', '"42220":', '"0x2105"', '"0xa4ec"', "wallet_switchEthereumChain", "wallet_addEthereumChain", "eth_signTypedData_v4", "eip6963:requestProvider", "https://metamask.app.link/dapp/", "https://go.cb-w.com/dapp?cb_url=", "https://metamask.io/download/", 'href="/minipay"', "payment-signature", "No wallet found in this browser.", '<meta name="viewport"'])
    assert.ok(html.includes(s), s);
  for (const label of ["USDC on Base", "USDC on Celo", "USDT on Celo"]) assert.ok(JSON.stringify(buyPayOptions(true)).length && html.includes('"chain":"Base"') && html.includes('"symbol":"USDT"'), label);
  // Same look as /minipay: shared page CSS, theme toggle, Telegram links, developer credit.
  assert.ok(html.includes("--accent:#35d07f") && html.includes("theme-toggle"));
  assert.ok(html.includes('<a href="https://t.me/WeatherMarketAlerts" target="_blank" rel="noopener">Alerts channel</a>'));
  assert.ok(html.includes('Developer: <a href="https://github.com/pedieth"'));
});

test("/buy inline scripts parse (no template-literal escaping damage)", async () => {
  const html = buyHtml({ cities: ["NYC", "London"], marketCities: ["NYC", "London"], basePayments: true });
  const scripts = html.split("<script>").slice(1).map((part) => part.slice(0, part.indexOf("</" + "script>")));
  assert.ok(scripts.length >= 1);
  for (const s of scripts) assert.doesNotThrow(() => new Script(s));
  assert.ok(scripts.some((x) => x.includes("BuyCore") && x.includes("eth_signTypedData_v4")), "the buy script is inline");
});

test("/buy without Base payments lists only the Celo options", () => {
  assert.deepEqual(buyPayOptions(false).map((o) => [o.network, o.symbol]), [["eip155:42220", "USDC"], ["eip155:42220", "USDT"]]);
  assert.deepEqual(buyPayOptions(true).map((o) => [o.network, o.symbol]), [[BASE_NETWORK, "USDC"], ["eip155:42220", "USDC"], ["eip155:42220", "USDT"]]);
  assert.equal(BUY_CHAINS[8453].chainId, "0x2105");
  assert.equal(BUY_CHAINS[42220].chainId, "0xa4ec");
  assert.equal(parseInt(BUY_CHAINS[42220].chainId, 16), 42220);
});

for (const [name, network, asset, domain, payTo] of [
  ["USDC on Celo", "eip155:42220", USDC, USDC_DOMAIN, null],
  ["USDT on Celo", "eip155:42220", USDT, USDT_DOMAIN, null],
  ["USDC on Base", BASE_NETWORK, BASE_USDC, BASE_USDC_DOMAIN, BASE_PAY_TO],
] as const) {
  test(`page flow pays /briefing with ${name}: signature verified, data served, settled once`, async () => {
    const { app, celo, base } = setup(true);
    const { res, account, accept, typed } = await payLikeThePage(app, "/briefing?city=Lagos", network, asset);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).city, "Lagos");
    const fac = network === BASE_NETWORK ? base : celo;
    const other = network === BASE_NETWORK ? celo : base;
    assert.equal(fac.calls.verify.length, 1);
    assert.equal(fac.calls.settle.length, 1);
    assert.equal(other.calls.settle.length, 0);
    assert.equal(getAddress(fac.recovered[0]), account.address);
    // Signed exactly what the 402 asked: chain, token domain, payTo, amount.
    assert.equal(typed.domain.chainId, Number(network.split(":")[1]));
    assert.equal(typed.domain.name, domain.name);
    assert.equal(typed.domain.version, domain.version);
    assert.equal(getAddress(typed.domain.verifyingContract), getAddress(asset));
    assert.equal(accept.amount, "10000");
    if (payTo) assert.equal(getAddress(typed.message.to), payTo);
    const settled = decodeHeader(res.headers.get("payment-response"));
    assert.equal(settled.success, true);
  });
}

test("page flow pays /market-brief ($0.03) and /signal/weather-markets ($0.05) through the same middleware", async () => {
  const { app } = setup(true);
  const mb = await payLikeThePage(app, "/market-brief?city=London", BASE_NETWORK, BASE_USDC);
  assert.equal(mb.res.status, 200);
  assert.equal(mb.accept.amount, "30000");
  const sg = await payLikeThePage(app, "/signal/weather-markets", "eip155:42220", USDT);
  assert.equal(sg.res.status, 200);
  assert.equal(sg.accept.amount, "50000");
});

test("a bad signature is refused: 402, nothing served, nothing settled, plain-words reason", async () => {
  const { app, celo, served } = setup(false);
  const challenge = await app.request("/briefing?city=NYC", { headers: { accept: "application/json" } });
  const required = Core.b64ToJson(challenge.headers.get("payment-required"));
  const accept = Core.pickAccept(required, "eip155:42220", USDC);
  const signer = privateKeyToAccount(generatePrivateKey());
  const claimed = privateKeyToAccount(generatePrivateKey()); // authorization says someone else
  const auth = Core.authorizationFor(accept, claimed.address, Math.floor(Date.now() / 1000), "0x" + "22".repeat(32));
  const sig = await walletSign(signer, JSON.stringify(Core.typedData(accept, auth)));
  const res = await app.request("/briefing?city=NYC", { headers: { accept: "application/json", "payment-signature": Core.paymentHeader(required, accept, auth, sig) } });
  assert.equal(res.status, 402);
  assert.equal(served(), 0);
  assert.equal(celo.calls.settle.length, 0);
  assert.match(Core.reasonText("invalid_exact_evm_payload_signature"), /signature was not accepted.*Nothing was charged/);
  assert.match(Core.reasonText("insufficient_funds"), /Not enough balance/);
});

test("Base is not offered by the live 402 when Base payments are off: pickAccept returns null", async () => {
  const { app } = setup(false);
  const res = await app.request("/briefing?city=NYC", { headers: { accept: "application/json" } });
  const required = Core.b64ToJson(res.headers.get("payment-required"));
  assert.equal(Core.pickAccept(required, BASE_NETWORK, BASE_USDC), null);
  assert.ok(Core.pickAccept(required, "eip155:42220", USDT));
});

test("BuyCore helpers: base64 round trip (UTF-8), chain ids, balanceOf data, wallet error texts", () => {
  const o = { a: "Zürich °C", n: 1 };
  assert.deepEqual(Core.b64ToJson(Core.jsonToB64(o)), o);
  assert.equal(Core.chainIdOf("eip155:8453"), 8453);
  assert.equal(Core.chainIdOf("solana:x"), null);
  assert.equal(Core.hexChain(42220), "0xa4ec");
  assert.equal(Core.balanceOfData("0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51"), "0x70a08231000000000000000000000000604052c4c5e1b179b24f470ac9ebdfcc2e8adc51");
  assert.equal(Core.usd("10000"), "$0.01");
  assert.match(Core.walletErrorText({ code: 4001 }, "sign"), /cancelled.*Nothing was charged/);
  assert.match(Core.walletErrorText({ code: 4001 }, "switch"), /Network switch cancelled/);
  assert.match(Core.walletErrorText({ code: -32002 }, "connect"), /already has a request waiting/);
  assert.throws(() => Core.typedData({ network: "eip155:8453", asset: BASE_USDC, extra: {} }, {}), /no signing domain/);
  const auth = Core.authorizationFor({ payTo: BASE_PAY_TO, amount: "10000", maxTimeoutSeconds: 300 }, "0x0000000000000000000000000000000000000001", 1000, "0x" + "00".repeat(32));
  assert.deepEqual([auth.validAfter, auth.validBefore, auth.value], ["0", "1300", "10000"]);
});

test("links to /buy: landing CTA, /minipay outside-MiniPay notice, /app next to Buy with MiniPay (earlier fixes kept)", async () => {
  const { app } = setup(true);
  const landing = await (await app.request("/", { headers: { accept: "text/html" } })).text();
  assert.ok(landing.includes('<a class="btn" href="/buy">Buy with any wallet</a>'));
  assert.ok(landing.includes('<a class="btn" href="/minipay">Pay from MiniPay</a>'));
  const mp = await (await app.request("/minipay")).text();
  const outside = mp.slice(mp.indexOf('<section id="outside"'), mp.indexOf("</section>", mp.indexOf('<section id="outside"')));
  assert.ok(outside.includes('<a href="/buy">buy with any wallet</a>'));
  assert.ok(outside.includes("GET /briefing?city=NYC"));
  const html = await (await app.request("/app")).text();
  const paid = html.slice(html.indexOf('<section class="paid" id="paid">'), html.indexOf("</section>", html.indexOf('id="paid"')));
  const row = paid.slice(paid.indexOf("Weather briefing"), paid.indexOf("</li>", paid.indexOf("Weather briefing")));
  assert.ok(row.includes('<a class="ext buy-btn" href="/minipay" target="_blank" rel="noopener">Buy with MiniPay</a><a class="ext buy-btn" href="/buy" target="_blank" rel="noopener">Buy with any wallet</a>'));
  assert.ok(paid.includes('<a class="ext" href="/buy" target="_blank" rel="noopener">buy the briefing, market brief or signals</a>'));
  assert.ok(paid.includes("People: buy the briefing in the MiniPay wallet. Agents: pay per request with x402 (Base or Celo)."));
  assert.ok(html.includes('closest("a.ext")') && html.includes("tg.openLink(a.href)"));
  assert.ok(html.includes(`closest('a[href="#paid"]')`) && html.includes('getElementById("paid")'));
  assert.ok(html.includes('Developer: <a class="ext" href="https://github.com/pedieth" target="_blank" rel="noopener">pedieth</a>'));
  assert.equal((await app.request("/health")).status, 200);
});
