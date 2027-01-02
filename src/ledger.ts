// The agent's x402 ledger: what it sold and what it bought, read from Celo.
//
// x402 "exact" payments settle as EIP-3009 transferWithAuthorization calls on
// the token, so every sale is a USDC or USDT transfer into the agent wallet made
// by that method, and every purchase is one out of it. Other transfers (relay
// fees, funding a test buyer, moving funds to itself) are not trade and are left
// out.
//
// MiniPay sales are the one exception: MiniPay cannot sign EIP-3009, so its
// buyers pay with a plain transfer() of exactly the briefing price (see
// src/minipay.ts). An incoming direct transfer of exactly $0.01 is counted as a
// sale labelled "MiniPay transfer". Funding the wallet uses other amounts and
// stays out. This is a rule on the chain data, not a record of redemptions
// (those live only in memory), so a $0.01 transfer that was never redeemed
// still counts: the agent was paid either way.
//
// Sources, in order (v1.4.1): (1) the chain itself over JSON-RPC
// (src/celo-ledger.ts: eth_getLogs in 5,000-block windows, resumed from the
// committed seed / on-disk cache, so only new blocks are read); (2) the Celo
// Blockscout API, retried with exponential backoff (it now often answers 403
// to servers); (3) the Celoscan / Etherscan v2 API when CELOSCAN_API_KEY is
// set. Results are cached for five minutes. When every source fails, the last
// good copy (memory, then .data/ledger-cache.json, then data/ledger-seed.json)
// is served with stale: true and asOf, so /ledger always shows both networks.
// A read never holds a page longer than LEDGER_READ_BUDGET_MS (default 3 s);
// a slow read keeps going in the background and fills the cache.
import { getAddress, formatUnits, type Address } from "viem";
import { USDC, USDT, SELLER_PAY_TO, BRIEFING_PRICE } from "./config.js";
import { DATA_SELLER_PAY_TO } from "./agent-job.js";
import { deliveryFor, type DeliveryCheck } from "./delivery.js";
import { baseLedgerEntries } from "./base-ledger.js";
import { BASE_PAY_TO } from "./config.js";
import { rpcCeloReader, scanCelo, CELO_LEDGER_FROM_BLOCK, type CeloReader, type CeloScanState } from "./celo-ledger.js";
import { classifyDemand, ownerAddresses, type DemandSummary, type PaymentClass, type LiveFunding } from "./demand.js";
import { LastGoodStore, ledgerStore, setLedgerStore, withRetry, envInt, utcStamp, type NetworkSnapshot, type RetryOptions } from "./ledger-resilience.js";

export const BLOCKSCOUT_API = "https://celo.blockscout.com/api/v2";

export interface LedgerEntry {
  kind: "sale" | "purchase";
  token: "USDC" | "USDT";
  amount: string; // decimal, 6 dp
  counterparty: Address;
  label?: string;
  via: "x402" | "minipay";
  network?: "celo" | "base"; // absent means Celo (entries before Base was added)
  tx: string;
  block: number;
  at: string; // ISO timestamp from the block
  // Purchases only: whether the seller delivered what was paid for, from the
  // buyer-side check in src/delivery.ts. "unchecked" when this process has no
  // record of it (bought before a restart, or before the check existed).
  delivery?: Pick<DeliveryCheck, "status" | "reason">;
  // Who paid (src/demand.ts): self-test, own-scheduled-job, agent-funded or
  // independent, why, and for independent sales whether the funding data
  // covered the window before the payment.
  class?: PaymentClass;
  classReason?: string;
  fundingChecked?: boolean;
}

export interface Ledger {
  wallet: Address;
  checkedAt: string;
  source: string;
  stale: boolean;
  totals: { sales: number; purchases: number; earned: string; spent: string; net: string };
  entries: LedgerEntry[]; // newest first, at most 20
  note: string;
  // Dedicated Base buyer EOA whose purchases are counted, when configured.
  baseBuyer?: Address;
  // Per-network totals, when Base was read too.
  byNetwork?: Record<string, NetworkTotals>;
  // v1.4.1: when the data is a last-good copy, the ISO time it was read and a
  // human note ("Celo as of 2026-12-23 08:15 UTC (live source unavailable)").
  asOf?: string;
  staleNote?: string;
  // Demand classification over every entry (not only the 20 shown), with the
  // independent sales counted separately (src/demand.ts).
  demand?: DemandSummary;
}

