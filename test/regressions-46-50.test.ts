// Explicit regression guards for the December 2026 fixes #46-#50, so none of
// them can quietly come back:
//   #46 keep-warm self-ping on Render
//   #47 METAR 400-row cap: chunked station requests (settlement and /signal)
//   #48 free /stats and /settlement/history
//   #49 Base tx lookup in /verify (newest window first, small windows, 8 s)
//   #50 Base commit logs read through a log-capable RPC
// Offline: every upstream and chain is faked; no network, no keys, nothing sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTestEnv, mockFacilitator } from "./helpers.js";

setTestEnv("mainnet");
process.env.COMMIT_BASE_CONTRACT = "0x1111111111111111111111111111111111111111";
process.env.COMMIT_BASE_DEPLOY_BLOCK = "40000000";
process.env.COMMIT_BASE_SENDER = "0x2222222222222222222222222222222222222222";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const { keepWarmConfig } = await import("../src/keep-warm.js");
const M = await import("../src/market.js");
const S = await import("../src/signal.js");
const C = await import("../src/commit.js");
const { BASE_RPC_URL } = await import("../src/config.js");
const { createApp } = await import("../src/app.js");

const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

// ------------------------------------------------------------------ #46 keep-warm
test("#46 keep-warm: the server starts it, it targets /health every 10 min on Render, and /health stays free", async () => {
  assert.match(src("seller.ts"), /import \{ startKeepWarm \} from "\.\/keep-warm\.js"/);
  assert.match(src("seller.ts"), /^startKeepWarm\(\);?$/m, "seller.ts must call startKeepWarm()");
  const cfg = keepWarmConfig({ RENDER_EXTERNAL_URL: "https://x402-weather-agent.onrender.com" });
  assert.deepEqual(cfg, { url: "https://x402-weather-agent.onrender.com/health", intervalMs: 600_000 });
  // Render's free instance sleeps after 15 minutes idle: never longer than 14.
  assert.ok(keepWarmConfig({ RENDER_EXTERNAL_URL: "https://a.onrender.com", KEEP_WARM_MINUTES: "999" })!.intervalMs < 15 * 60_000);
  const app = createApp({ facilitator: mockFacilitator("eip155:42220").facilitator, briefing: async (city: string) => ({ city }) });
  const res = await app.request("/health");
  assert.equal(res.status, 200, "/health is free; a 402 would make every ping a payment prompt");
});

// ---------------------------------------------------------- #47 METAR 400-row cap
test("#47 METAR chunks: every request expects well under 400 rows at the hours each caller uses", () => {
  assert.equal(M.METAR_ROW_CAP, 400);
  for (const hours of [24, 30, 36, 48]) {
    const size = M.metarChunkSize(hours);
    assert.ok(size >= 1);
    // 2.5 rows per station-hour (half-hourly stations plus SPECIs) stays under the cap.
    assert.ok(size * hours * 2.5 < 400, `${hours} h: ${size} stations per request`);
  }
  // 12 stations x 24 h was the live failure (400 rows, the oldest ~5 h lost).
  const ids = Array.from({ length: 12 }, (_, i) => `K${String(i).padStart(3, "0")}`);
  const chunks = M.metarChunks(ids, 24);
  assert.ok(chunks.length > 1);
  assert.deepEqual(chunks.flat(), ids, "no station dropped or duplicated");
  assert.equal(M.metarChunks(["EGLC"], 1000).length, 1, "a single station is still asked for");
});

test("#47 /signal uses the chunked METAR fetch: no request above the chunk size, every station asked for once", async () => {
  S.clearSignalCache();
  const NOW = Date.parse("2026-12-13T19:00:00Z");
  const metarCalls: string[][] = [];
  const f = (async (u: any) => {
    const url = String(u);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://gamma-api.polymarket.com/events")) return json([]);
    if (url.startsWith("https://api.met.no/")) return json({ properties: { meta: { updated_at: new Date(NOW).toISOString() }, timeseries: [] } });
    if (url.startsWith("https://api.weather.gov/")) return json({}, 404);
    if (url.startsWith("https://aviationweather.gov/api/data/metar")) {
      const ids = (new URL(url).searchParams.get("ids") ?? "").split(",").filter(Boolean);
      metarCalls.push(ids);
      // A source that caps at 400 rows, newest first.
      const rows = ids.flatMap((id) => Array.from({ length: 80 }, (_, i) => ({ icaoId: id, metarType: "METAR", obsTime: Math.floor(NOW / 1000) - i * 1800, rawOb: `${id} 000000Z` })));
      return json(rows.slice(0, 400));
    }
    throw new Error(`unexpected url ${url}`);
  }) as typeof fetch;
  await S.buildSignals({ fetch: f, now: () => NOW }).catch(() => undefined);
  assert.ok(metarCalls.length > 0, "METAR was asked for");
  const size = M.metarChunkSize(30);
  for (const ids of metarCalls) assert.ok(ids.length <= size, `request for ${ids.length} stations (max ${size})`);
  const flat = metarCalls.flat();
  assert.equal(new Set(flat).size, flat.length, "each station asked for once");
  assert.ok(!src("signal.ts").includes("getJson(doFetch, `${METAR_API}/metar?ids=${icaos.join(\",\")}"), "the single unchunked request must not return");
});

