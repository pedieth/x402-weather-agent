// Grant a session key and SAVE its private key this time.
// (The first session's key was created inline and never stored, so that session
// is unusable — deserializeSession needs the signer. This script replaces it.)
// Run: npx tsx src/grant-session.ts
// Saves: AGENT_SESSION_PRIVATE_KEY into .env (0600, gitignored), .session.json.
import {
  createClient,
  signerFromPrivateKey,
  erc8004RegisterPermissions,
  serializeSession,
  approveSignatureChecker,
} from "@altananetwork/sdk";
import { generatePrivateKey } from "viem/accounts";
import fs from "fs";
import { NETWORK_CONFIG, CHAIN_ID, USDC, USDT, SESSION_FILE, COMMIT_CONTRACT } from "./config.js";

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

// Reuse an existing session key if one is saved, else generate and save one.
let sessionKey = env.AGENT_SESSION_PRIVATE_KEY as `0x${string}` | undefined;
if (!sessionKey) {
  sessionKey = generatePrivateKey();
  fs.appendFileSync(".env", `\nAGENT_SESSION_PRIVATE_KEY=${sessionKey}\n`);
  console.log("saved new session key to .env");
}
const sessionSigner = signerFromPrivateKey(sessionKey as `0x${string}`);

const client = createClient({ chains: [NETWORK_CONFIG] });
const admin = signerFromPrivateKey(env.AGENT_ADMIN_PRIVATE_KEY as `0x${string}`);
const wallet = await client.createWallet({ signer: admin });

const session = await client.grantSession({
  wallet,
  signer: admin,
  sessionSigner,
  // register: false — skip the session key's PUBLIC KeyStore entry (and its
  // ~8.5 CELO fee). The account-level session authorization is unaffected and
  // the key can be registered later with registerSessionKey.
  register: false,
  permissions: {
    // Commit contract call only when enabling the on-chain commit:
    // run with COMMIT_ONCHAIN=true to grant it, then set the same flag
    // (and the new AGENT_SESSION_EXPIRY) on Render. Without the flag the
    // grant matches the live pre-commit session exactly.
    calls: [
      ...erc8004RegisterPermissions(CHAIN_ID),
      { to: USDC },
      { to: USDT },
      ...(process.env.COMMIT_ONCHAIN === "true" ? [{ to: COMMIT_CONTRACT }] : []),
    ],
    spend: [
      { token: USDC, limit: 100000n, period: "day" },
      { token: USDT, limit: 100000n, period: "day" },
      { limit: 100000000000000000n, period: "day" },
    ],
  },
  expiry: Math.floor(Date.now() / 1000) + Number(process.env.SESSION_DAYS ?? 90) * 24 * 60 * 60,
});
fs.writeFileSync(SESSION_FILE, JSON.stringify(serializeSession(session)), { mode: 0o600 });
console.log("session granted, expires:", new Date(session.expiry * 1000).toISOString());

const res = await approveSignatureChecker(
  wallet,
  admin,
  { session, checker: USDC },
  { network: NETWORK_CONFIG },
);
console.log("USDC checker approved, tx:", res.transactionHash);
console.log("done.");