export interface NetworkTotals {
  sales: number;
  purchases: number;
  earned: string;
  spent: string;
  net: string;
  source: string;
  stale: boolean;
  // v1.4.1 (additive): false when nothing could be read yet for this network;
  // asOf is when its data was last read in full; note explains a stale row.
  available?: boolean;
  asOf?: string;
  note?: string;
}

const KNOWN: Record<string, string> = {
  [DATA_SELLER_PAY_TO.toLowerCase()]: "Chainstack Celo RPC via buy",
};

const fmt = (units: bigint) => {
  const neg = units < 0n;
  const s = Number(formatUnits(neg ? -units : units, 6)).toFixed(2);
  return neg ? `-${s}` : s;
};

// Turn Blockscout token-transfer items into ledger entries for one wallet.
export function toEntries(items: any[], wallet: Address): LedgerEntry[] {
  const me = wallet.toLowerCase();
  const tokens: Record<string, "USDC" | "USDT"> = { [USDC.toLowerCase()]: "USDC", [USDT.toLowerCase()]: "USDT" };
  const out: LedgerEntry[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const token = tokens[String(it?.token?.address_hash ?? it?.token?.address ?? "").toLowerCase()];
    if (!token) continue;
    const from = String(it?.from?.hash ?? "").toLowerCase();
    const to = String(it?.to?.hash ?? "").toLowerCase();
    if (from === to) continue;
    const isX402 = it?.method === "transferWithAuthorization";
    const isMiniPay = it?.method === "transfer" && to === me && String(it?.total?.value ?? "") === BRIEFING_PRICE;
    if (!isX402 && !isMiniPay) continue;
    const kind = to === me ? "sale" : from === me ? "purchase" : null;
    if (!kind) continue;
    const key = `${it.transaction_hash}:${it.log_index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const counterparty = getAddress(kind === "sale" ? from : to);
    out.push({
      kind,
      token,
      amount: Number(formatUnits(BigInt(it?.total?.value ?? 0), 6)).toFixed(2),
      counterparty,
      ...(KNOWN[counterparty.toLowerCase()] ? { label: KNOWN[counterparty.toLowerCase()] } : isMiniPay ? { label: "MiniPay transfer" } : {}),
      via: isMiniPay ? "minipay" : "x402",
      tx: String(it.transaction_hash),
      block: Number(it.block_number),
      at: String(it.timestamp),
    });
  }
  return out.sort((a, b) => b.block - a.block);
}

export const BLOCKSCOUT_SOURCE = "Celo token transfers via celo.blockscout.com";

export function summarize(entries: LedgerEntry[], wallet: Address, stale = false, source = BLOCKSCOUT_SOURCE): Ledger {
  const units = (e: LedgerEntry) => BigInt(Math.round(Number(e.amount) * 1e6));
  const earned = entries.filter((e) => e.kind === "sale").reduce((s, e) => s + units(e), 0n);
  const spent = entries.filter((e) => e.kind === "purchase").reduce((s, e) => s + units(e), 0n);
  return {
    wallet,
    checkedAt: new Date().toISOString(),
    source,
    stale,
    totals: {
      sales: entries.filter((e) => e.kind === "sale").length,
      purchases: entries.filter((e) => e.kind === "purchase").length,
      earned: fmt(earned),
      spent: fmt(spent),
      net: fmt(earned - spent),
    },
    entries: entries.slice(0, 20),
    note: "x402 settlements (EIP-3009 transfers of USDC and USDT) and MiniPay sales (direct $0.01 transfers to the agent), in USD. Relay gas fees and wallet funding are not included.",
  };
}

// ---- Celo sources ----

const RETRY: RetryOptions = { retries: 2, baseMs: 250, maxMs: 2000 };

async function fetchTransfers(wallet: Address, fetchImpl: typeof fetch, retry: RetryOptions = RETRY): Promise<any[]> {
  const items: any[] = [];
  let params: Record<string, string> | null = { type: "ERC-20" };
  for (let page = 0; params && page < 5; page++) {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    const body: any = await withRetry(async () => {
      const res = await fetchImpl(`${BLOCKSCOUT_API}/addresses/${wallet}/token-transfers?${qs}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`blockscout answered ${res.status}`);
      return res.json();
    }, retry);
    items.push(...(body?.items ?? []));
    params = body?.next_page_params ? { type: "ERC-20", ...body.next_page_params } : null;
  }
  return items;
}