test("#47 a chunk that still hits the cap is split again; foreign rows dropped; settlement keeps the chunked path", async () => {
  const asked: string[][] = [];
  const load = async (ids: string[]) => {
    asked.push(ids);
    const rows = ids.flatMap((id) => Array.from({ length: 150 }, (_, i) => ({ icaoId: id, obsTime: i })));
    return [...rows.slice(0, 400), { icaoId: "ZZZZ", obsTime: 0 }];
  };
  const rows = await M.fetchMetarChunk(load, ["AAAA", "BBBB", "CCCC", "DDDD"]);
  assert.ok(asked.length > 1, "split after a capped answer");
  assert.ok(!rows.some((r) => r.icaoId === "ZZZZ"));
  for (const id of ["AAAA", "BBBB", "CCCC", "DDDD"]) assert.equal(rows.filter((r) => r.icaoId === id).length, 150, id);
  assert.match(src("settlement.ts"), /metarChunks\(/);
  assert.match(src("settlement.ts"), /fetchMetarChunk\(/);
});

// ------------------------------------------------- #48 /stats, /settlement/history
test("#48 /stats and /settlement/history stay free, listed in GET /, and the MCP history tool stays listed", async () => {
  const app = createApp({
    facilitator: mockFacilitator("eip155:42220").facilitator,
    briefing: async (city: string) => ({ city }),
    settlementHistory: (async () => ({ days: [] })) as any,
  });
  const info = (await (await app.request("/")).json()) as any;
  assert.match(info.routes["GET /stats"], /^free/);
  assert.match(info.routes["GET /settlement/history?city=London&date=YYYY-MM-DD"], /^free/);
  const stats = await app.request("/stats");
  assert.equal(stats.status, 200);
  const s = (await stats.json()) as any;
  for (const k of ["totals", "days", "persistence", "live"]) assert.ok(k in s, `/stats.${k}`);
  assert.equal((await app.request("/settlement/history")).status, 200);
  const list = (await (await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json()) as any;
  assert.ok(list.result.tools.some((t: any) => t.name === "get_settlement_history"));
});

// ------------------------------------------------------------- #49 Base tx lookup
test("#49 findCommitTx scans newest window first and stops at the first hit", async () => {
  const DAY = "2026-12-13";
  const headTs = Math.floor(Date.parse("2026-12-14T00:00:00Z") / 1000);
  const latest = 40_500_000n;
  const commitBlock = latest - 3_000n; // in the second window from the top
  const ranges: [bigint, bigint][] = [];
  const chain = {
    getBlockNumber: async () => latest,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: BigInt(headTs) - (latest - blockNumber) * 2n }),
    getLogs: async (a: any) => {
      ranges.push([a.fromBlock, a.toBlock]);
      return a.fromBlock <= commitBlock && commitBlock <= a.toBlock ? [{ args: { day: DAY }, transactionHash: "0x" + "ab".repeat(32) }] : [];
    },
    readContract: async () => "0x" + "0".repeat(64),
  };
  const tx = await C.findCommitTx(DAY, "0x2222222222222222222222222222222222222222", chain as any, { deployBlock: 40_000_000n, logWindow: 2000n, blockSeconds: 2 });
  assert.equal(tx, "0x" + "ab".repeat(32));
  assert.equal(ranges[0][1], latest, "first window ends at the head");
  assert.equal(ranges.length, 2, "stops at the first hit");
  assert.equal(ranges[1][1], ranges[0][0] - 1n, "then walks backwards without gaps");
  for (const [a, b] of ranges) assert.ok(b - a < 2000n);
});

test("#49 Base: 2000-block windows, and /verify waits up to 8 s for Base (was 3 s, too short)", () => {
  const bd = C.baseCommitDeps({}, "0x2222222222222222222222222222222222222222");
  assert.equal(bd?.logWindow, 2000n);
  assert.equal(bd?.cacheKey, "base");
  const verify = src("commit.ts").slice(src("commit.ts").indexOf("export async function verifyDay"));
  assert.match(verify, /setTimeout\(\(\) => r\(null\), 8000\)/);
});

// ---------------------------------------------------- #50 log-capable Base RPC
test("#50 Base commit lookups read logs through a log-capable RPC, not the configured hash RPC", () => {
  const bd = C.baseCommitDeps({}, "0x2222222222222222222222222222222222222222");
  const url = (bd?.chain as any)?.transport?.url;
  assert.equal(url, "https://base-rpc.publicnode.com");
  // mainnet.base.org answers eth_getLogs with 403: it must never be the log client.
  assert.notEqual(url, BASE_RPC_URL);
  // An injected chain (tests, other callers) still wins.
  const fake = { getLogs: async () => [] } as any;
  assert.equal(C.baseCommitDeps({ chain: fake }, "0x2222222222222222222222222222222222222222")?.chain, fake);
});
