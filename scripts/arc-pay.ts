// Pay one x402 route with USDC on Arc through the official x402 client, and
// print the facilitator's settlement answer plus the buyer/payTo balances.
//
//   BUYER_PRIVATE_KEY=0x... npx tsx scripts/arc-pay.ts <url> [testnet|mainnet]
//
// The buyer must hold Arc USDC (testnet: https://faucet.circle.com). The server
// at <url> must list the Arc option (ARC_PAYMENTS set, see docs/ARC.md).
// The key is read from the environment only and is never printed.
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";
import { createPublicClient, erc20Abi, getAddress, http, type Hex } from "viem";
import { ARC_CHAINS, ARC_USDC } from "../src/arc.js";

const url = process.argv[2];
const mode = (process.argv[3] ?? "testnet") as keyof typeof ARC_CHAINS;
const key = process.env.BUYER_PRIVATE_KEY as Hex | undefined;
if (!url || !key || !(mode in ARC_CHAINS)) {
  console.error("usage: BUYER_PRIVATE_KEY=0x... npx tsx scripts/arc-pay.ts <url> [testnet|mainnet]");
  process.exit(2);
}
const chain = ARC_CHAINS[mode];
const buyer = privateKeyToAccount(key);
const rpc = createPublicClient({ transport: http(chain.rpcUrl) });
const balance = (a: `0x${string}`) =>
  rpc.readContract({ address: ARC_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });

const client = new x402Client((_v, accepts) => {
  const arc = accepts.find((a) => a.network === chain.network);
  if (!arc) throw new Error(`the 402 lists no ${chain.network} option`);
  return arc;
});
client.register("eip155:*", new ExactEvmScheme(buyer));
const pay = wrapFetchWithPayment(fetch, client);

console.log(`buyer ${buyer.address} USDC before: ${await balance(buyer.address)}`);
const res = await pay(url);
const header = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
const settled = header ? JSON.parse(Buffer.from(header, "base64").toString()) : null;
console.log(`HTTP ${res.status}`);
console.log("settlement:", JSON.stringify(settled));
console.log("body:", (await res.text()).slice(0, 300));
if (settled?.transaction) {
  console.log(`explorer: ${chain.explorer}/tx/${settled.transaction}`);
  const receipt = await rpc.waitForTransactionReceipt({ hash: settled.transaction });
  console.log(`receipt: ${receipt.status} in block ${receipt.blockNumber}`);
}
console.log(`buyer USDC after: ${await balance(buyer.address)}`);
if (settled?.payer && res.status === 200) process.exit(0);
process.exit(1);
