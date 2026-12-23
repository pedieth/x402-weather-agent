// /ledger resilience (v1.4.1): Celo read from the chain over RPC, explorer
// fallbacks with retry, last-good cache with an "as of" note, and a /ledger
// route that always answers 200 with both networks. Offline: fake readers and
// fake fetches only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestEnv, mockFacilitator, TEST_PAY_TO } from "./helpers.js";

setTestEnv("mainnet");
const { getLedger, resetLedgerCache, unavailableLedger, celoscanToItems, toEntries } = await import("../src/ledger.js");
const { scanCelo, CELO_LEDGER_FROM_BLOCK } = await import("../src/celo-ledger.js");
const { withRetry, RpcPool, LastGoodStore, utcStamp } = await import("../src/ledger-resilience.js");
const { baseLedgerEntries, resetBaseLedger } = await import("../src/base-ledger.js");
const { createApp } = await import("../src/app.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const USDT = "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e" as const;
const USDC = "0xcebA9300f2b948710d2653dD7B07f33A8B32118C" as const;
const BUYER = "0x576099D18f380677E341C1915bcD7d7791e11Ee0" as const;
const SELLER = "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B" as const; // data seller
const FUNDER = "0x1111111111111111111111111111111111111111" as const;
const tx = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const noSleep = { retries: 2, baseMs: 1, maxMs: 1 };

const forbidden = (async () => new Response("<html>Just a moment...</html>", { status: 403 })) as unknown as typeof fetch;

// A fake chain: transfers by block, classification by tx.
function fakeReader(head: bigint, opts: { failAfter?: bigint; failAll?: boolean; off?: bigint } = {}) {
  const off = opts.off ?? 0n;
  const logs = ([
    { token: USDT, from: BUYER, to: TEST_PAY_TO, value: 10_000n, tx: tx(1), logIndex: 0, block: 100n, how: "x402" }, // sale
    { token: USDT, from: TEST_PAY_TO, to: SELLER, value: 10_000n, tx: tx(2), logIndex: 0, block: 6_000n, how: "x402" }, // daily buy
    { token: USDC, from: FUNDER, to: TEST_PAY_TO, value: 5_000_000n, tx: tx(3), logIndex: 0, block: 7_000n, how: "minipay" }, // funding via transfer(), not the price
    { token: USDC, from: BUYER, to: TEST_PAY_TO, value: 10_000n, tx: tx(4), logIndex: 0, block: 12_000n, how: "minipay" }, // MiniPay sale
    { token: USDT, from: TEST_PAY_TO, to: FUNDER, value: 4_828n, tx: tx(5), logIndex: 0, block: 12_500n, how: null }, // relay fee
  ] as const).map((l) => ({ ...l, block: l.block + off }));
  const windows: [bigint, bigint][] = [];
  const r = {
    source: "Celo token transfers via JSON-RPC eth_getLogs (fake)",
    blockNumber: async () => {
      if (opts.failAll) throw new Error("rpc down");
      return head;
    },
    transfers: async ({ from, to, fromBlock, toBlock }: any) => {
      if (opts.failAll || (opts.failAfter !== undefined && fromBlock > opts.failAfter)) throw new Error("rpc 403");
      windows.push([fromBlock, toBlock]);
      return logs.filter((l) => l.block >= fromBlock && l.block <= toBlock && (!from || l.from === from) && (!to || l.to === to));
    },
    classify: async (h: string) => (logs.find((l) => l.tx === h)?.how ?? null) as any,
    blockTime: async (b: bigint) => 1_796_000_000 + Number(b),
  };
  return { r, windows };
}

test("withRetry backs off exponentially and gives up after the retries", async () => {
  const waits: number[] = [];
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new Error("403"); }, { retries: 3, baseMs: 100, maxMs: 250, sleep: async (ms) => void waits.push(ms) }), /403/);
  assert.equal(calls, 4);
  assert.deepEqual(waits, [100, 200, 250]);
  let n = 0;
  assert.equal(await withRetry(async () => (++n < 3 ? Promise.reject(new Error("x")) : "ok"), { retries: 2, baseMs: 1, sleep: async () => {} }), "ok");
});

