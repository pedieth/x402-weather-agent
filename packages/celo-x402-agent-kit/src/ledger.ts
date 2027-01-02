// On-chain ledger reader: what an agent wallet sold and bought over x402,
// read straight from the chain over JSON-RPC (no explorer, no API key).
//
// Rules:
// - a sale is a stablecoin Transfer into the wallet whose transaction also
//   emitted the token's EIP-3009 AuthorizationUsed by the payer (x402 "exact");
// - a purchase is the same out of the wallet (authorizer = the wallet);
// - optionally, a plain transfer() of exactly `plainTransferPrice` into the
//   wallet counts as a sale (MiniPay cannot sign EIP-3009; see minipay.ts);
// - every other transfer out of the wallet (funding a wallet, moving funds)
//   is not trade. It is kept as a FundingEvent, because a payer the agent
//   funded shortly before is not independent demand (see classify.ts).
//
// Public Celo nodes cap eth_getLogs at about 5,000 blocks, so the scan walks
// forward in windows from where it last stopped, commits windows in order and
// never leaves a gap after a failure.
import { getAddress, formatUnits, toEventSelector, type Address } from "viem";

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const AUTH_USED_TOPIC = toEventSelector("AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const TRANSFER_SELECTOR = "0xa9059cbb";

export interface LedgerToken {
  symbol: string;
  address: Address;
  decimals?: number; // default 6
}

export interface LedgerEntry {
  kind: "sale" | "purchase";
  token: string;
  amount: string; // decimal, 2 dp (USD stablecoins)
  counterparty: Address;
  label?: string;
  via: "x402" | "minipay";
  network?: string;
  tx: string;
  block: number;
  at: string; // ISO timestamp from the block
}

// A transfer out of the agent wallet (or an owner address) that was not an
// x402 purchase: the agent or its owner sent funds to `to`.
export interface FundingEvent {
  from: Address;
  to: Address;
  token: string;
  value: string; // base units
  tx: string;
  block: number;
  network?: string;
}

export interface TransferLog {
  token: Address;
  from: Address;
  to: Address;
  value: bigint;
  tx: string;
  logIndex: number;
  block: bigint;
}

export interface LedgerReader {
  readonly source: string;
  blockNumber(): Promise<bigint>;
  transfers(args: { from?: Address; to?: Address; fromBlock: bigint; toBlock: bigint }): Promise<TransferLog[]>;
  // "x402" when the tx used EIP-3009 by `authorizer`, "minipay" when it was a
  // plain transfer() call on the token, otherwise null.
  classify(tx: string, token: Address, authorizer: Address): Promise<"x402" | "minipay" | null>;
  blockTime(block: bigint): Promise<number>; // unix seconds
}

// A JSON-RPC call. `acceptNull: false` asks the caller to treat a null result
// as an error (some nodes answer null for pruned receipts).
export type RpcCall = <T = any>(method: string, params: unknown[], opts?: { acceptNull?: boolean }) => Promise<T>;

// Minimal failover JSON-RPC client over fetch.
export function jsonRpc(urls: string | string[], opts: { timeoutMs?: number; fetch?: typeof fetch } = {}): RpcCall {
  const list = Array.isArray(urls) ? urls : [urls];
  if (!list.length) throw new Error("jsonRpc needs at least one url");
  let preferred = 0;
  return async (method, params, callOpts = {}) => {
    const f = opts.fetch ?? fetch;
    let last: unknown = new Error("no endpoint answered");
    for (let k = 0; k < list.length; k++) {
      const i = (preferred + k) % list.length;
      try {
        const res = await f(list[i], {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
        });
        if (!res.ok) throw new Error(`${method} answered HTTP ${res.status}`);
        const body: any = await res.json();
        if (body?.error) throw new Error(`${method}: ${String(body.error?.message ?? body.error).slice(0, 120)}`);
        if (body?.result == null && callOpts.acceptNull === false) throw new Error(`${method}: null result`);
        preferred = i;
        return body.result;
      } catch (e) {
        last = e;
      }
    }
    throw last;
  };
}

const topicAddr = (a: string) => "0x" + a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const addrTopic = (t: string) => getAddress("0x" + t.slice(-40));

export function rpcLedgerReader(opts: { call: RpcCall; tokens: LedgerToken[]; source?: string | (() => string) }): LedgerReader {
  const receipts = new Map<string, any>();
  const txs = new Map<string, any>();
  const times = new Map<bigint, number>();
  const { call } = opts;
  const addresses = [...new Set(opts.tokens.map((t) => getAddress(t.address)))];
  return {
    get source() {
      return typeof opts.source === "function" ? opts.source() : opts.source ?? "token transfers via JSON-RPC eth_getLogs";
    },
    async blockNumber() {
      return BigInt(await call<string>("eth_blockNumber", []));
    },
    async transfers({ from, to, fromBlock, toBlock }) {
      const logs: any[] = await call("eth_getLogs", [{
        address: addresses,
        fromBlock: "0x" + fromBlock.toString(16),
        toBlock: "0x" + toBlock.toString(16),
        topics: [TRANSFER_TOPIC, from ? topicAddr(from) : null, to ? topicAddr(to) : null],
      }]);
      return (logs ?? []).filter((l) => l?.topics?.length >= 3).map((l) => ({
        token: getAddress(l.address),
        from: addrTopic(l.topics[1]),
        to: addrTopic(l.topics[2]),
        value: BigInt(l.data && l.data !== "0x" ? l.data : 0),
        tx: String(l.transactionHash),
        logIndex: Number(l.logIndex),
        block: BigInt(l.blockNumber),
      }));
    },
    async classify(tx, token, authorizer) {
      let r = receipts.get(tx);
      if (!r) receipts.set(tx, (r = await call("eth_getTransactionReceipt", [tx], { acceptNull: false })));
      const auth = (r?.logs ?? []).some((l: any) => String(l.address).toLowerCase() === token.toLowerCase() && l.topics?.[0] === AUTH_USED_TOPIC &&
        String(l.topics?.[1] ?? "").toLowerCase() === topicAddr(authorizer));
      if (auth) return "x402";
      let t = txs.get(tx);
      if (!t) txs.set(tx, (t = await call("eth_getTransactionByHash", [tx], { acceptNull: false })));
      if (String(t?.to ?? "").toLowerCase() === token.toLowerCase() && String(t?.input ?? "").toLowerCase().startsWith(TRANSFER_SELECTOR)) return "minipay";
      return null;
    },
    async blockTime(block) {
      const hit = times.get(block);
      if (hit !== undefined) return hit;
      const b: any = await call("eth_getBlockByNumber", ["0x" + block.toString(16), false], { acceptNull: false });
      const t = Number(BigInt(b.timestamp));
      times.set(block, t);
      return t;
    },
  };
}

export interface ScanState<E extends LedgerEntry = LedgerEntry> {
  wallet: string;
  scannedTo: bigint;
  entries: E[];
  // Filled only when the caller passes an array; older states have none.
  fundings?: FundingEvent[];
}

export interface ScanOptions {
  tokens: LedgerToken[];
  // Incoming plain transfer() of exactly this many base units counts as a
  // MiniPay sale. Omit to count x402 only.
  plainTransferPrice?: string;
  labels?: Record<string, string>;
  plainTransferLabel?: string;
  // Extra addresses (the owner's EOAs) whose outgoing transfers are kept as
  // funding events. Each costs one eth_getLogs per window.
  funders?: Address[];
  maxWindows?: number;
  window?: bigint;
  concurrency?: number;
}

const entryKey = (e: LedgerEntry) => `${e.tx}:${e.kind}:${e.counterparty.toLowerCase()}:${e.token}`;
const fundingKey = (f: FundingEvent) => `${f.tx}:${f.from.toLowerCase()}:${f.to.toLowerCase()}:${f.token}`;

// Reads new windows into `state` (mutated per window, in order). Returns
// whether it reached the chain head.
export async function scanLedger<E extends LedgerEntry = LedgerEntry>(
  reader: LedgerReader,
  state: ScanState<E>,
  opts: ScanOptions,
): Promise<{ complete: boolean; head: bigint; windows: number }> {
  const wallet = getAddress(state.wallet);
  const me = wallet.toLowerCase();
  const window = opts.window ?? 5000n;
  const maxWindows = opts.maxWindows ?? 60;
  const conc = opts.concurrency ?? 4;
  const labels = opts.labels ?? {};
  const funders = (opts.funders ?? []).map((a) => getAddress(a)).filter((a) => a.toLowerCase() !== me);
  const tokenOf = (addr: string) => opts.tokens.find((t) => t.address.toLowerCase() === addr.toLowerCase());
  const head = await reader.blockNumber();
  const ranges: [bigint, bigint][] = [];
  for (let from = state.scannedTo + 1n; from <= head && ranges.length < maxWindows; from += window) {
    ranges.push([from, from + window - 1n > head ? head : from + window - 1n]);
  }
  const seen = new Set(state.entries.map(entryKey));
  const seenFunding = new Set((state.fundings ?? []).map(fundingKey));
  let done = 0;
  for (let i = 0; i < ranges.length; i += conc) {
    const batch = ranges.slice(i, i + conc);
    const results = await Promise.allSettled(batch.map(async ([a, b]) => {
      const [ins, outs, ...funderOuts] = await Promise.all([
        reader.transfers({ to: wallet, fromBlock: a, toBlock: b }),
        reader.transfers({ from: wallet, fromBlock: a, toBlock: b }),
        ...(state.fundings ? funders.map((f) => reader.transfers({ from: f, fromBlock: a, toBlock: b })) : []),
      ]);
      const found: LedgerEntry[] = [];
      const fundings: FundingEvent[] = [];
      for (const t of [...ins, ...outs]) {
        const from = t.from.toLowerCase();
        const to = t.to.toLowerCase();
        if (from === to) continue;
        const kind = to === me ? "sale" : from === me ? "purchase" : null;
        if (!kind) continue;
        const token = tokenOf(t.token);
        if (!token) continue;
        const how = await reader.classify(t.tx, t.token, t.from);
        const isX402 = how === "x402";
        const isPlain = how === "minipay" && kind === "sale" && opts.plainTransferPrice !== undefined && t.value.toString() === opts.plainTransferPrice;
        if (!isX402 && !isPlain) {
          if (kind === "purchase" && state.fundings) fundings.push({ from: getAddress(t.from), to: getAddress(t.to), token: token.symbol, value: t.value.toString(), tx: t.tx, block: Number(t.block) });
          continue;
        }
        const counterparty = getAddress(kind === "sale" ? t.from : t.to);
        const label = labels[counterparty.toLowerCase()];
        found.push({
          kind,
          token: token.symbol,
          amount: Number(formatUnits(t.value, token.decimals ?? 6)).toFixed(2),
          counterparty,
          ...(label ? { label } : isPlain ? { label: opts.plainTransferLabel ?? "MiniPay transfer" } : {}),
          via: isPlain ? "minipay" : "x402",
          tx: t.tx,
          block: Number(t.block),
          at: new Date((await reader.blockTime(t.block)) * 1000).toISOString(),
        });
      }
      for (const list of funderOuts) {
        for (const t of list) {
          if (t.to.toLowerCase() === me || t.from.toLowerCase() === t.to.toLowerCase()) continue;
          const token = tokenOf(t.token);
          fundings.push({ from: getAddress(t.from), to: getAddress(t.to), token: token?.symbol ?? t.token, value: t.value.toString(), tx: t.tx, block: Number(t.block) });
        }
      }
      return { found, fundings };
    }));
    let failure: unknown = null;
    for (let k = 0; k < results.length; k++) {
      const r = results[k];
      if (r.status === "rejected") {
        failure = r.reason;
        break;
      }
      for (const e of r.value.found) if (!seen.has(entryKey(e))) (seen.add(entryKey(e)), state.entries.push(e as E));
      if (state.fundings) for (const f of r.value.fundings) if (!seenFunding.has(fundingKey(f))) (seenFunding.add(fundingKey(f)), state.fundings.push(f));
      state.scannedTo = batch[k][1];
      done++;
    }
    if (failure) {
      if (done === 0) throw failure instanceof Error ? failure : new Error(String(failure));
      break;
    }
  }
  state.entries.sort((a, b) => b.block - a.block);
  return { complete: state.scannedTo >= head, head, windows: done };
}

const units = (e: LedgerEntry) => BigInt(Math.round(Number(e.amount) * 1e6));
const fmt = (u: bigint) => {
  const neg = u < 0n;
  const s = Number(formatUnits(neg ? -u : u, 6)).toFixed(2);
  return neg ? `-${s}` : s;
};

export function ledgerTotals(entries: LedgerEntry[]) {
  const earned = entries.filter((e) => e.kind === "sale").reduce((s, e) => s + units(e), 0n);
  const spent = entries.filter((e) => e.kind === "purchase").reduce((s, e) => s + units(e), 0n);
  return {
    sales: entries.filter((e) => e.kind === "sale").length,
    purchases: entries.filter((e) => e.kind === "purchase").length,
    earned: fmt(earned),
    spent: fmt(spent),
    net: fmt(earned - spent),
  };
}
