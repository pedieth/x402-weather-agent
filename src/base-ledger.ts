// Base side of /ledger and /status: x402 sales and purchases in Base USDC,
// and the Base wallet's balances.
//
// Base payments settle as EIP-3009 transferWithAuthorization on Base USDC, so
// a sale is a USDC Transfer into BASE_PAY_TO whose transaction also emitted
// USDC's AuthorizationUsed event; a purchase is the same out of it. Other
// transfers (funding, moving funds) are left out, as on Celo.
//
// Source: eth_getLogs on a public Base RPC (base.blockscout.com sits behind a
// bot challenge). The public node allows 50,000 blocks per getLogs call, so
// the scan starts at BASE_LEDGER_FROM_BLOCK (just before Base payments went
// live on 2026-12-14) and moves forward in 50,000-block windows; what was
// scanned is kept in memory, so after the first read only new blocks are
// fetched. Cached for five minutes; a failed read keeps the last copy.
import { createPublicClient, http, parseAbiItem, erc20Abi, formatUnits, formatEther, getAddress, toEventSelector, type Address, type Hex } from "viem";
import { BASE_USDC, BASE_PAY_TO } from "./config.js";
import type { LedgerEntry } from "./ledger.js";

export const BASE_LEDGER_RPC_URL = process.env.BASE_LEDGER_RPC_URL ?? "https://base-rpc.publicnode.com";
// Base block 70,650,000 is on 2026-12-14, before the first Base payment route
// was enabled (PR #30/#35, 2026-12-14 evening Tehran time).
export const BASE_LEDGER_FROM_BLOCK = BigInt(process.env.BASE_LEDGER_FROM_BLOCK ?? "70650000");
export const LOG_WINDOW = 50_000n;
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
// EIP-3009 AuthorizationUsed, emitted by USDC on every transferWithAuthorization.
const AUTH_USED_TOPIC = toEventSelector("AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");

export interface BaseReader {
  blockNumber(): Promise<bigint>;
  transfers(args: { from?: Address; to?: Address; fromBlock: bigint; toBlock: bigint }): Promise<{ from: Address; to: Address; value: bigint; tx: Hex; logIndex: number; block: bigint }[]>;
  isAuthorizationTransfer(tx: Hex): Promise<boolean>;
  blockTime(block: bigint): Promise<number>; // unix seconds
  balances(wallet: Address): Promise<{ ETH: string; USDC: string }>;
}

export function rpcBaseReader(url = BASE_LEDGER_RPC_URL): BaseReader {
  const client = createPublicClient({ transport: http(url, { timeout: 8000, retryCount: 1 }) });
  return {
    blockNumber: () => client.getBlockNumber(),
    async transfers({ from, to, fromBlock, toBlock }) {
      const logs = await client.getLogs({ address: BASE_USDC, event: TRANSFER, args: { ...(from ? { from } : {}), ...(to ? { to } : {}) }, fromBlock, toBlock });
      return logs.map((l) => ({ from: l.args.from!, to: l.args.to!, value: l.args.value!, tx: l.transactionHash!, logIndex: l.logIndex!, block: l.blockNumber! }));
    },
    async isAuthorizationTransfer(tx) {
      const r = await client.getTransactionReceipt({ hash: tx });
      return r.logs.some((l) => l.address.toLowerCase() === BASE_USDC.toLowerCase() && l.topics[0] === AUTH_USED_TOPIC);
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
}
let state: ScanState | null = null;
let cached: { at: number; value: LedgerEntry[] } | null = null;
let inflight: Promise<LedgerEntry[]> | null = null;
export function resetBaseLedger() {
  state = null;
  cached = null;
  inflight = null;
}

const TTL_MS = 5 * 60_000;
// One read never scans more than this many windows (the rest waits for the
// next read), so a page view stays bounded even after a long restart gap.
export const MAX_WINDOWS_PER_READ = 12;

async function scan(reader: BaseReader, wallet: Address): Promise<LedgerEntry[]> {
  const head = await reader.blockNumber();
  const s: ScanState = state ?? { scannedTo: BASE_LEDGER_FROM_BLOCK - 1n, entries: [] };
  let windows = 0;
  let from = s.scannedTo + 1n;
  const found: LedgerEntry[] = [];
  while (from <= head && windows < MAX_WINDOWS_PER_READ) {
    const to = from + LOG_WINDOW - 1n > head ? head : from + LOG_WINDOW - 1n;
    const [ins, outs] = await Promise.all([reader.transfers({ to: wallet, fromBlock: from, toBlock: to }), reader.transfers({ from: wallet, fromBlock: from, toBlock: to })]);
    for (const [kind, list] of [["sale", ins], ["purchase", outs]] as const) {
      for (const t of list) {
        if (t.from.toLowerCase() === t.to.toLowerCase()) continue;
        if (!(await reader.isAuthorizationTransfer(t.tx))) continue;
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
    s.scannedTo = to;
    from = to + 1n;
    windows++;
  }
  const seen = new Set(s.entries.map((e) => `${e.tx}:${e.kind}`));
  for (const e of found) if (!seen.has(`${e.tx}:${e.kind}`)) s.entries.push(e);
  state = s;
  return [...s.entries].sort((a, b) => b.block - a.block);
}

// Base x402 entries for the wallet; null when the chain cannot be read and
// nothing was read before.
export async function baseLedgerEntries(opts: { reader?: BaseReader; wallet?: Address; now?: number } = {}): Promise<{ entries: LedgerEntry[]; stale: boolean; complete: boolean } | null> {
  const now = opts.now ?? Date.now();
  if (cached && now - cached.at < TTL_MS) return { entries: cached.value, stale: false, complete: true };
  if (!inflight) {
    const reader = opts.reader ?? rpcBaseReader();
    inflight = scan(reader, opts.wallet ?? BASE_PAY_TO)
      .then((value) => {
        cached = { at: now, value };
        return value;
      })
      .finally(() => (inflight = null));
  }
  try {
    return { entries: await inflight, stale: false, complete: true };
  } catch {
    return state ? { entries: [...state.entries].sort((a, b) => b.block - a.block), stale: true, complete: false } : null;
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