test("RpcPool falls back to the next endpoint on 403 and on a pruned (null) receipt", async () => {
  const hits: string[] = [];
  const f = (async (u: any, init: any) => {
    hits.push(String(u));
    const body = JSON.parse(init.body);
    if (String(u).includes("a.example")) return new Response("forbidden", { status: 403 });
    if (String(u).includes("b.example")) return Response.json({ jsonrpc: "2.0", id: 1, result: body.method === "eth_blockNumber" ? "0x10" : null });
    return Response.json({ jsonrpc: "2.0", id: 1, result: { logs: [] } });
  }) as typeof fetch;
  const pool = new RpcPool(["https://a.example", "https://b.example", "https://c.example"], { fetch: f, retry: noSleep });
  assert.equal(await pool.call("eth_blockNumber", []), "0x10");
  assert.deepEqual(await pool.call("eth_getTransactionReceipt", ["0x1"], { acceptNull: false }), { logs: [] });
  assert.ok(hits.some((h) => h.includes("c.example")), "null receipt moved on to the next endpoint");
});

test("scanCelo: x402 and MiniPay only, 5,000-block windows, a failure keeps the windows already read", async () => {
  const { r, windows } = fakeReader(14_999n);
  const state = { wallet: TEST_PAY_TO, scannedTo: -1n, entries: [] as any[] };
  const out = await scanCelo(r as any, state, { [SELLER.toLowerCase()]: "Chainstack Celo RPC via buy" }, { window: 5000n, maxWindows: 10, concurrency: 2 });
  assert.equal(out.complete, true);
  assert.ok(windows.every(([a, b]) => b - a + 1n <= 5000n));
  assert.deepEqual(state.entries.map((e) => [e.kind, e.token, e.amount, e.via, e.label ?? ""]), [
    ["sale", "USDC", "0.01", "minipay", "MiniPay transfer"],
    ["purchase", "USDT", "0.01", "x402", "Chainstack Celo RPC via buy"],
    ["sale", "USDT", "0.01", "x402", ""],
  ]);

  const partial = fakeReader(14_999n, { failAfter: 4_999n });
  const st2 = { wallet: TEST_PAY_TO, scannedTo: -1n, entries: [] as any[] };
  const o2 = await scanCelo(partial.r as any, st2, {}, { window: 5000n, maxWindows: 10, concurrency: 1 });
  assert.equal(o2.complete, false);
  assert.equal(st2.scannedTo, 4_999n, "progress kept up to the last good window");
  await assert.rejects(scanCelo(fakeReader(1n, { failAll: true }).r as any, { wallet: TEST_PAY_TO, scannedTo: -1n, entries: [] }, {}, {}));
});

test("explorer 403: Celo comes from the RPC, both networks render, and the copy is cached to disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const file = join(dir, "cache.json");
  const store = new LastGoodStore({ file });
  resetLedgerCache(store);
  const { r } = fakeReader(CELO_LEDGER_FROM_BLOCK + 14_999n, { off: CELO_LEDGER_FROM_BLOCK });
  const urls: string[] = [];
  const explorer = (async (u: any) => (urls.push(String(u)), new Response("blocked", { status: 403 }))) as typeof fetch;
  const base = async () => ({ entries: [], stale: false, complete: true, buyer: null });
  const l = (await getLedger({ wallet: TEST_PAY_TO as any, fetch: explorer, celoReader: r as any, base, store, retry: noSleep }))!;
  assert.equal(urls.length, 0, "RPC answered, so the explorer is not asked");
  assert.equal(l.byNetwork!.celo.available, true);
  assert.equal(l.byNetwork!.celo.stale, false);
  assert.equal(l.byNetwork!.celo.sales, 2);
  assert.match(l.byNetwork!.celo.source, /JSON-RPC/);
  assert.ok(l.byNetwork!.base, "Base row present");
  assert.ok(existsSync(file));
  const disk = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(disk.celo.entries.length, 3);
  assert.equal(disk.celo.scannedTo, String(CELO_LEDGER_FROM_BLOCK + 14_999n));

  // Restart: new process state, every Celo source down -> the disk copy, stale, with asOf.
  const restarted = new LastGoodStore({ file });
  resetLedgerCache(restarted);
  const down = fakeReader(1n, { failAll: true });
  const s = (await getLedger({ wallet: TEST_PAY_TO as any, fetch: forbidden, celoReader: down.r as any, base, store: restarted, celoscanKey: null, retry: noSleep }))!;
  assert.equal(s.byNetwork!.celo.stale, true);
  assert.equal(s.byNetwork!.celo.sales, 2);
  assert.equal(s.byNetwork!.celo.asOf, disk.celo.asOf);
  assert.match(s.byNetwork!.celo.note!, /^Celo as of \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(live source unavailable\)$/);
  assert.match(s.staleNote!, /Celo as of/);
});

