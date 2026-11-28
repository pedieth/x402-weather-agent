// Diagnostic: reproduce the seller's insufficient_funds by building the same
// payment payload the buyer builds, then calling the facilitator /verify
// directly to see its exact verdict. Run: X402_NETWORK=mainnet npx tsx src/diag-verify.ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import fs from "fs";
import { NETWORK, USDT, RPC_URL, FACILITATOR_URL } from "./config.js";

const env: Record<string, string> = Object.fromEntries(
  fs.readFileSync(".env", "utf8").trim().split("\n").filter((l) => l && !l.startsWith("#")).map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1)];
  }),
);
const account = privateKeyToAccount(env.BUYER_PRIVATE_KEY as `0x${string}`);
console.log("payer:", account.address);

const client = new x402Client((_v: number, accepts: any[]) =>
  accepts.find((a) => a.asset?.toLowerCase() === USDT.toLowerCase()) ?? accepts[0],
);
client.setSpendControls({
  allowedAssets: [{ network: NETWORK, asset: USDT, maxAmountPerPayment: "10000" }],
  maxAmountPerPayment: "$0.05",
});
client.register("eip155:*", new ExactEvmScheme(account, { rpcUrl: RPC_URL }));

// Get the seller's 402 and parse the PAYMENT-REQUIRED header.
const r = await fetch("http://localhost:3000/briefing?city=NYC");
console.log("challenge status:", r.status);
const header = r.headers.get("payment-required")!;
const paymentRequired = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
console.log("accepts:", paymentRequired.accepts.map((a: any) => `${a.extra.name} ${a.amount} -> ${a.payTo.slice(0, 10)}…`));

const payload = await client.createPaymentPayload(paymentRequired);
console.log("payload accepted:", JSON.stringify((payload as any).accepted ?? (payload as any).payload?.accepted));

// The selected requirement is the USDT one (only one allowed by spend controls).
const req = paymentRequired.accepts.find((a: any) => a.asset.toLowerCase() === USDT.toLowerCase());
const verify = await fetch(`${FACILITATOR_URL}/verify`, {
  method: "POST",
  headers: { "content-type": "application/json", "X-API-Key": env.X402_API_KEY! },
  body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: req }),
});
console.log("verify status:", verify.status);
console.log("verify body:", await verify.text());
