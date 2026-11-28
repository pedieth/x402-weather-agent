// One-time: approve the USDC token as the signature checker for the agent's
// session key, so the token's EIP-3009 (exact) flow accepts the session's
// ERC-1271 signatures. Admin-signed intent, run once per session.
// Run: npx tsx src/approve-checker.ts
import {
  createClient,
  CELO_SEPOLIA,
  signerFromPrivateKey,
  approveSignatureChecker,
  deserializeSession,
} from "@altananetwork/sdk";
import { getAddress } from "viem";
import fs from "fs";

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
const USDC_SEPOLIA = getAddress("0x01C5C0122039549AD1493B8220cABEdD739BC44E");

const client = createClient({ chains: [CELO_SEPOLIA] });
const admin = signerFromPrivateKey(env.AGENT_ADMIN_PRIVATE_KEY as `0x${string}`);
const wallet = await client.createWallet({ signer: admin });
const session = deserializeSession(
  JSON.parse(fs.readFileSync(".session.json", "utf8")),
  signerFromPrivateKey(env.AGENT_SESSION_PRIVATE_KEY as `0x${string}`),
);

const res = await approveSignatureChecker(
  wallet,
  admin,
  { session, checker: USDC_SEPOLIA },
  { network: CELO_SEPOLIA },
);
console.log("checker approved, tx:", res.transactionHash);
