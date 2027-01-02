// Optional Self Agent ID verification for calling agents
// (https://docs.self.xyz/docs/agent-id/overview), using the agent kit's
// verifier (packages/celo-x402-agent-kit, self-agent.ts) over
// @selfxyz/agent-sdk, an optional dependency.
//
// A caller that signs its MCP request with a Self-registered agent key
// (x-self-agent-* headers) and whose human proof is fresh on the Self
// registry gets a higher free MCP quota, counted per human (nullifier) rather
// than per IP, and a higher per-minute rate limit. A caller without the
// headers is served exactly as before; a caller whose headers fail
// verification is served as an ordinary caller (never blocked).
//
// Environment:
//   SELF_AGENT_VERIFY                  on | off (default on; off when the SDK is not installed)
//   SELF_AGENT_NETWORK                 mainnet | testnet (default: mainnet on Celo mainnet, else testnet)
//   SELF_VERIFIED_FREE_DAILY_LIMIT     free MCP calls a day for a verified agent (default 10x the base limit, 500)
//   SELF_VERIFIED_RATE_PER_MINUTE      requests a minute for a verified agent on /mcp (default 300; base is 60)
import { IS_MAINNET } from "./config.js";
import { createSelfVerifier, SELF_REGISTRY, type SelfNetwork, type SelfVerifier } from "./kit.js";

export interface SelfAgentConfig {
  enabled: boolean;
  network: SelfNetwork;
  verifiedFreeDailyLimit: number;
  verifiedRatePerMinute: number;
}

const int = (raw: string | undefined, fallback: number, max = 1_000_000) => {
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= 0 && n <= max ? n : fallback;
};

export function selfAgentConfig(env: Record<string, string | undefined> = process.env, baseFreeDailyLimit = 50): SelfAgentConfig {
  const flag = (env.SELF_AGENT_VERIFY ?? "on").trim().toLowerCase();
  const network: SelfNetwork = env.SELF_AGENT_NETWORK === "testnet" ? "testnet" : env.SELF_AGENT_NETWORK === "mainnet" ? "mainnet" : IS_MAINNET ? "mainnet" : "testnet";
  return {
    enabled: !["off", "0", "false", "no"].includes(flag),
    network,
    verifiedFreeDailyLimit: int(env.SELF_VERIFIED_FREE_DAILY_LIMIT, Math.max(baseFreeDailyLimit * 10, baseFreeDailyLimit)),
    verifiedRatePerMinute: int(env.SELF_VERIFIED_RATE_PER_MINUTE, 300, 100_000),
  };
}

export function selfVerifierFor(cfg: SelfAgentConfig): SelfVerifier | null {
  return cfg.enabled ? createSelfVerifier({ network: cfg.network, sybilLimit: 0 }) : null;
}

// What /status and / say about it (no secrets).
export function selfAgentPublic(cfg: SelfAgentConfig, baseFreeDailyLimit: number) {
  return {
    verify: cfg.enabled ? "on" : "off",
    network: cfg.network,
    registry: `eip155:${SELF_REGISTRY[cfg.network].chainId}:${SELF_REGISTRY[cfg.network].address}`,
    freeMcpCallsPerDay: { default: baseFreeDailyLimit, selfVerified: cfg.verifiedFreeDailyLimit },
    how: "Sign MCP requests with a Self Agent ID key (x-self-agent-signature, x-self-agent-timestamp headers; @selfxyz/agent-sdk SelfAgent.fetch). Verified agents get the higher free quota, counted per human.",
    docs: "https://docs.self.xyz/docs/agent-id/overview",
  };
}
