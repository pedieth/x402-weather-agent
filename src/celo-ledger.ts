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
import { type Address } from "viem";
import { USDC, USDT, BRIEFING_PRICE, IS_MAINNET } from "./config.js";
import { RpcPool, envList, envInt } from "./ledger-resilience.js";
import type { LedgerEntry } from "./ledger.js";
import { rpcLedgerReader, scanLedger, AUTH_USED_TOPIC, type LedgerReader, type TransferLog, type FundingEvent } from "./kit.js";

// The reader and the window scan are generic and live in the agent kit
// (packages/celo-x402-agent-kit, ledger.ts); this file pins them to the
// agent's tokens, RPCs and MiniPay price.
export { AUTH_USED_TOPIC };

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

export type CeloTransferLog = TransferLog;
export type CeloReader = LedgerReader;

// USDC first: on Sepolia USDT is the same contract and counts as USDC.
export const LEDGER_TOKENS = [
  { symbol: "USDC", address: USDC },
  { symbol: "USDT", address: USDT },
];

export function rpcCeloReader(pool = new RpcPool(CELO_LEDGER_RPC_URLS, { timeoutMs: 8000, retry: { retries: 2, baseMs: 250 } })): CeloReader {
  return rpcLedgerReader({
    call: (method, params, opts) => pool.call(method, params, opts),
    tokens: LEDGER_TOKENS,
    source: () => `Celo token transfers via JSON-RPC eth_getLogs (${pool.lastHost})`,
  });
}

export interface CeloScanState {
  wallet: string;
  scannedTo: bigint;
  entries: LedgerEntry[];
  // Transfers out of the agent wallet (and owner addresses) that were not
  // x402 purchases, for the demand classifier. Present once tracked.
  fundings?: FundingEvent[];
}

// Reads new windows into `state` (mutated only on success of each window, in
// order, so a failure never leaves a gap). Returns whether it reached the head.
export async function scanCelo(reader: CeloReader, state: CeloScanState, labels: Record<string, string> = {}, opts: { maxWindows?: number; window?: bigint; concurrency?: number; funders?: Address[] } = {}): Promise<{ complete: boolean; head: bigint; windows: number }> {
  return scanLedger(reader, state as any, {
    tokens: LEDGER_TOKENS,
    plainTransferPrice: BRIEFING_PRICE,
    labels,
    maxWindows: opts.maxWindows ?? CELO_MAX_WINDOWS_PER_READ,
    window: opts.window ?? CELO_LOG_WINDOW,
    concurrency: opts.concurrency ?? CELO_SCAN_CONCURRENCY,
    funders: opts.funders,
  });
}
