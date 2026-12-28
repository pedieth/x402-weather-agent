// Base side of /ledger and /status: x402 sales and purchases in Base USDC,
// and the Base wallet's balances.
//
// Base payments settle as EIP-3009 transferWithAuthorization on Base USDC, so
// a sale is a USDC Transfer into BASE_PAY_TO whose transaction also emitted
// USDC's AuthorizationUsed event; a purchase is the same out of BASE_PAY_TO
// or out of the dedicated Base buyer EOA (AGENT_BASE_BUYER_PRIVATE_KEY, see
// src/base-buy.ts), whose address is derived here so its purchases count in
// /ledger too. Other transfers (funding the buyer, moving funds) are left
// out, as on Celo: funding is a plain transfer, not transferWithAuthorization.
//
// Source: eth_getLogs on a public Base RPC (base.blockscout.com sits behind a
// bot challenge). The public node allows 50,000 blocks per getLogs call, so
// the scan starts at BASE_LEDGER_FROM_BLOCK (just before Base payments went
// live on 2026-12-14) and moves forward in 50,000-block windows; what was
// scanned is kept in memory, so after the first read only new blocks are
// fetched. Cached for five minutes; a failed read keeps the last copy.
import { createPublicClient, http, fallback, parseAbiItem, erc20Abi, formatUnits, formatEther, getAddress, toEventSelector, type Address, type Hex } from "viem";
import { BASE_USDC, BASE_PAY_TO } from "./config.js";
import { privateKeyToAccount } from "viem/accounts";
import type { LedgerEntry } from "./ledger.js";
import { envList, ledgerStore, setLedgerStore, LastGoodStore } from "./ledger-resilience.js";

export const BASE_LEDGER_RPC_URL = process.env.BASE_LEDGER_RPC_URL ?? "https://base-rpc.publicnode.com";
// v1.4.1: fallbacks after the primary (comma-separated BASE_LEDGER_RPC_URLS
// replaces the whole list). Each is retried with exponential backoff.
export const BASE_LEDGER_RPC_URLS = envList(process.env.BASE_LEDGER_RPC_URLS, [BASE_LEDGER_RPC_URL, "https://mainnet.base.org"]);
// Base block 70,650,000 is on 2026-12-14, before the first Base payment route
// was enabled (PR #30/#35, 2026-12-14 evening Tehran time).
export const BASE_LEDGER_FROM_BLOCK = BigInt(process.env.BASE_LEDGER_FROM_BLOCK ?? "70650000");
export const LOG_WINDOW = 50_000n;
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
// EIP-3009 AuthorizationUsed, emitted by USDC on every transferWithAuthorization.
const AUTH_USED_TOPIC = toEventSelector("AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");

// Address of the dedicated Base buyer EOA, derived from the env key the daily
// job signs with. Only the address leaves this function; the key is never
// logged or returned. Null when unset or malformed (Base buying is off then,
// or falls back to the agent wallet, which the scan already covers).
export function configuredBaseBuyerAddress(env: NodeJS.ProcessEnv = process.env): Address | null {
  // Note: AGENT_JOB_BASE=off stops buying, not ledger history, so it does not hide the buyer here.
  const key = env.AGENT_BASE_BUYER_PRIVATE_KEY?.trim();
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) return null;
  try {
    return privateKeyToAccount(key as Hex).address;
  } catch {
    return null;
  }
}

export interface BaseReader {
  blockNumber(): Promise<bigint>;
  transfers(args: { from?: Address; to?: Address; fromBlock: bigint; toBlock: bigint }): Promise<{ from: Address; to: Address; value: bigint; tx: Hex; logIndex: number; block: bigint }[]>;
  isAuthorizationTransfer(tx: Hex, authorizer?: Address): Promise<boolean>;
  blockTime(block: bigint): Promise<number>; // unix seconds
  balances(wallet: Address): Promise<{ ETH: string; USDC: string }>;
}

export function rpcBaseReader(url: string | string[] = BASE_LEDGER_RPC_URLS): BaseReader {
  const urls = Array.isArray(url) ? url : [url];
  // viem retries each endpoint with exponential backoff (retryDelay doubles), then moves to the next.
  const transports = urls.map((u) => http(u, { timeout: 8000, retryCount: 2, retryDelay: 250 }));
  const client = createPublicClient({ transport: transports.length === 1 ? transports[0] : fallback(transports) });
  return {
    blockNumber: () => client.getBlockNumber(),
    async transfers({ from, to, fromBlock, toBlock }) {
      const logs = await client.getLogs({ address: BASE_USDC, event: TRANSFER, args: { ...(from ? { from } : {}), ...(to ? { to } : {}) }, fromBlock, toBlock });
      return logs.map((l) => ({ from: l.args.from!, to: l.args.to!, value: l.args.value!, tx: l.transactionHash!, logIndex: l.logIndex!, block: l.blockNumber! }));
    },
    async isAuthorizationTransfer(tx, authorizer) {
      const r = await client.getTransactionReceipt({ hash: tx });
      return r.logs.some((l) => l.address.toLowerCase() === BASE_USDC.toLowerCase() && l.topics[0] === AUTH_USED_TOPIC &&
        (!authorizer || (l.topics[1] ?? "").toLowerCase().endsWith(authorizer.slice(2).toLowerCase())));
    },
    async blockTime(block) {
      return Number((await client.getBlock({ blockNumber: block })).timestamp);
    },
    async balances(wallet) {
      const [eth, usdc] = await Promise.all([client.getBalance({ address: wallet }), client.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [wallet] })]);
      return { ETH: Number(formatEther(eth)).toFixed(5), USDC: Number(formatUnits(usdc, 6)).toFixed(4) };
    },
  };
}

