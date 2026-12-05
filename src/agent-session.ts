// Rebuilds the agent's Altana session from the environment, for the hosted service.
//
// The session's stored half has no secret in it: the wallet address, the key's
// public key, the granted permissions and the expiry. So the server only needs
// the session private key (AGENT_SESSION_PRIVATE_KEY) and the expiry
// (AGENT_SESSION_EXPIRY, unix seconds). The permissions match the grant made by
// src/grant-session.ts and are enforced onchain by the account, not here.
import { signerFromPrivateKey, erc8004RegisterPermissions, type Session } from "@altananetwork/sdk";
import { CHAIN_ID, USDC, USDT, SELLER_PAY_TO } from "./config.js";

export const SESSION_PERMISSIONS = {
  calls: [...erc8004RegisterPermissions(CHAIN_ID), { to: USDC }, { to: USDT }],
  spend: [
    { token: USDC, limit: 100000n, period: "day" as const }, // $0.10 a day in USDC
    { token: USDT, limit: 100000n, period: "day" as const }, // $0.10 a day in USDT
    { limit: 100000000000000000n, period: "day" as const }, // 0.1 CELO a day for gas
  ],
};

export interface SessionInfo {
  expiry: number;
  expired: boolean;
  caps: { asset: string; perDay: string }[];
}

export function sessionInfo(expiry: number, now = Date.now()): SessionInfo {
  return {
    expiry,
    expired: expiry * 1000 <= now,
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
    permissions: SESSION_PERMISSIONS as any,
    expiry,
  };
}
