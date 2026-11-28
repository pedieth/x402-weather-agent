// Buyer: the agent side that pays for an x402 endpoint automatically.
// The agent buys its data inputs per request from third-party x402 sellers;
// this client is the reusable payer (spend controls cap each payment).
// Demo use: point SELLER_URL at a running seller (e.g. our own, for testing only —
// in the real submission the agent buys from third-party sellers, never itself).
// Run: npx tsx src/buyer.ts   (needs BUYER_PRIVATE_KEY in .env)
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { NETWORK, USDC, USDT, RPC_URL } from "./config.js";

const account = privateKeyToAccount(process.env.BUYER_PRIVATE_KEY as `0x${string}`);

const client = new x402Client((_v: number, accepts: any[]) =>
  accepts.find((a) => a.asset?.toLowerCase() === USDT.toLowerCase()) ?? accepts[0],
);
client.setSpendControls({
  // USDT only for this demo: the throwaway buyer holds USDT, and the client's
  // default selector takes accepts[0] with no balance check — allowing USDC
  // too would make it pick USDC first and fail verify with insufficient_funds.
  allowedAssets: [{ network: NETWORK, asset: USDT, maxAmountPerPayment: "10000" }],
  maxAmountPerPayment: "$0.05",
});
client.register(
  "eip155:*",
  new ExactEvmScheme(account, { rpcUrl: RPC_URL }),
);

const payFetch = wrapFetchWithPayment(fetch, client);

const url = process.argv[2] ?? "http://localhost:3000/briefing?city=NYC";
const res = await payFetch(url);
console.log("status:", res.status);
console.log("payment-response:", res.headers.get("payment-response"));
console.log(await res.text());
