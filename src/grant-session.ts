// Grant a session key and SAVE its private key this time.
// (The first session's key was created inline and never stored, so that session
// is unusable — deserializeSession needs the signer. This script replaces it.)
// Run: npx tsx src/grant-session.ts
// Saves: AGENT_SESSION_PRIVATE_KEY into .env (0600, gitignored), .session.json.
import {
  createClient,
  CELO_SEPOLIA,
  signerFromPrivateKey,
  erc8004RegisterPermissions,
  serializeSession,
  approveSignatureChecker,
} from "@altananetwork/sdk";
import { getAddress } from "viem";
import { generatePrivateKey } from "viem/accounts";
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
const CHAIN_ID = 11142220;
const USDC_SEPOLIA = getAddress("0x01C5C0122039549AD1493B8220cABEdD739BC44E");

// Reuse an existing session key if one is saved, else generate and save one.
let sessionKey = env.AGENT_SESSION_PRIVATE_KEY as `0x${string}` | undefined;
if (!sessionKey) {
  sessionKey = generatePrivateKey();
  fs.appendFileSync(".env", `\nAGENT_SESSION_PRIVATE_KEY=${sessionKey}\n`);
  console.log("saved new session key to .env");
}
const sessionSigner = signerFromPrivateKey(sessionKey as `0x${string}`);

const client = createClient({ chains: [CELO_SEPOLIA] });
const admin = signerFromPrivateKey(env.AGENT_ADMIN_PRIVATE_KEY as `0x${string}`);
const wallet = await client.createWallet({ signer: admin });

const session = await client.grantSession({
  wallet,
  signer: admin,
  sessionSigner,
  permissions: {
    calls: [...erc8004RegisterPermissions(CHAIN_ID), { to: USDC_SEPOLIA }],
    spend: [
      { token: USDC_SEPOLIA, limit: 100000n, period: "day" },
      { limit: 100000000000000000n, period: "day" },
    ],
  },
  expiry: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
});
fs.writeFileSync(".session.json", JSON.stringify(serializeSession(session)), { mode: 0o600 });
console.log("session granted, expires:", new Date(session.expiry * 1000).toISOString());

const res = await approveSignatureChecker(
  wallet,
  admin,
  { session, checker: USDC_SEPOLIA },
  { network: CELO_SEPOLIA },
);
console.log("USDC checker approved, tx:", res.transactionHash);
console.log("done.");
