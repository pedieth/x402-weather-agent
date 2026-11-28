// Shared config: Celo Sepolia testnet by default, mainnet via X402_NETWORK=mainnet.
import { getAddress } from "viem";

export const NETWORK: `eip155:${string}` =
  process.env.X402_NETWORK === "mainnet" ? "eip155:42220" : "eip155:11142220";

export const IS_MAINNET = NETWORK === "eip155:42220";

export const USDC = getAddress(
  IS_MAINNET
    ? "0xcebA9300f2b948710d2653dD7B07f33A8B32118C"
    : "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
);

export const FACILITATOR_URL = IS_MAINNET
  ? "https://api.x402.celo.org"
  : "https://api.x402.sepolia.celo.org";

// Price of one briefing: $0.01 USDC = 10000 base units (6 decimals).
export const BRIEFING_PRICE = "10000";

// EIP-712 domain for USDC on both Celo networks (do not read from chain: it reverts).
export const USDC_DOMAIN = { name: "USDC", version: "2" };

// The address that receives briefing payments (the agent's wallet).
export const SELLER_PAY_TO = getAddress(
  process.env.SELLER_PAY_TO as `0x${string}`,
);