test("RPC down and Blockscout 403: Celoscan is used when CELOSCAN_API_KEY is set", async () => {
  resetLedgerCache();
  const seen: string[] = [];
  const f = (async (u: any) => {
    seen.push(String(u));
    if (String(u).includes("blockscout")) return new Response("blocked", { status: 403 });
    return Response.json({ status: "1", message: "OK", result: [
      { hash: tx(9), blockNumber: "200", timeStamp: "1796000000", from: BUYER.toLowerCase(), to: TEST_PAY_TO.toLowerCase(), contractAddress: USDT.toLowerCase(), value: "10000", tokenDecimal: "6", functionName: "transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)", logIndex: "3" },
      { hash: tx(10), blockNumber: "150", timeStamp: "1795999000", from: TEST_PAY_TO.toLowerCase(), to: FUNDER, contractAddress: USDT.toLowerCase(), value: "4828", tokenDecimal: "6", functionName: "execute(address,uint256,bytes)" },
    ] });
  }) as typeof fetch;
  const l = (await getLedger({ wallet: TEST_PAY_TO as any, fetch: f, celoReader: fakeReader(1n, { failAll: true }).r as any, base: null, celoscanKey: "test-key", retry: noSleep }))!;
  assert.ok(seen.some((u) => u.includes("blockscout")) && seen.some((u) => u.includes("chainid=42220")));
  assert.equal(seen.filter((u) => u.includes("blockscout")).length, 3, "Blockscout retried twice with backoff");
  assert.match(l.byNetwork!.celo.source, /Celoscan/);
  assert.equal(l.byNetwork!.celo.sales, 1);
  assert.equal(l.byNetwork!.base.available, false, "Base row still present, marked unavailable");
  assert.equal(toEntries(celoscanToItems([{ hash: tx(11), from: BUYER, to: TEST_PAY_TO, contractAddress: USDC, value: "10000", methodId: "0xa9059cbb", blockNumber: "1", timeStamp: "1" }]), TEST_PAY_TO as any)[0].via, "minipay");
});

test("a slow Celo source never holds the page: the last good copy is served within the budget", async () => {
  const store = new LastGoodStore({ seed: { celo: { wallet: TEST_PAY_TO, asOf: "2026-12-23T08:15:00.000Z", scannedTo: "10", entries: [{ kind: "sale", token: "USDT", amount: "0.01", counterparty: BUYER, via: "x402", tx: tx(1), block: 5, at: "2026-12-20T00:00:00.000Z" }] } } as any });
  resetLedgerCache(store);
  const slow = { ...fakeReader(100n).r, blockNumber: () => new Promise<bigint>(() => {}) };
  const t0 = Date.now();
  const l = (await getLedger({ wallet: TEST_PAY_TO as any, celoReader: slow as any, base: null, store, budgetMs: 150 }))!;
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(l.byNetwork!.celo.stale, true);
  assert.equal(l.byNetwork!.celo.note, "Celo as of 2026-12-23 08:15 UTC (live source unavailable)");
  assert.equal(utcStamp("2026-12-23T08:15:59Z"), "2026-12-23 08:15 UTC");
});