// Celoscan / Etherscan v2 (chainid 42220) token transfers, turned into the
// Blockscout item shape so toEntries() applies the same rules. Only used when
// CELOSCAN_API_KEY is set; the key is sent to the API and never logged.
export const CELOSCAN_API_URL = process.env.CELOSCAN_API_URL ?? "https://api.etherscan.io/v2/api";
const METHOD_IDS: Record<string, string> = { "0xe3ee160e": "transferWithAuthorization", "0xcf092995": "transferWithAuthorization", "0xa9059cbb": "transfer" };
export function celoscanToItems(rows: any[]): any[] {
  return rows.map((r) => {
    const fn = String(r?.functionName ?? "").split("(")[0].trim();
    const method = fn || METHOD_IDS[String(r?.methodId ?? "").toLowerCase()] || "";
    return {
      from: { hash: r?.from },
      to: { hash: r?.to },
      token: { address_hash: r?.contractAddress },
      total: { value: String(r?.value ?? "0"), decimals: String(r?.tokenDecimal ?? "6") },
      method,
      transaction_hash: r?.hash,
      log_index: Number(r?.logIndex ?? r?.transactionIndex ?? 0),
      block_number: Number(r?.blockNumber ?? 0),
      timestamp: new Date(Number(r?.timeStamp ?? 0) * 1000).toISOString(),
    };
  });
}
async function fetchCeloscan(wallet: Address, key: string, fetchImpl: typeof fetch, retry: RetryOptions = RETRY): Promise<any[]> {
  const qs = new URLSearchParams({ chainid: "42220", module: "account", action: "tokentx", address: wallet, page: "1", offset: "1000", sort: "desc", apikey: key });
  const body: any = await withRetry(async () => {
    const res = await fetchImpl(`${CELOSCAN_API_URL}?${qs}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`celoscan answered ${res.status}`);
    const b: any = await res.json();
    if (!Array.isArray(b?.result)) throw new Error(`celoscan: ${String(b?.message ?? "no result").slice(0, 80)}`);
    return b;
  }, retry);
  return celoscanToItems(body.result);
}

const TTL_MS = 5 * 60_000;
export const LEDGER_READ_BUDGET_MS = envInt(process.env.LEDGER_READ_BUDGET_MS, 3000, 100);
let cached: { at: number; value: Ledger } | null = null;
let inflight: Promise<Ledger | null> | null = null;
let celoState: CeloScanState | null = null;
let celoReader: CeloReader | null = null;

// Test hook: forgets every cached copy. The process store is replaced by an
// empty in-memory one unless a store is given.
export function resetLedgerCache(store: LastGoodStore = new LastGoodStore()) {
  cached = null;
  inflight = null;
  celoState = null;
  celoReader = null;
  celoFundingsFrom = null;
  setLedgerStore(store);
}

// Adds the delivery result to each purchase at read time, so the 5-minute cache
// never hides a check made after it was filled.
export function withDeliveries(l: Ledger | null, lookup = deliveryFor): Ledger | null {
  if (!l) return l;
  return {
    ...l,
    entries: l.entries.map((e) => {
      if (e.kind !== "purchase") return e;
      const d = lookup(e.tx);
      return { ...e, delivery: d ? { status: d.status, ...(d.reason ? { reason: d.reason } : {}) } : { status: "unchecked" as const, reason: "no check recorded since the last restart" } };
    }),
  };
}

export interface LedgerOptions {
  wallet?: Address;
  fetch?: typeof fetch; // explorer fetch (Blockscout / Celoscan)
  base?: typeof baseLedgerEntries | null;
  celoReader?: CeloReader | null; // null skips the RPC source
  celoscanKey?: string | null;
  store?: LastGoodStore;
  budgetMs?: number;
  retry?: RetryOptions;
}

const label = (net: string, asOf: string | undefined, why: string) => `${net} as of ${asOf ? utcStamp(asOf) : "an earlier read"} (${why})`;

// A ledger rebuilt from a stored snapshot, marked stale with its asOf.
export function ledgerFromSnapshot(snap: NetworkSnapshot, why = "live source unavailable"): Ledger {
  const entries = snap.entries.map((e) => ({ ...e }));
  const l = summarize(entries, getAddress(snap.wallet), true, `last good copy of Celo token transfers (${why})`);
  celoEntriesAll.set(l, entries);
  return { ...l, asOf: snap.asOf, staleNote: label("Celo", snap.asOf, why) };
}

function snapshotFrom(l: Ledger, entries: LedgerEntry[], asOf: string, scannedTo?: bigint, live?: LiveFunding | null): NetworkSnapshot {
  return {
    wallet: l.wallet,
    asOf,
    ...(scannedTo !== undefined ? { scannedTo: scannedTo.toString() } : {}),
    entries,
    ...(live ? { fundings: live.fundings, fundingsFrom: String(live.fromBlock) } : {}),
  };
}

// Funding events recorded by the live Celo scan (for the demand classifier),
// and the first block they cover. A snapshot written before the classifier
// has no fundings: recording starts after its scannedTo.
let celoFundingsFrom: bigint | null = null;
function liveFunding(): LiveFunding | null {
  if (!celoState?.fundings || celoFundingsFrom === null) return null;
  return { fundings: celoState.fundings, fromBlock: Number(celoFundingsFrom), scannedTo: Number(celoState.scannedTo) };
}
function liveFundingFromSnapshot(snap: NetworkSnapshot | null): LiveFunding | null {
  if (!snap?.fundings || !snap.fundingsFrom || !snap.scannedTo) return null;
  return { fundings: snap.fundings, fromBlock: Number(snap.fundingsFrom), scannedTo: Number(snap.scannedTo) };
}

// One fresh Celo read: RPC first, then the explorers. Throws when all fail.
async function readCeloFresh(wallet: Address, opts: LedgerOptions, store: LastGoodStore): Promise<{ ledger: Ledger; entries: LedgerEntry[]; complete: boolean; scannedTo?: bigint }> {
  const errors: string[] = [];
  const reader = opts.celoReader === null ? null : opts.celoReader ?? (celoReader ??= rpcCeloReader());
  if (reader) {
    try {
      if (!celoState || celoState.wallet.toLowerCase() !== wallet.toLowerCase()) {
        const snap = store.get("celo", wallet);
        celoState = snap?.scannedTo
          ? { wallet, scannedTo: BigInt(snap.scannedTo), entries: snap.entries.map((e) => ({ ...e })), fundings: (snap.fundings ?? []).map((f) => ({ ...f })) }
          : { wallet, scannedTo: CELO_LEDGER_FROM_BLOCK - 1n, entries: [], fundings: [] };
        celoFundingsFrom = snap?.scannedTo ? (snap.fundings && snap.fundingsFrom ? BigInt(snap.fundingsFrom) : BigInt(snap.scannedTo) + 1n) : CELO_LEDGER_FROM_BLOCK;
      }
      const work: CeloScanState = { wallet, scannedTo: celoState.scannedTo, entries: [...celoState.entries], fundings: [...(celoState.fundings ?? [])] };
      const { complete } = await scanCelo(reader, work, KNOWN, { funders: ownerAddresses() });
      celoState = work;
      const entries = [...work.entries].sort((a, b) => b.block - a.block);
      return { ledger: summarize(entries, wallet, !complete, reader.source), entries, complete, scannedTo: work.scannedTo };
    } catch (e) {
      errors.push(`rpc: ${(e as Error)?.message ?? e}`);
    }
  }
  const f = opts.fetch ?? fetch;
  try {
    const entries = toEntries(await fetchTransfers(wallet, f, opts.retry), wallet);
    return { ledger: summarize(entries, wallet), entries, complete: true };
  } catch (e) {
    errors.push(`blockscout: ${(e as Error)?.message ?? e}`);
  }
  const key = opts.celoscanKey === undefined ? process.env.CELOSCAN_API_KEY?.trim() : opts.celoscanKey;
  if (key) {
    try {
      const entries = toEntries(await fetchCeloscan(wallet, key, f, opts.retry), wallet);
      return { ledger: summarize(entries, wallet, false, "Celo token transfers via the Celoscan (Etherscan v2) API"), entries, complete: true };
    } catch (e) {
      errors.push(`celoscan: ${(e as Error)?.message ?? e}`);
    }
  }
  throw new Error(errors.join("; ") || "no Celo source");
}

async function readLedger(opts: LedgerOptions = {}): Promise<Ledger | null> {
  const wallet = opts.wallet ?? SELLER_PAY_TO;
  const store = opts.store ?? ledgerStore();
  if (cached && cached.value.wallet.toLowerCase() === wallet.toLowerCase() && Date.now() - cached.at < TTL_MS) return cached.value;
  if (!inflight) {
    inflight = (async () => {
      try {
        const r = await readCeloFresh(wallet, opts, store);
        const prev = store.get("celo", wallet);
        // asOf only moves forward when the read reached the chain head.
        const asOf = r.complete ? new Date().toISOString() : prev?.asOf ?? new Date().toISOString();
        store.put("celo", snapshotFrom(r.ledger, r.entries, asOf, r.scannedTo ?? (prev?.scannedTo ? BigInt(prev.scannedTo) : undefined), r.scannedTo !== undefined ? liveFunding() : liveFundingFromSnapshot(prev)));
        const value: Ledger = r.complete ? r.ledger : { ...r.ledger, asOf, staleNote: label("Celo", asOf, "still catching up with the chain") };
        celoEntriesAll.set(value, r.entries);
        cached = { at: Date.now(), value };
        return value;
      } catch {
        return lastGoodCelo(wallet, store);
      } finally {
        inflight = null;
      }
    })();
  }
  return inflight;
}

function lastGoodCelo(wallet: Address, store: LastGoodStore): Ledger | null {
  const snap = store.get("celo", wallet);
  if (snap) return ledgerFromSnapshot(snap);
  if (cached && cached.value.wallet.toLowerCase() === wallet.toLowerCase()) return { ...cached.value, stale: true };
  return null;
}

// Resolves with p, or with fallback() once budgetMs has passed (p keeps
// running in the background and fills the cache for the next read).
async function within<T>(p: Promise<T>, budgetMs: number, fallback: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((r) => (timer = setTimeout(() => r(fallback()), budgetMs)))]);
  } finally {
    clearTimeout(timer);
  }
}

type BaseRead = Awaited<ReturnType<typeof baseLedgerEntries>>;

export async function getLedger(opts: LedgerOptions = {}): Promise<Ledger | null> {
  const wallet = opts.wallet ?? SELLER_PAY_TO;
  const store = opts.store ?? ledgerStore();
  const budget = opts.budgetMs ?? LEDGER_READ_BUDGET_MS;
  const readBase = opts.base === undefined ? baseLedgerEntries : opts.base;
  const celoP = readLedger(opts).catch(() => lastGoodCelo(wallet, store));
  const baseP: Promise<BaseRead> = readBase ? readBase().catch(() => null) : Promise.resolve(null);
  const [celo, base] = await Promise.all([
    within(celoP, budget, () => lastGoodCelo(wallet, store)),
    within(baseP, budget, () => baseFromStore(store)),
  ]);
  // Nothing at all (no live read, no kept copy): null, as before; /ledger then
  // answers unavailableLedger() with both rows marked unavailable.
  if (!celo && !base) return null;
  return withDeliveries(mergeBase(celo, base));
}

// What /ledger answers when nothing at all could be read: both networks
// present, marked unavailable, from the last good copies when there are any.
export function unavailableLedger(store: LastGoodStore = ledgerStore()): Ledger {
  const celo = lastGoodCelo(SELLER_PAY_TO, store);
  return mergeBase(celo, baseFromStore(store));
}

function baseFromStore(store: LastGoodStore): BaseRead {
  const snap = store.get("base", BASE_PAY_TO);
  return snap ? { entries: snap.entries, stale: true, complete: false, buyer: snap.buyer ? getAddress(snap.buyer) : null, asOf: snap.asOf } : null;
}

const totalsOf = (entries: LedgerEntry[]) => {
  const units = (e: LedgerEntry) => BigInt(Math.round(Number(e.amount) * 1e6));
  const earned = entries.filter((e) => e.kind === "sale").reduce((s, e) => s + units(e), 0n);
  const spent = entries.filter((e) => e.kind === "purchase").reduce((s, e) => s + units(e), 0n);
  return { sales: entries.filter((e) => e.kind === "sale").length, purchases: entries.filter((e) => e.kind === "purchase").length, earned: fmt(earned), spent: fmt(spent), net: fmt(earned - spent) };
};

const ZERO = { sales: 0, purchases: 0, earned: "0.00", spent: "0.00", net: "0.00" };

// Adds Base x402 entries to the Celo ledger: combined totals, per-network
// totals, entries newest first by time. Celo stays the base record; Base
// failing only marks its own row stale. Since v1.4.1 both rows are always
// present: a network that could not be read at all gets available: false and
// zero totals, so a page never shows only one half without saying why.
export function mergeBase(celo: Ledger | null, base: { entries: LedgerEntry[]; stale: boolean; complete: boolean; buyer?: Address | null; asOf?: string } | null, live: LiveFunding | null = liveFunding() ?? liveFundingFromSnapshot(ledgerStore().get("celo"))): Ledger {
  const celoAll = celo ? (celoEntriesAll.get(celo) ?? celo.entries) : [];
  const celoTagged = celoAll.map((e) => ({ ...e, network: e.network ?? ("celo" as const) }));
  // Base purchases from the data seller carry the same label as on Celo.
  const baseEntries = (base?.entries ?? []).map((e) => (!e.label && KNOWN[e.counterparty.toLowerCase()] ? { ...e, label: KNOWN[e.counterparty.toLowerCase()] } : e));
  const merged = [...celoTagged, ...baseEntries].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  // Classify every entry (who paid), then count independent demand apart.
  const { entries: all, summary: demand } = classifyDemand(merged, { live });
  const byNetwork: NonNullable<Ledger["byNetwork"]> = {};
  byNetwork.celo = celo
    ? { ...celo.totals, source: celo.source, stale: celo.stale, available: true, ...(celo.asOf ? { asOf: celo.asOf } : {}), ...(celo.staleNote ? { note: celo.staleNote } : {}) }
    : { ...ZERO, source: "unavailable", stale: true, available: false, note: "Celo could not be read right now and no earlier copy is kept yet." };
  if (base) {
    const baseStale = base.stale || !base.complete;
    byNetwork.base = {
      ...totalsOf(baseEntries),
      source: `Base USDC transfers via eth_getLogs (x402 transferWithAuthorization to ${BASE_PAY_TO}${base.buyer ? `; purchases also from Base buyer ${base.buyer}` : ""})`,
      stale: baseStale,
      available: true,
      ...(base.asOf ? { asOf: base.asOf } : {}),
      ...(baseStale && base.asOf ? { note: label("Base", base.asOf, base.stale ? "live source unavailable" : "still catching up with the chain") } : {}),
    };
  } else {
    byNetwork.base = { ...ZERO, source: "unavailable", stale: true, available: false, note: "Base could not be read right now and no earlier copy is kept yet." };
  }
  // Combined totals: Celo's own totals (which cover its full history, not only
  // the 20 entries kept) plus Base's.
  const c = celo?.totals ?? ZERO;
  const b = totalsOf(baseEntries);
  const add = (x: string, y: string) => fmt(BigInt(Math.round(Number(x) * 1e6)) + BigInt(Math.round(Number(y) * 1e6)));
  const notes = [byNetwork.celo.stale ? byNetwork.celo.note : null, byNetwork.base.stale ? byNetwork.base.note : null].filter(Boolean) as string[];
  const asOfs = [byNetwork.celo.stale ? byNetwork.celo.asOf : null, byNetwork.base.stale ? byNetwork.base.asOf : null].filter(Boolean) as string[];
  return {
    wallet: celo?.wallet ?? BASE_PAY_TO,
    checkedAt: new Date().toISOString(),
    source: [celo?.source, base ? "Base USDC transfers via a public Base RPC" : null].filter(Boolean).join("; "),
    stale: !!(celo?.stale || base?.stale),
    totals: { sales: c.sales + b.sales, purchases: c.purchases + b.purchases, earned: add(c.earned, b.earned), spent: add(c.spent, b.spent), net: add(c.net, b.net) },
    ...(base?.buyer ? { baseBuyer: base.buyer } : {}),
    entries: all.slice(0, 20),
    note: (celo?.note ?? "") + (base ? " Base: x402 settlements in USDC on Base (EIP-3009 transferWithAuthorization)." : " Base could not be read right now."),
    byNetwork,
    ...(asOfs.length ? { asOf: asOfs.sort()[0] } : {}),
    ...(notes.length ? { staleNote: notes.join(" ") } : {}),
    demand,
  };
}

// summarize() keeps only 20 entries; the full Celo list is kept here so a
// merge can interleave Celo and Base entries by time.
const celoEntriesAll = new WeakMap<Ledger, LedgerEntry[]>();

// v1.5.0: keep /ledger current without waiting for a page view. The hosted
// service stays awake (src/keep-warm.ts), so a refresh every few minutes means
// the public ledger shows new sales within minutes, and a reviewer's first
// visit reads a warm cache instead of a long catch-up. Read-only public RPC
// calls; nothing is signed or sent.
//   LEDGER_REFRESH          off | 0 | false disables it (default on)
//   LEDGER_REFRESH_MINUTES  1-60, default 5
export function ledgerRefreshConfig(env: Record<string, string | undefined> = process.env): { intervalMs: number } | undefined {
  const flag = (env.LEDGER_REFRESH ?? "").trim().toLowerCase();
  if (flag === "off" || flag === "0" || flag === "false" || flag === "no") return undefined;
  const n = Number(env.LEDGER_REFRESH_MINUTES ?? 5);
  const m = Number.isFinite(n) ? Math.min(60, Math.max(1, n)) : 5;
  return { intervalMs: Math.round(m * 60_000) };
}

export function startLedgerRefresh(
  config: { intervalMs: number } | undefined = ledgerRefreshConfig(),
  deps: { read?: () => Promise<unknown>; setInterval?: typeof setInterval; clearInterval?: typeof clearInterval } = {},
): { stop(): void } | undefined {
  if (!config) return undefined;
  const read = deps.read ?? (() => getLedger());
  const setI = deps.setInterval ?? setInterval;
  const clearI = deps.clearInterval ?? clearInterval;
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    // A long catch-up may outlive the /ledger page budget; give it room here.
    Promise.resolve()
      .then(() => read())
      .catch(() => {})
      .finally(() => { running = false; });
  };
  const timer: any = setI(tick, config.intervalMs);
  timer?.unref?.();
  return { stop: () => clearI(timer) };
}
