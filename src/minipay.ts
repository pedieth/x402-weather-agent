// MiniPay payments: a plain ERC-20 transfer instead of x402.
//
// MiniPay (Opera's stablecoin wallet on Celo) cannot sign typed data, so it
// cannot produce the EIP-3009 authorization x402 "exact" needs. The /minipay
// page instead sends $0.01 USDT or USDC to the agent wallet with a normal
// `transfer` call, then posts the transaction hash here. This module checks the
// transaction on Celo and allows one briefing per transaction.
//
// What a transaction must be to unlock a briefing:
//   - mined and successful
//   - a direct call to the USDC or USDT contract's transfer(to, amount)
//     (x402 settlements use transferWithAuthorization and are rejected, so a
//     paid x402 call cannot be replayed here for a second briefing)
//   - to = the agent wallet, amount >= $0.01, matched by a Transfer log
//   - mined within the last REDEEM_WINDOW_MS (30 minutes)
//   - not redeemed before
//
// Replay protection and its tradeoff: redeemed hashes live in a bounded
// in-memory map, because the Render free tier has no persistent disk. The age
// window is what makes that safe enough: a hash older than 30 minutes is
// refused no matter what, so the map only ever has to remember the last 30
// minutes. The one gap is a restart inside that window, after which a hash
// redeemed in the previous process could be redeemed once more. At $0.01 per
// briefing that is an accepted risk; a database would close it.
import { type Address } from "viem";
import { RPC_URL, USDC, USDT, BRIEFING_PRICE, IS_MAINNET } from "./config.js";
import {
  rpcChainReader as kitRpcChainReader,
  blockscoutChainReader as kitBlockscoutChainReader,
  withFallback,
  verifyPlainTransfer,
  RedeemedStore as KitRedeemedStore,
  type ChainReader,
  type PlainTransferResult,
} from "./kit.js";

// The checks, the chain readers and the redeemed-hash store are generic and
// live in the agent kit (packages/celo-x402-agent-kit, minipay.ts); this file
// pins them to the agent's wallet, tokens and $0.01 price.
export { withFallback, type ChainReader };

export const REDEEM_WINDOW_MS = 30 * 60_000;
export const MAX_REDEEMED = 5000;

export function rpcChainReader(rpcUrl = RPC_URL): ChainReader {
  return kitRpcChainReader(rpcUrl);
}

export const BLOCKSCOUT_API_URL = IS_MAINNET ? "https://celo.blockscout.com/api/v2" : "https://celo-sepolia.blockscout.com/api/v2";

// Second source for the same reads. Forno has been seen answering "receipt not
// found" for a transaction it still returns, so a null or an error from Forno
// is checked again against the Blockscout explorer API.
export function blockscoutChainReader(base = BLOCKSCOUT_API_URL, fetchImpl: typeof fetch = fetch): ChainReader {
  return kitBlockscoutChainReader(base, fetchImpl);
}

// What the app uses: Forno, then Blockscout.
export function viemChainReader(): ChainReader {
  return withFallback(rpcChainReader(), blockscoutChainReader());
}

export type RedeemResult = PlainTransferResult<"USDC" | "USDT">;

// One briefing per transaction (see the kit's RedeemedStore). Same defaults
// as before: a 30-minute window and at most 5,000 remembered hashes.
export class RedeemedStore extends KitRedeemedStore {
  constructor(windowMs = REDEEM_WINDOW_MS, max = MAX_REDEEMED, now = () => Date.now(), file?: string) {
    super(windowMs, max, now, file);
  }
}

// Check a transaction hash. Does not claim it; the caller claims first and
// releases on failure, so a rejected or failed attempt can be retried.
export async function verifyMiniPayPayment(
  hash: string,
  opts: { payTo: Address; chain: ChainReader; now?: () => number; windowMs?: number },
): Promise<RedeemResult> {
  // Same map as before: on Sepolia (USDT = USDC) the later key wins.
  const tokens: Record<string, "USDC" | "USDT"> = { [USDC.toLowerCase()]: "USDC", [USDT.toLowerCase()]: "USDT" };
  return verifyPlainTransfer(hash, {
    ...opts,
    tokens,
    price: BigInt(BRIEFING_PRICE),
    chainName: "Celo",
    priceLabel: "$0.01",
    tokensLabel: "USDC or USDT",
    redeemHint: "x402 payments are redeemed at /briefing",
  });
}