interface ScanState {
  scannedTo: bigint; // last block scanned (inclusive)
  entries: LedgerEntry[];
  buyer: string; // buyer address the scan covers ("" = wallet only)
}
let state: ScanState | null = null;
let cached: { at: number; value: LedgerEntry[]; buyerKey: string; complete: boolean } | null = null;
let inflight: Promise<{ entries: LedgerEntry[]; complete: boolean }> | null = null;
let inflightKey = "";
// Test hook: also swaps the shared last-good store for an empty in-memory one
// (or the one given), so tests never read or write the on-disk cache.
export function resetBaseLedger(store: LastGoodStore = new LastGoodStore()) {
  state = null;
  cached = null;
  inflight = null;
  inflightKey = "";
  setLedgerStore(store);
}

const TTL_MS = 5 * 60_000;
// One read never scans more than this many windows (the rest waits for the
// next read), so a page view stays bounded even after a long restart gap.
// v1.5.0: Base now makes about 5 blocks a second (~430k a day), so 12 windows
// of 50k (600k blocks) no longer caught up between visits; 60 windows cover
// about a week. Reads run behind the /ledger time budget and the background
// refresh (src/ledger.ts startLedgerRefresh), so a long read never holds a page.
export const MAX_WINDOWS_PER_READ = Math.max(1, Number(process.env.BASE_LEDGER_MAX_WINDOWS_PER_READ ?? 60) || 60);
// Smallest window a failing range is split down to before the read gives up
// for this round (a public node can refuse a busy 50k range but take halves).
export const MIN_LOG_WINDOW = 2_000n;

// v1.5.0: every window is committed (entries first, then scannedTo) before the
// next one starts. Before, scannedTo moved forward per window while the
// entries found were only merged after the whole loop, so an RPC error part
// way through skipped those windows' sales and purchases for good. Now a
// failure keeps every finished window, saves it, and ends the read as
// incomplete; only a read that finished no window at all throws.
async function scan(reader: BaseReader, wallet: Address, buyer: Address | null): Promise<{ entries: LedgerEntry[]; complete: boolean }> {
  const head = await reader.blockNumber();
  const buyerKey = buyer && buyer.toLowerCase() !== wallet.toLowerCase() ? buyer.toLowerCase() : "";
  // A different buyer than the kept scan covered means its history was never
  // read: start over rather than silently missing its earlier purchases.
  // v1.4.1: a fresh process resumes from the last good copy (on-disk cache or
  // the committed seed) when it covers the same wallet and buyer.
  const kept = state && state.buyer === buyerKey ? null : ledgerStore().get("base", wallet);
  const s: ScanState = state && state.buyer === buyerKey
    ? state
    : kept && (kept.buyer ?? "") === buyerKey && kept.scannedTo
      ? { scannedTo: BigInt(kept.scannedTo), entries: kept.entries.map((e) => ({ ...e })), buyer: buyerKey }
      : { scannedTo: BASE_LEDGER_FROM_BLOCK - 1n, entries: [], buyer: buyerKey };
  const seen = new Set(s.entries.map((e) => `${e.tx}:${e.kind}:${e.counterparty.toLowerCase()}`));
  const ours = new Set([wallet.toLowerCase(), ...(buyerKey ? [buyerKey] : [])]);
  const readWindow = async (from: bigint, to: bigint): Promise<LedgerEntry[]> => {
    const [ins, outs, buyerOuts] = await Promise.all([
      reader.transfers({ to: wallet, fromBlock: from, toBlock: to }),
      reader.transfers({ from: wallet, fromBlock: from, toBlock: to }),
      buyerKey ? reader.transfers({ from: buyer!, fromBlock: from, toBlock: to }) : Promise.resolve([]),
    ]);
    const found: LedgerEntry[] = [];
    for (const [kind, list] of [["sale", ins], ["purchase", [...outs, ...buyerOuts]]] as const) {
      for (const t of list) {
        if (t.from.toLowerCase() === t.to.toLowerCase()) continue;
        // Internal move between the agent wallet and its buyer is not trade.
        if (ours.has(t.from.toLowerCase()) && ours.has(t.to.toLowerCase())) continue;
        if (!(await reader.isAuthorizationTransfer(t.tx, t.from))) continue;
        found.push({
          kind,
          token: "USDC",
          amount: Number(formatUnits(t.value, 6)).toFixed(2),
          counterparty: getAddress(kind === "sale" ? t.from : t.to),
          via: "x402",
          network: "base",
          tx: t.tx,
          block: Number(t.block),
          at: new Date((await reader.blockTime(t.block)) * 1000).toISOString(),
        });
      }
    }
    return found;
  };
  const commit = (found: LedgerEntry[], to: bigint) => {
    for (const e of found) {
      const k = `${e.tx}:${e.kind}:${e.counterparty.toLowerCase()}`;
      if (!seen.has(k)) (seen.add(k), s.entries.push(e));
    }
    s.scannedTo = to; // only after this window's entries are in
  };
  let windows = 0;
  let size = LOG_WINDOW;
  let failure: unknown = null;
  while (s.scannedTo < head && windows < MAX_WINDOWS_PER_READ) {
    const from = s.scannedTo + 1n;
    const to = from + size - 1n > head ? head : from + size - 1n;
    try {
      commit(await readWindow(from, to), to);
      windows++;
    } catch (e) {
      // Split the range and try again; give up for this read below the floor.
      if (size / 2n >= MIN_LOG_WINDOW) {
        size = size / 2n;
        continue;
      }
      failure = e;
      break;
    }
  }
  const entries = [...s.entries].sort((a, b) => b.block - a.block);
  const complete = s.scannedTo >= head;
  if (windows > 0 || complete) state = s;
  const prev = ledgerStore().get("base", wallet);
  const asOf = complete || !prev || (prev.buyer ?? "") !== buyerKey ? new Date().toISOString() : prev.asOf;
  if (windows > 0 || complete) ledgerStore().put("base", { wallet, buyer: buyerKey, scannedTo: s.scannedTo.toString(), asOf, entries });
  if (failure && windows === 0) throw failure instanceof Error ? failure : new Error(String(failure));
  return { entries, complete };
}

