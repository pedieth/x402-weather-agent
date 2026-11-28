// Demo buy on mainnet: the agent pays $0.01 USDT (via its Altana session)
// for a buy route — Chainstack Celo RPC, up to 2000 calls per payment.
// Why a custom flow: fetchWithX402 picks the FIRST payable offer (USDC),
// and the agent holds USDT, not USDC. So we filter the 402's offers to USDT
// first, then sign exactly like fetchWithX402 does (same option mapping,
// same X-PAYMENT + PAYMENT-SIGNATURE headers). Preconditions already verified:
// USDT checker approved on mainnet, session has a $0.10/day USDT spend cap.
// Run: X402_NETWORK=mainnet npx tsx src/buy-usdt.ts
import {
  selectX402Requirement,
  signX402Payment,
  normalizeResource,
  deserializeSession,
  signerFromPrivateKey,
} from "@altananetwork/sdk";
import fs from "fs";
import { SESSION_FILE, USDT } from "./config.js";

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
const session = deserializeSession(
  JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")),
  signerFromPrivateKey(env.AGENT_SESSION_PRIVATE_KEY as `0x${string}`),
);

const url = "https://gateway.usebuy.ai/chainstack/celo";
const init: RequestInit = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", method: "eth_blockNumber", params: [], id: 1 }),
};

const res = await fetch(url, init);
if (res.status !== 402) {
  console.log("unexpected status:", res.status, await res.text());
  process.exit(1);
}
const body: any = await res.json();
const resource = normalizeResource(body?.resource, url);
const options = (body.accepts ?? [])
  .filter((o: any) => o.asset?.toLowerCase() === USDT.toLowerCase())
  .map((o: any) => ({
    x402Version: o.x402Version ?? body?.x402Version,
    ...(resource ? { resource } : {}),
    ...(typeof body?.mimeType === "string" ? { mimeType: body.mimeType } : {}),
    ...o,
  }));
const req = selectX402Requirement(options, { preferRail: "eip3009" });
if (!req) throw new Error("no USDT offer in the 402");
console.log("paying:", req.asset, req.maxAmountRequired, "rail eip3009");

const { header } = await signX402Payment(session, req);
const headers = new Headers(init.headers as Record<string, string>);
headers.set("X-PAYMENT", header);
headers.set("PAYMENT-SIGNATURE", header);
const paid = await fetch(url, { ...init, headers });
console.log("status:", paid.status);
console.log("payment-response:", paid.headers.get("payment-response"));
console.log(await paid.text());
