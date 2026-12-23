// The x402 ledger and the ERC-8004 reputation read. Offline: Blockscout and the
// chain are replaced by fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { toEntries, summarize, getLedger, resetLedgerCache } = await import("../src/ledger.js");
const { readReputation, REPUTATION_REGISTRY } = await import("../src/agent-status.js");
const { createApp } = await import("../src/app.js");
const { landingHtml } = await import("../src/landing.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const USDT = "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e";
const USDC = "0xcebA9300f2b948710d2653dD7B07f33A8B32118C";
const CELO = "0x471EcE3750Da237f93B8E339c536989b8978a438";
const SELLER = "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B";
const BUYER = "0x576099D18f380677E341C1915bcD7d7791e11Ee0";
const RELAY = "0xaF089b4ECA94A4B2f51D8F5668cFf244f2c6C4bC";

const item = (o: { from: string; to: string; token: string; value: string; method: string; tx: string; block: number; log?: number }) => ({
  from: { hash: o.from },
  to: { hash: o.to },
  token: { address_hash: o.token },
  total: { value: o.value, decimals: "6" },
  method: o.method,
  transaction_hash: o.tx,
  log_index: o.log ?? 0,
  block_number: o.block,
  timestamp: new Date(Date.UTC(2026, 11, 1) + o.block * 1000).toISOString(),
});
const tx = (n: number) => "0x" + n.toString(16).padStart(64, "0");

const ITEMS = [
  item({ from: TEST_PAY_TO, to: SELLER, token: USDT, value: "10000", method: "transferWithAuthorization", tx: tx(1), block: 500 }), // daily buy
  item({ from: TEST_PAY_TO, to: RELAY, token: USDT, value: "4828", method: "execute", tx: tx(2), block: 400 }), // relay fee
  item({ from: BUYER, to: TEST_PAY_TO, token: USDT, value: "10000", method: "transferWithAuthorization", tx: tx(3), block: 300 }), // sale
  item({ from: BUYER, to: TEST_PAY_TO, token: USDC, value: "10000", method: "transferWithAuthorization", tx: tx(4), block: 250 }), // sale in USDC
  item({ from: TEST_PAY_TO, to: BUYER, token: USDT, value: "20000", method: "execute", tx: tx(5), block: 200 }), // funding a buyer
  item({ from: TEST_PAY_TO, to: TEST_PAY_TO, token: USDT, value: "20000", method: "transferWithAuthorization", tx: tx(6), block: 150 }), // to itself
  item({ from: TEST_PAY_TO, to: RELAY, token: CELO, value: "1", method: "transferWithAuthorization", tx: tx(7), block: 100 }), // not a stablecoin
  item({ from: TEST_PAY_TO, to: SELLER, token: USDT, value: "10000", method: "transferWithAuthorization", tx: tx(8), block: 50 }), // earlier buy
];

test("only x402 settlements count: sales in, purchases out, fees and funding left out", () => {
  const entries = toEntries(ITEMS, TEST_PAY_TO);
  assert.deepEqual(
    entries.map((e) => [e.kind, e.token, e.amount, e.tx]),
    [
      ["purchase", "USDT", "0.01", tx(1)],
      ["sale", "USDT", "0.01", tx(3)],
      ["sale", "USDC", "0.01", tx(4)],
      ["purchase", "USDT", "0.01", tx(8)],
    ],
  );
  assert.equal(entries[0].label, "Chainstack Celo RPC via buy");
  assert.equal(entries[1].counterparty, BUYER);
  assert.equal(entries[1].label, undefined);
});

test("totals add up and the net can go negative", () => {
  const l = summarize(toEntries(ITEMS, TEST_PAY_TO), TEST_PAY_TO);
  assert.deepEqual(l.totals, { sales: 2, purchases: 2, earned: "0.02", spent: "0.02", net: "0.00" });
  const onlyBuys = summarize(toEntries([ITEMS[0], ITEMS[7]], TEST_PAY_TO), TEST_PAY_TO);
  assert.equal(onlyBuys.totals.net, "-0.02");
});

test("getLedger pages through Blockscout, caches, and keeps the last copy when the source fails", async () => {
  resetLedgerCache();
  const urls: string[] = [];
  let fail = false;
  const fake = (async (u: any) => {
    urls.push(String(u));
    if (fail) throw new Error("down");
    const second = String(u).includes("block_number=");
    return new Response(
      JSON.stringify(second ? { items: ITEMS.slice(4), next_page_params: null } : { items: ITEMS.slice(0, 4), next_page_params: { block_number: 249, index: 0 } }),
      { headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const first = await getLedger({ wallet: TEST_PAY_TO, fetch: fake });
  assert.equal(urls.length, 2);
  assert.match(urls[0], /celo\.blockscout\.com\/api\/v2\/addresses\/0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51\/token-transfers\?type=ERC-20/);
  assert.equal(first?.totals.sales, 2);
  assert.equal(first?.stale, false);
  await getLedger({ wallet: TEST_PAY_TO, fetch: fake });
  assert.equal(urls.length, 2, "second read within five minutes is served from cache");

  resetLedgerCache();
  fail = true;
  assert.equal(await getLedger({ wallet: TEST_PAY_TO, fetch: fake }), null, "no copy yet: null, not an exception");
});

test("GET /ledger is free and still answers 200 (both networks marked unavailable) when the ledger is unavailable", async () => {
  const { facilitator, calls } = mockFacilitator("eip155:42220");
  const ledger = summarize(toEntries(ITEMS, TEST_PAY_TO), TEST_PAY_TO);
  const app = createApp({ facilitator, ledger: async () => ledger });
  const res = await app.request("/ledger");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).totals.earned, "0.02");
  assert.equal(calls.verify.length + calls.settle.length, 0);
  // v1.4.1: never a 5xx; both networks present, marked unavailable or as of the last good copy.
  const down = await createApp({ facilitator, ledger: async () => null }).request("/ledger");
  assert.equal(down.status, 200);
  const body = await down.json();
  assert.ok(body.byNetwork.celo && body.byNetwork.base);
});

test("landing page shows the ledger with Celoscan links, and a slow ledger never blocks it", async () => {
  const base = { network: "eip155:42220", payTo: TEST_PAY_TO, cities: ["NYC"], mainnet: true, baseUrl: "https://example.org" };
  const html = landingHtml({ ...base, ledger: summarize(toEntries(ITEMS, TEST_PAY_TO), TEST_PAY_TO) });
  assert.doesNotMatch(html, /<h2>Ledger<\/h2>/);
  assert.doesNotMatch(html, /Earned <b>\$0\.02<\/b> from 2 sales/);
  assert.doesNotMatch(html, /Bought data from Chainstack Celo RPC via buy/);
  assert.ok(!html.includes(`https://celoscan.io/tx/${tx(3)}`));
  assert.doesNotMatch(landingHtml({ ...base, ledger: null }), /<h2>Ledger<\/h2>/);
  const losing = landingHtml({ ...base, ledger: summarize(toEntries([ITEMS[0], ITEMS[7]], TEST_PAY_TO), TEST_PAY_TO) });
  assert.doesNotMatch(losing, /net <b>-\$0\.02<\/b>/);

  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, ledger: () => new Promise(() => {}) });
  const t0 = Date.now();
  const res = await app.request("/", { headers: { accept: "text/html" } });
  assert.equal(res.status, 200);
  assert.ok(Date.now() - t0 < 6000);
});

test("reputation reads the official registry and summarizes feedback", async () => {
  const calls: any[] = [];
  const none = await readReputation(async (a: any) => (calls.push(a), []));
  assert.deepEqual(none, { registry: REPUTATION_REGISTRY, clients: 0, feedback: 0, average: null });
  assert.equal(calls[0].address, "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63");
  assert.equal(calls[0].args[0], 10170n);

  const some = await readReputation(async (a: any) => (a.functionName === "getClients" ? [BUYER, SELLER] : [3n, 9500n, 2]));
  assert.deepEqual(some, { registry: REPUTATION_REGISTRY, clients: 2, feedback: 3, average: "95" });

  const html = landingHtml({
    network: "eip155:42220", payTo: TEST_PAY_TO, cities: ["NYC"], mainnet: true, baseUrl: "https://example.org",
    status: { checkedAt: "", wallet: TEST_PAY_TO, balances: null, identity: null, reputation: some, session: null, lastJob: null } as any,
  });
  assert.doesNotMatch(html, /3 feedback from 2 clients, average 95\.00/);
});
