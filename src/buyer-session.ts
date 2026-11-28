// Buyer via the Altana session key: pays x402 challenges with the agent's
// scoped session (ERC-1271 nested signing), NOT a raw private key.
// A raw ECDSA signature from the admin key fails on a delegated smart account
// (invalid_exact_evm_payload_signature) — the session path is the correct one.
// Run: npx tsx src/buyer-session.ts [url]
// Needs: .session.json (from setup.ts), seller running (src/seller.ts).
import { fetchWithX402, deserializeSession, signerFromPrivateKey } from "@altananetwork/sdk";
import fs from "fs";
import { SESSION_FILE } from "./config.js";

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
const sessionSigner = signerFromPrivateKey(env.AGENT_SESSION_PRIVATE_KEY as `0x${string}`);
const session = deserializeSession(
  JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")),
  sessionSigner,
);
const url = process.argv[2] ?? "http://localhost:3000/briefing?city=NYC";

const res = await fetchWithX402(session, url, undefined, { preferRail: "eip3009" });
console.log("status:", res.status);
console.log("payment-response:", res.headers.get("payment-response"));
console.log(await res.text());
