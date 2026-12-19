// Shared config: Celo Sepolia testnet by default, mainnet via X402_NETWORK=mainnet.
// Loads .env into process.env (tsx does not do this on its own).
import { getAddress } from "viem";
import { CELO, CELO_SEPOLIA } from "@altananetwork/sdk";
import fs from "fs";

try {
  for (const line of fs.readFileSync(".env", "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const i = trimmed.indexOf("=");
    if (i > 0 && !(trimmed.slice(0, i) in process.env)) {
      process.env[trimmed.slice(0, i)] = trimmed.slice(i + 1);
    }
  }
} catch {
  // No .env — env vars must come from the shell.
}

export const NETWORK: `eip155:${string}` =
  process.env.X402_NETWORK === "mainnet" ? "eip155:42220" : "eip155:11142220";

export const IS_MAINNET = NETWORK === "eip155:42220";

export const CHAIN_ID = IS_MAINNET ? 42220 : 11142220;

export const RPC_URL = IS_MAINNET
  ? "https://forno.celo.org"
  : "https://forno.celo-sepolia.celo-testnet.org";

// Altana SDK network config for this chain (mainnet: CELO, testnet: CELO_SEPOLIA).
export const NETWORK_CONFIG = IS_MAINNET ? CELO : CELO_SEPOLIA;

// Session file is per-network so the Sepolia and mainnet sessions coexist.
export const SESSION_FILE = `.session-${IS_MAINNET ? "mainnet" : "sepolia"}.json`;

export const USDC = getAddress(
  IS_MAINNET
    ? "0xcebA9300f2b948710d2653dD7B07f33A8B32118C"
    : "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
);

// Tether USD — the agent holds USDT on mainnet (0.485), and buy accepts it.
export const USDT = getAddress(
  IS_MAINNET
    ? "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e"
    : "0x01C5C0122039549AD1493B8220cABEdD739BC44E", // no USDT on Sepolia; USDC stands in
);

export const FACILITATOR_URL = IS_MAINNET
  ? "https://api.x402.celo.org"
  : "https://api.x402.sepolia.celo.org";

// Price of one briefing: $0.01 USDC = 10000 base units (6 decimals).
export const BRIEFING_PRICE = "10000";

// Price of one market brief (/market-brief and the get_market_brief MCP tool):
// $0.03 = 30000 base units.
export const MARKET_BRIEF_PRICE = "30000";

// Weather Agent vs Market signals (src/signal.ts): every active Polymarket
// temperature market in one call ($0.05), or one market by id ($0.02).
export const SIGNAL_ALL_PRICE = "50000";
export const SIGNAL_MARKET_PRICE = "20000";

// ERC-8021 attribution (builder) code assigned to this agent at enrollment,
// declared in every 402 response through the x402 builder-code extension.
export const BUILDER_CODE = "celo_94e8e232cbb1";

// Base Builder Code (ERC-8021, https://docs.base.org/specifications/builder-codes).
// Default is the code already carried by the live Base commit tx
// (BASE_BUILDER_CODE on Render). BASE_BUILDER_CODE, or BUILDER_CODE as an
// alias, overrides it; "off" disables Base attribution. Used for:
// - Base-listing 402s: app code `a` (CDP echoes it into the settlement
//   calldata when the paying client echoes the extension, x402 v2);
// - the agent's own Base data purchase: client service code `s` on the
//   payment payload (the seller's facilitator settles it).
// A code that is not 1-32 lowercase letters, digits or underscores (the
// x402 builder-code pattern) is ignored with a warning.
export const DEFAULT_BASE_BUILDER_CODE = "bc_basj6rjz";
export const X402_BUILDER_CODE_PATTERN = /^[a-z0-9_]{1,32}$/;
export function resolveBaseBuilderCode(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (env.BASE_BUILDER_CODE ?? env.BUILDER_CODE ?? DEFAULT_BASE_BUILDER_CODE).trim();
  if (!raw || raw.toLowerCase() === "off") return undefined;
  if (!X402_BUILDER_CODE_PATTERN.test(raw)) {
    console.warn("Base builder code is not 1-32 lowercase letters, digits or underscores; Base x402 attribution is off");
    return undefined;
  }
  return raw;
}
export const BASE_BUILDER_CODE = resolveBaseBuilderCode();

// Canonical public origin, used where an absolute URL is required regardless of
// the request (icon URLs in 402 metadata, the ERC-8004 registration file).
export const CANONICAL_ORIGIN = (process.env.PUBLIC_BASE_URL ?? "https://x402-weather-agent.onrender.com").replace(/\/$/, "");

// EIP-712 domain for USDC on both Celo networks (do not read from chain: it reverts).
// EIP-712 domains for the stablecoins (x402 "exact" scheme signs these).
export const USDC_DOMAIN = { name: "USDC", version: "2" };

// USDT on Celo mainnet is version "1" (name "Tether USD") — confirmed from
// buy's live 402. No USDT on Sepolia; the stand-in there is USDC.
export const USDT_DOMAIN = IS_MAINNET
  ? { name: "Tether USD", version: "1" }
  : { name: "USDC", version: "2" };

// The address that receives briefing payments (the agent's wallet).
export const SELLER_PAY_TO = getAddress(
  process.env.SELLER_PAY_TO as `0x${string}`,
);

// Fee currency adapters for paying the network fee in USDC or USDT (6-decimal
// tokens are allowlisted through an adapter). From docs.celo.org fee-currencies.
// Used by the MiniPay page; MiniPay may still pick another stablecoin.
export const USDC_FEE_ADAPTER = getAddress(
  IS_MAINNET ? "0x2F25deB3848C207fc8E0c34035B3Ba7fC157602B" : "0xbf1441Ea57f43f35f713431001f35742c88071c7",
);
export const USDT_FEE_ADAPTER = getAddress(
  IS_MAINNET ? "0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72" : "0xbf1441Ea57f43f35f713431001f35742c88071c7", // Sepolia: USDC stands in for USDT
);

// PredictionCommit: daily on-chain hash of the scoreboard snapshot
// (contracts/PredictionCommit.sol, src/commit.ts). Mainnet only for now.
export const COMMIT_CONTRACT = getAddress(
  IS_MAINNET ? "0x1c00d303207a0385013aa75c556e7ecd2bc016fc" : "0x0000000000000000000000000000000000000000",
);

// Base mainnet daily commit (PR B). Behind COMMIT_ONCHAIN_BASE=true
// (default off). Contract, deploy block and signer are pinned here like
// Celo (deployed 2026-12-14, tx
// 0x91599b613ba7333ed2e3a686362b64efe51db9a1d3485f907dea5041c7581b4b,
// source verified exact match on Sourcify/Basescan). Environment
// overrides exist for tests only. Log searches start at the deploy
// block, never block 0.
export const BASE_CHAIN_ID = 8453;
export const BASE_NETWORK = "eip155:8453" as const;
export const BASE_USDC = getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
export const BASE_USDC_DOMAIN = { name: "USD Coin", version: "2" };
// Pinned in config, never taken from the request: the same owner address
// that receives Celo payments.
export const BASE_PAY_TO = getAddress("0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51");
export const BASE_FACILITATOR_URL = "https://api.cdp.coinbase.com/platform/v2/x402";
export const basePaymentsEnabled = (env: NodeJS.ProcessEnv = process.env) =>
  env.BASE_PAYMENTS === "true" && IS_MAINNET;
export const BASE_RPC_URL = process.env.BASE_RPC_URL ?? "https://mainnet.base.org";
export const BASE_COMMIT_CONTRACT = getAddress(
  process.env.COMMIT_BASE_CONTRACT && /^0x[0-9a-fA-F]{40}$/.test(process.env.COMMIT_BASE_CONTRACT) && !/^0x0{40}$/i.test(process.env.COMMIT_BASE_CONTRACT)
    ? (process.env.COMMIT_BASE_CONTRACT as `0x${string}`)
    : "0xFACb148Ab204C1AFa9F223393EdF2b9352780E79",
);
export const BASE_COMMIT_DEPLOY_BLOCK = (() => {
  const n = Number(process.env.COMMIT_BASE_DEPLOY_BLOCK);
  return Number.isSafeInteger(n) && n > 0 ? BigInt(n) : 70389421n;
})();
export const baseCommitConfigured = () => !!(BASE_COMMIT_CONTRACT && BASE_COMMIT_DEPLOY_BLOCK && BASE_COMMIT_SENDER);
export const baseCommitEnabled = (env: NodeJS.ProcessEnv = process.env) =>
  env.COMMIT_ONCHAIN_BASE === "true" && IS_MAINNET && baseCommitConfigured();

// Base commits are sent directly by a dedicated signer EOA used only
// for Base commits (never the owner key), not via Altana: the Altana relay
// does not serve Base mainnet
// (wallet_getCapabilities lists Celo, BNB and Ethereum only, checked
// 2026-12-14), so the session key cannot execute there. The signer holds
// only commit gas; its address is pinned here and /verify reads commits
// under it. The private key lives only in COMMIT_BASE_SIGNER_PRIVATE_KEY
// on the host, never in the repo.
export const BASE_COMMIT_SENDER = getAddress(
  process.env.COMMIT_BASE_SENDER && /^0x[0-9a-fA-F]{40}$/.test(process.env.COMMIT_BASE_SENDER) && !/^0x0{40}$/i.test(process.env.COMMIT_BASE_SENDER)
    ? (process.env.COMMIT_BASE_SENDER as `0x${string}`)
    : "0xfb51d3b6A81da65244761650a7caA2792844D1bb",
);
