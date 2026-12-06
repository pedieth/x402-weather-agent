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
// Source: the Celo Blockscout API, which indexes the chain's token transfers and
// answers the wallet's whole history in one request. A full RPC log scan would
// need hundreds of getLogs calls on the public node (5,000-block limit), which
// is too slow for a page view. Results are cached for five minutes, a failed
// read keeps serving the last good copy, and callers race it against a timeout,
// so the landing page never waits on it.
import { getAddress, formatUnits, type Address } from "viem";
import { USDC, USDT, SELLER_PAY_TO, BRIEFING_PRICE } from "./config.js";
import { DATA_SELLER_PAY_TO } from "./agent-job.js";
import { deliveryFor, type DeliveryCheck } from "./delivery.js";

export const BLOCKSCOUT_API = "https://celo.blockscout.com/api/v2";

export interface LedgerEntry {
  kind: "sale" | "purchase";
  token: "USDC" | "USDT";
  amount: string; // decimal, 6 dp
  counterparty: Address;
  label?: string;
  via: "x402" | "minipay";
  tx: string;
  block: number;
  at: string; // ISO timestamp from the block
  // Purchases only: whether the seller delivered what was paid for, from the
  // buyer-side check in src/delivery.ts. "unchecked" when this process has no
  // record of it (bought before a restart, or before the check existed).
  delivery?: Pick<DeliveryCheck, "status" | "reason">;
}

export interface Ledger {
  wallet: Address;
  checkedAt: string;
  source: string;
  stale: boolean;
  totals: { sales: number; purchases: number; earned: string; spent: string; net: string };
  entries: LedgerEntry[]; // newest first, at most 20
  note: string;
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

export function summarize(entries: LedgerEntry[], wallet: Address, stale = false): Ledger {
  const units = (e: LedgerEntry) => BigInt(Math.round(Number(e.amount) * 1e6));
  const earned = entries.filter((e) => e.kind === "sale").reduce((s, e) => s + units(e), 0n);
  const spent = entries.filter((e) => e.kind === "purchase").reduce((s, e) => s + units(e), 0n);
  return {
    wallet,
    checkedAt: new Date().toISOString(),
    source: "Celo token transfers via celo.blockscout.com",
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

async function fetchTransfers(wallet: Address, fetchImpl: typeof fetch): Promise<any[]> {
  const items: any[] = [];
  let params: Record<string, string> | null = { type: "ERC-20" };
  for (let page = 0; params && page < 5; page++) {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    const res = await fetchImpl(`${BLOCKSCOUT_API}/addresses/${wallet}/token-transfers?${qs}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`blockscout answered ${res.status}`);
    const body: any = await res.json();
    items.push(...(body?.items ?? []));
    params = body?.next_page_params ? { type: "ERC-20", ...body.next_page_params } : null;
  }
  return items;
}

const TTL_MS = 5 * 60_000;
let cached: { at: number; value: Ledger } | null = null;
let inflight: Promise<Ledger | null> | null = null;

export function resetLedgerCache() {
  cached = null;
  inflight = null;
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

export async function getLedger(opts: { wallet?: Address; fetch?: typeof fetch } = {}): Promise<Ledger | null> {
  return withDeliveries(await readLedger(opts));
}

async function readLedger(opts: { wallet?: Address; fetch?: typeof fetch } = {}): Promise<Ledger | null> {
  const wallet = opts.wallet ?? SELLER_PAY_TO;
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const value = summarize(toEntries(await fetchTransfers(wallet, opts.fetch ?? fetch), wallet), wallet);
      cached = { at: Date.now(), value };
      return value;
    } catch {
      return cached ? { ...cached.value, stale: true } : null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}
