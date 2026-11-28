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
