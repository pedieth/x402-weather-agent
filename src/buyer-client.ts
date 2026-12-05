// Reusable x402 payer used by src/buyer.ts (and the tests): pays x402 challenges
// with a plain EOA, prefers USDT, and enforces spend controls before signing.
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import type { LocalAccount } from "viem";
import { NETWORK, USDT, RPC_URL } from "./config.js";

export function createBuyerFetch(
  account: LocalAccount,
  opts: { fetch?: typeof fetch; maxAmountPerPayment?: string; maxUsdPerPayment?: string; rpcUrl?: string } = {},
) {
  const client = new x402Client((_v: number, accepts: any[]) =>
    accepts.find((a) => a.asset?.toLowerCase() === USDT.toLowerCase()) ?? accepts[0],
  );
  client.setSpendControls({
    // USDT only for this demo: the throwaway buyer holds USDT, and the client's
    // default selector takes accepts[0] with no balance check - allowing USDC
    // too would make it pick USDC first and fail verify with insufficient_funds.
    allowedAssets: [{ network: NETWORK, asset: USDT, maxAmountPerPayment: opts.maxAmountPerPayment ?? "10000" }],
    maxAmountPerPayment: (opts.maxUsdPerPayment ?? "$0.05") as `$${string}`,
  });
  client.register("eip155:*", new ExactEvmScheme(account as any, { rpcUrl: opts.rpcUrl ?? RPC_URL }));
  return wrapFetchWithPayment(opts.fetch ?? fetch, client);
}
