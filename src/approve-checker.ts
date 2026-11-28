// One-time: approve the USDC token as the signature checker for the agent's
// session key, so the token's EIP-3009 (exact) flow accepts the session's
// ERC-1271 signatures. Admin-signed intent, run once per session.
// Run: npx tsx src/approve-checker.ts
import {
  createClient,
  signerFromPrivateKey,
  approveSignatureChecker,
  deserializeSession,
} from "@altananetwork/sdk";
import fs from "fs";
import { NETWORK_CONFIG, USDC, SESSION_FILE } from "./config.js";

function loadEnv(): Record<string, string> {
  return Object.fromEntries(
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
}

const env = loadEnv();

const client = createClient({ chains: [NETWORK_CONFIG] });
const admin = signerFromPrivateKey(env.AGENT_ADMIN_PRIVATE_KEY as `0x${string}`);
const wallet = await client.createWallet({ signer: admin });
const session = deserializeSession(
  JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")),
  signerFromPrivateKey(env.AGENT_SESSION_PRIVATE_KEY as `0x${string}`),
);

const res = await approveSignatureChecker(
  wallet,
  admin,
  { session, checker: USDC },
  { network: NETWORK_CONFIG },
);
console.log("checker approved, tx:", res.transactionHash);
