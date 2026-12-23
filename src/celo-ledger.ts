// Celo side of /ledger read straight from the chain over JSON-RPC, so it no
// longer depends on a block explorer (celo.blockscout.com now answers 403 /
// a bot challenge to server requests).
//
// Same rules as the explorer path in src/ledger.ts:
// - a sale is a USDC or USDT Transfer into the agent wallet whose transaction
//   also emitted the token's EIP-3009 AuthorizationUsed by the payer (x402);
// - a purchase is the same out of the agent wallet (authorizer = the wallet);
// - a MiniPay sale is a plain transfer() of exactly the briefing price into
//   the wallet (MiniPay cannot sign EIP-3009, see src/minipay.ts);
// - anything else (relay fees, funding, moving funds to itself) is left out.
//
// Public Celo nodes cap eth_getLogs at about 5,000 blocks, and Celo makes a
// block a second, so the scan walks forward in windows from where it last
// stopped. It starts from the committed seed (data/ledger-seed.json) or the
// on-disk cache, so after a restart it only reads the blocks since then. One
// read scans at most CELO_LEDGER_MAX_WINDOWS_PER_READ windows; the rest waits
// for the next read and the result is marked incomplete meanwhile.
import { getAddress, formatUnits, toEventSelector, type Address } from "viem";
import { USDC, USDT, BRIEFING_PRICE, IS_MAINNET } from "./config.js";
import { RpcPool, envList, envInt } from "./ledger-resilience.js";
import type { LedgerEntry } from "./ledger.js";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
// EIP-3009 AuthorizationUsed, emitted on every transferWithAuthorization (same as src/base-ledger.ts).
export const AUTH_USED_TOPIC = toEventSelector("AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const TRANSFER_SELECTOR = "0xa9059cbb";

// publicnode first (answers receipts forno has pruned), then forno, then Ankr
// (no wide getLogs, but fine for receipts and blocks).
export const CELO_LEDGER_RPC_URLS = envList(
  process.env.CELO_LEDGER_RPC_URLS,
  IS_MAINNET
    ? ["https://celo-rpc.publicnode.com", "https://forno.celo.org", "https://rpc.ankr.com/celo"]
    : ["https://forno.celo-sepolia.celo-testnet.org"],
);
// Block 83,960,000 is on 2026-11-28, just before the first mainnet payment (block 83,971,791).
export const CELO_LEDGER_FROM_BLOCK = BigInt(process.env.CELO_LEDGER_FROM_BLOCK ?? (IS_MAINNET ? "83960000" : "0"));
export const CELO_LOG_WINDOW = BigInt(envInt(process.env.CELO_LEDGER_LOG_WINDOW, 5000, 1));
export const CELO_MAX_WINDOWS_PER_READ = envInt(process.env.CELO_LEDGER_MAX_WINDOWS_PER_READ, 60, 1);
export const CELO_SCAN_CONCURRENCY = envInt(process.env.CELO_LEDGER_SCAN_CONCURRENCY, 4, 1);

export interface CeloTransferLog {
  token: Address;
  from: Address;
  to: Address;
  value: bigint;
  tx: string;
  logIndex: number;
  block: bigint;
}

export interface CeloReader {
  source: string;
  blockNumber(): Promise<bigint>;
  transfers(args: { from?: Address; to?: Address; fromBlock: bigint; toBlock: bigint }): Promise<CeloTransferLog[]>;
  // "x402" when the tx used EIP-3009 by `authorizer`, "minipay" when it was a
  // plain transfer() call on the token, otherwise null.
  classify(tx: string, token: Address, authorizer: Address): Promise<"x402" | "minipay" | null>;
  blockTime(block: bigint): Promise<number>; // unix seconds
}

const topicAddr = (a: string) => "0x" + a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const addrTopic = (t: string) => getAddress("0x" + t.slice(-40));

export function rpcCeloReader(pool = new RpcPool(CELO_LEDGER_RPC_URLS, { timeoutMs: 8000, retry: { retries: 2, baseMs: 250 } })): CeloReader {
  const receipts = new Map<string, any>();
  const txs = new Map<string, any>();
  const times = new Map<bigint, number>();
  return {
    get source() {
      return `Celo token transfers via JSON-RPC eth_getLogs (${pool.lastHost})`;
    },
    async blockNumber() {
      return BigInt(await pool.call<string>("eth_blockNumber", []));
    },
    async transfers({ from, to, fromBlock, toBlock }) {
      const logs: any[] = await pool.call("eth_getLogs", [{
        address: [USDC, USDT],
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
      if (!r) receipts.set(tx, (r = await pool.call("eth_getTransactionReceipt", [tx], { acceptNull: false })));
      const auth = (r?.logs ?? []).some((l: any) => String(l.address).toLowerCase() === token.toLowerCase() && l.topics?.[0] === AUTH_USED_TOPIC &&
        String(l.topics?.[1] ?? "").toLowerCase() === topicAddr(authorizer));
      if (auth) return "x402";
      let t = txs.get(tx);
      if (!t) txs.set(tx, (t = await pool.call("eth_getTransactionByHash", [tx], { acceptNull: false })));
      if (String(t?.to ?? "").toLowerCase() === token.toLowerCase() && String(t?.input ?? "").toLowerCase().startsWith(TRANSFER_SELECTOR)) return "minipay";
      return null;
    },
    async blockTime(block) {
      const hit = times.get(block);
      if (hit !== undefined) return hit;
      const b: any = await pool.call("eth_getBlockByNumber", ["0x" + block.toString(16), false], { acceptNull: false });
      const t = Number(BigInt(b.timestamp));
      times.set(block, t);
      return t;
    },
  };
}

export interface CeloScanState {
  wallet: string;
  scannedTo: bigint;
  entries: LedgerEntry[];
}

const KEY = (e: LedgerEntry) => `${e.tx}:${e.kind}:${e.counterparty.toLowerCase()}:${e.token}`;

// Reads new windows into `state` (mutated only on success of each window, in
// order, so a failure never leaves a gap). Returns whether it reached the head.
export async function scanCelo(reader: CeloReader, state: CeloScanState, labels: Record<string, string> = {}, opts: { maxWindows?: number; window?: bigint; concurrency?: number } = {}): Promise<{ complete: boolean; head: bigint; windows: number }> {
  const wallet = getAddress(state.wallet);
  const me = wallet.toLowerCase();
  const window = opts.window ?? CELO_LOG_WINDOW;
  const maxWindows = opts.maxWindows ?? CELO_MAX_WINDOWS_PER_READ;
  const conc = opts.concurrency ?? CELO_SCAN_CONCURRENCY;
  const head = await reader.blockNumber();
  const ranges: [bigint, bigint][] = [];
  for (let from = state.scannedTo + 1n; from <= head && ranges.length < maxWindows; from += window) {
    ranges.push([from, from + window - 1n > head ? head : from + window - 1n]);
  }
  const seen = new Set(state.entries.map(KEY));
  let done = 0;
  for (let i = 0; i < ranges.length; i += conc) {
    const batch = ranges.slice(i, i + conc);
    const results = await Promise.allSettled(batch.map(async ([a, b]) => {
      const [ins, outs] = await Promise.all([reader.transfers({ to: wallet, fromBlock: a, toBlock: b }), reader.transfers({ from: wallet, fromBlock: a, toBlock: b })]);
      const found: LedgerEntry[] = [];
      for (const t of [...ins, ...outs]) {
        const from = t.from.toLowerCase();
        const to = t.to.toLowerCase();
        if (from === to) continue;
        const kind = to === me ? "sale" : from === me ? "purchase" : null;
        if (!kind) continue;
        const token = t.token.toLowerCase() === USDC.toLowerCase() ? "USDC" : t.token.toLowerCase() === USDT.toLowerCase() ? "USDT" : null;
        if (!token) continue;
        // MiniPay only for incoming transfers of exactly the briefing price.
        const how = await reader.classify(t.tx, t.token, t.from);
        const isX402 = how === "x402";
        const isMiniPay = how === "minipay" && kind === "sale" && t.value.toString() === BRIEFING_PRICE;
        if (!isX402 && !isMiniPay) continue;
        const counterparty = getAddress(kind === "sale" ? t.from : t.to);
        const label = labels[counterparty.toLowerCase()];
        found.push({
          kind,
          token,
          amount: Number(formatUnits(t.value, 6)).toFixed(2),
          counterparty,
          ...(label ? { label } : isMiniPay ? { label: "MiniPay transfer" } : {}),
          via: isMiniPay ? "minipay" : "x402",
          tx: t.tx,
          block: Number(t.block),
          at: new Date((await reader.blockTime(t.block)) * 1000).toISOString(),
        });
      }
      return found;
    }));
    // Commit windows in order up to the first failure.
    let failed: unknown = null;
    for (let k = 0; k < results.length; k++) {
      const r = results[k];
      if (r.status === "rejected") {
        failed = r.reason;
        break;
      }
      for (const e of r.value) if (!seen.has(KEY(e))) (seen.add(KEY(e)), state.entries.push(e));
      state.scannedTo = batch[k][1];
      done++;
    }
    if (failed) {
      if (done === 0) throw failed instanceof Error ? failed : new Error(String(failed));
      break;
    }
  }
  state.entries.sort((a, b) => b.block - a.block);
  return { complete: state.scannedTo >= head, head, windows: done };
}
