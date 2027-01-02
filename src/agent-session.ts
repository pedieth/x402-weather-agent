// Rebuilds the agent's Altana session from the environment, for the hosted service.
//
// The session's stored half has no secret in it: the wallet address, the key's
// public key, the granted permissions and the expiry. The generic parts live
// in the agent kit (packages/celo-x402-agent-kit, session-wallet.ts). So the server only needs
// the session private key (AGENT_SESSION_PRIVATE_KEY) and the expiry
// (AGENT_SESSION_EXPIRY, unix seconds). The permissions match the grant made by
// src/grant-session.ts and are enforced onchain by the account, not here.
import { signerFromPrivateKey, erc8004RegisterPermissions, type Session } from "@altananetwork/sdk";
import { CHAIN_ID, USDC, USDT, SELLER_PAY_TO, COMMIT_CONTRACT } from "./config.js";
import { sessionPermissions as kitSessionPermissions, sessionInfo as kitSessionInfo, loadSession, type SessionInfo, type SpendCap, type CallTarget } from "./kit.js";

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
  return kitSessionPermissions({
    extraCalls: [...erc8004RegisterPermissions(CHAIN_ID)] as CallTarget[],
    caps: SESSION_CAPS,
    trailingCalls: env.COMMIT_ONCHAIN === "true" ? [{ to: COMMIT_CONTRACT }] : [],
  });
}

// Daily caps enforced on-chain by the account (must match src/grant-session.ts).
export const SESSION_CAPS: SpendCap[] = [
  { token: USDC, symbol: "USDC", decimals: 6, perDay: 100000n }, // $0.10 a day in USDC
  { token: USDT, symbol: "USDT", decimals: 6, perDay: 100000n }, // $0.10 a day in USDT
  { symbol: "CELO", decimals: 18, perDay: 100000000000000000n }, // 0.1 CELO a day for gas
];

export const SESSION_PERMISSIONS = sessionPermissions();

export type { SessionInfo };

export const WARN_HOURS = 72;

const MESSAGES = {
  expired: (expiresAt: string) => `Session key expired at ${expiresAt}. The daily job is paused until the owner renews the grant and AGENT_SESSION_EXPIRY.`,
  expiring: (hoursLeft: number, expiresAt: string) => `Session key expires in ${hoursLeft} hours (${expiresAt}). Renew the grant and AGENT_SESSION_EXPIRY to keep the daily job running.`,
};

export function sessionInfo(expiry: number, now = Date.now()): SessionInfo {
  return kitSessionInfo(expiry, SESSION_CAPS, { now, warnHours: WARN_HOURS, messages: MESSAGES });
}

// Returns null when the hosted service has no session configured; the paid API
// keeps working, only the agent's own daily job and status details are off.
export function loadAgentSession(env: NodeJS.ProcessEnv = process.env): Session | null {
  return loadSession({
    privateKey: env.AGENT_SESSION_PRIVATE_KEY,
    expiry: env.AGENT_SESSION_EXPIRY,
    walletAddress: SELLER_PAY_TO,
    permissions: sessionPermissions(env),
    signerFromPrivateKey: signerFromPrivateKey as any,
  }) as Session | null;
}