test("Base: upstream down after a restart serves the kept copy with asOf", async () => {
  const store = new LastGoodStore({ seed: { base: { wallet: TEST_PAY_TO, buyer: "", asOf: "2026-12-22T10:00:00.000Z", scannedTo: "74000000", entries: [{ kind: "sale", token: "USDC", amount: "0.03", counterparty: BUYER, via: "x402", network: "base", tx: tx(7), block: 73_999_000, at: "2026-12-22T09:00:00.000Z" }] } } as any });
  resetBaseLedger(store);
  const down = { blockNumber: async () => { throw new Error("429"); } };
  const out = (await baseLedgerEntries({ reader: down as any, wallet: TEST_PAY_TO as any, buyer: null, now: 0 }))!;
  assert.equal(out.stale, true);
  assert.equal(out.asOf, "2026-12-22T10:00:00.000Z");
  assert.equal(out.entries[0].amount, "0.03");
  // And it resumes the scan from the kept block, not from the start.
  resetBaseLedger(store);
  const windows: bigint[][] = [];
  const up = { blockNumber: async () => 74_000_100n, transfers: async (a: any) => (windows.push([a.fromBlock, a.toBlock]), []), isAuthorizationTransfer: async () => true, blockTime: async () => 0 };
  const fresh = (await baseLedgerEntries({ reader: up as any, wallet: TEST_PAY_TO as any, buyer: null, now: 0 }))!;
  assert.deepEqual(windows[0], [74_000_001n, 74_000_100n]);
  assert.equal(fresh.entries.length, 1);
  assert.equal(fresh.stale, false);
});

test("GET /ledger always answers 200 with both networks, JSON by default and HTML for browsers", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const store = new LastGoodStore({ seed: { celo: { wallet: TEST_PAY_TO, asOf: "2026-12-23T08:15:00.000Z", scannedTo: "10", entries: [] }, base: { wallet: TEST_PAY_TO, buyer: "", asOf: "2026-12-23T07:00:00.000Z", scannedTo: "10", entries: [] } } as any });
  resetLedgerCache(store);
  // A ledger that never answers is cut off by the route's 4 s deadline.
  const hung = await createApp({ facilitator, ledger: () => new Promise<null>(() => {}) }).request("/ledger");
  assert.equal(hung.status, 200);
  assert.ok((await hung.json()).byNetwork.celo);
  for (const ledger of [async () => null, async () => { throw new Error("boom"); }]) {
    const app = createApp({ facilitator, ledger: ledger as any });
    const res = await app.request("/ledger");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.byNetwork.celo && body.byNetwork.base, "both networks present");
    assert.equal(body.byNetwork.celo.stale, true);
    assert.match(body.byNetwork.celo.note, /Celo as of 2026-12-23 08:15 UTC/);
    assert.match(body.byNetwork.base.note, /Base as of 2026-12-23 07:00 UTC/);
    const html = await app.request("/ledger", { headers: { accept: "text/html" } });
    assert.equal(html.status, 200);
    const page = await html.text();
    assert.match(page, /<section id="celo"><h2>Celo<\/h2>/);
    assert.match(page, /<section id="base"><h2>Base<\/h2>/);
    assert.match(page, /as of 2026-12-23 08:15 UTC/);
    const forced = await app.request("/ledger?format=json", { headers: { accept: "text/html" } });
    assert.match(forced.headers.get("content-type") ?? "", /application\/json/);
  }
  // Nothing kept at all: still 200, both rows marked unavailable.
  resetLedgerCache();
  const bare = unavailableLedger();
  assert.equal(bare.byNetwork!.celo.available, false);
  assert.equal(bare.byNetwork!.base.available, false);
  const res = await createApp({ facilitator, ledger: async () => null }).request("/ledger");
  assert.equal(res.status, 200);
});
