// Buyer: the agent side that pays for an x402 endpoint automatically.
// The agent buys its data inputs per request from third-party x402 sellers;
// this client is the reusable payer (spend controls cap each payment).
// Demo use: point SELLER_URL at a running seller (e.g. our own, for testing only -
// in the real submission the agent buys from third-party sellers, never itself).
// Run: npx tsx src/buyer.ts   (needs BUYER_PRIVATE_KEY in .env)
import { privateKeyToAccount } from "viem/accounts";
import "./config.js"; // loads .env
import { createBuyerFetch } from "./buyer-client.js";

const account = privateKeyToAccount(process.env.BUYER_PRIVATE_KEY as `0x${string}`);
const payFetch = createBuyerFetch(account);

const url = process.argv[2] ?? "http://localhost:3000/briefing?city=NYC";
const res = await payFetch(url);
console.log("status:", res.status);
console.log("payment-response:", res.headers.get("payment-response"));
console.log(await res.text());
