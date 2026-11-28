// Fund the throwaway test buyer (BUYER_PRIVATE_KEY in .env) with 0.02 USDT
// on mainnet, from the agent smart wallet via an Altana relayed execute.
// The agent wallet is EIP-7702 delegated, so a plain transfer won't work;
// execute() sends the transfer as a relayed intent from the smart account.
// Run: X402_NETWORK=mainnet npx tsx src/fund-buyer.ts
import {
  createClient,
  signerFromPrivateKey,
} from "@altananetwork/sdk";
import { encodeFunctionData, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import fs from "fs";
import { NETWORK_CONFIG, CHAIN_ID, USDT } from "./config.js";

const env: Record<string, string> = Object.fromEntries(
  fs
    .readFileSync(".env", "utf8")
    .trim()
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1)];
    }),
);

const client = createClient({ chains: [NETWORK_CONFIG] });
const admin = signerFromPrivateKey(env.AGENT_ADMIN_PRIVATE_KEY as `0x${string}`);
const wallet = await client.createWallet({ signer: admin });
const buyer = privateKeyToAccount(env.BUYER_PRIVATE_KEY as `0x${string}`);
console.log("buyer:", buyer.address);

const res = await client.execute({
  wallet,
  signer: admin,
  chainId: CHAIN_ID,
  calls: [
    {
      to: USDT,
      data: encodeFunctionData({
        abi: parseAbi(["function transfer(address to, uint256 amount)"]),
        functionName: "transfer",
        args: [buyer.address, 20000n], // 0.02 USDT
      }),
    },
  ],
});
console.log("fund tx:", res.transactionHash);
