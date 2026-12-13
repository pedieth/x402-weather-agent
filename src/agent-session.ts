// Rebuilds the agent's Altana session from the environment, for the hosted service.
//
// The session's stored half has no secret in it: the wallet address, the key's
// public key, the granted permissions and the expiry. So the server only needs
// the session private key (AGENT_SESSION_PRIVATE_KEY) and the expiry
// (AGENT_SESSION_EXPIRY, unix seconds). The permissions match the grant made by
// src/grant-session.ts and are enforced onchain by the account, not here.
import { signerFromPrivateKey, erc8004RegisterPermissions, type Session } from "@altananetwork/sdk";
import { CHAIN_ID, USDC, USDT, SELLER_PAY_TO, COMMIT_CONTRACT } from "./config.js";

// The commit contract call permission is included ONLY when
// COMMIT_ONCHAIN=true. The permissions rebuilt here must match the
// on-chain grant exactly; adding a call the live grant does not have
// can break the daily x402 job. Enabling the commit therefore means:
// 1) re-grant the session with COMMIT_ONCHAIN=true in the environment
//    (npx tsx src/grant-session.ts), which grants the extra call,
// 2) update AGENT_SESSION_EXPIRY on Render to the new expiry,
// 3) set COMMIT_ONCHAIN=true on Render and redeploy.
// With the flag off (the default) the permissions are exactly the
// pre-commit grant, so deploying this code changes nothing live.
export function sessionPermissions(env: NodeJS.ProcessEnv = process.env) {
  return {
  calls: [
    ...erc8004RegisterPermissions(CHAIN_ID),
    { to: USDC },
    { to: USDT },
    ...(env.COMMIT_ONCHAIN === "true" ? [{ to: COMMIT_CONTRACT }] : []),
  ],
  spend: [
    { token: USDC, limit: 100000n, period: "day" as const }, // $0.10 a day in USDC
    { token: USDT, limit: 100000n, period: "day" as const }, // $0.10 a day in USDT
    { limit: 100000000000000000n, period: "day" as const }, // 0.1 CELO a day for gas
  ],
  };
}

export const SESSION_PERMISSIONS = sessionPermissions();

export interface SessionInfo {
  expiry: number; // unix seconds
  expiresAt: string; // the same instant, ISO 8601 UTC
  expired: boolean;
  hoursLeft: number; // 0 once expired
  // Set when the session has expired or expires within WARN_HOURS: the daily
  // job stops at expiry until the owner renews the grant.
  warning?: string;
  caps: { asset: string; perDay: string }[];
}

export const WARN_HOURS = 72;

export function sessionInfo(expiry: number, now = Date.now()): SessionInfo {
  const expiresAt = new Date(expiry * 1000).toISOString();
  const expired = expiry * 1000 <= now;
  const hoursLeft = expired ? 0 : Math.floor((expiry * 1000 - now) / 360_000) / 10;
  const warning = expired
    ? `Session key expired at ${expiresAt}. The daily job is paused until the owner renews the grant and AGENT_SESSION_EXPIRY.`
    : hoursLeft < WARN_HOURS
      ? `Session key expires in ${hoursLeft} hours (${expiresAt}). Renew the grant and AGENT_SESSION_EXPIRY to keep the daily job running.`
      : undefined;
  return {
    expiry,
    expiresAt,
    expired,
    hoursLeft,
    ...(warning ? { warning } : {}),
    caps: [
      { asset: "USDC", perDay: "0.10" },
      { asset: "USDT", perDay: "0.10" },
      { asset: "CELO (gas)", perDay: "0.1" },
    ],
  };
}

// Returns null when the hosted service has no session configured; the paid API
// keeps working, only the agent's own daily job and status details are off.
export function loadAgentSession(env: NodeJS.ProcessEnv = process.env): Session | null {
  const key = env.AGENT_SESSION_PRIVATE_KEY?.trim();
  const expiry = Number(env.AGENT_SESSION_EXPIRY);
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key) || !Number.isFinite(expiry) || expiry <= 0) return null;
  const signer = signerFromPrivateKey(key as `0x${string}`);
  return {
    walletAddress: SELLER_PAY_TO,
    signer,
    publicKey: signer.publicKey,
    permissions: sessionPermissions(env) as any,
    expiry,
  };
}