// Base x402 entries for the wallet; null when the chain cannot be read and
// nothing was read before.
export async function baseLedgerEntries(opts: { reader?: BaseReader; wallet?: Address; buyer?: Address | null; now?: number } = {}): Promise<{ entries: LedgerEntry[]; stale: boolean; complete: boolean; buyer: Address | null; asOf?: string } | null> {
  const now = opts.now ?? Date.now();
  const buyer = opts.buyer !== undefined ? opts.buyer : configuredBaseBuyerAddress();
  const wallet = opts.wallet ?? BASE_PAY_TO;
  const buyerKey = buyer && buyer.toLowerCase() !== wallet.toLowerCase() ? buyer.toLowerCase() : "";
  if (cached && cached.buyerKey === buyerKey && now - cached.at < TTL_MS) {
    const asOf = cached.complete ? undefined : ledgerStore().get("base", wallet)?.asOf;
    return { entries: cached.value, stale: false, complete: cached.complete, buyer, ...(asOf ? { asOf } : {}) };
  }
  if (inflight && inflightKey !== buyerKey) await inflight.catch(() => null);
  if (!inflight) {
    const reader = opts.reader ?? rpcBaseReader();
    inflightKey = buyerKey;
    inflight = scan(reader, wallet, buyer)
      .then((value) => {
        cached = { at: now, value: value.entries, buyerKey, complete: value.complete };
        return value;
      })
      .finally(() => { inflight = null; inflightKey = ""; });
  }
  try {
    const v = await inflight;
    const asOf = v.complete ? undefined : ledgerStore().get("base", wallet)?.asOf;
    return { entries: v.entries, stale: false, complete: v.complete, buyer, ...(asOf ? { asOf } : {}) };
  } catch {
    const kept = ledgerStore().get("base", wallet);
    const keptOk = kept && (kept.buyer ?? "") === buyerKey ? kept : null;
    if (state && state.buyer === buyerKey) return { entries: [...state.entries].sort((a, b) => b.block - a.block), stale: true, complete: false, buyer, ...(keptOk ? { asOf: keptOk.asOf } : {}) };
    // Nothing read in this process: the last good copy from disk or the seed
    // (one made for another buyer setting still beats a blank Base section;
    // its own buyer is reported with it).
    const copy = keptOk ?? kept;
    if (!copy) return null;
    const copyBuyer = keptOk ? buyer : copy.buyer ? getAddress(copy.buyer) : null;
    return { entries: copy.entries.map((e) => ({ ...e })), stale: true, complete: false, buyer: copyBuyer, asOf: copy.asOf };
  }
}

let balCache: { at: number; value: { wallet: Address; ETH: string; USDC: string } } | null = null;
export async function baseBalances(reader: BaseReader = rpcBaseReader(), wallet: Address = BASE_PAY_TO) {
  if (balCache && Date.now() - balCache.at < 60_000) return balCache.value;
  const value = { wallet, ...(await reader.balances(wallet)) };
  balCache = { at: Date.now(), value };
  return value;
}
export function resetBaseBalances() {
  balCache = null;
}
