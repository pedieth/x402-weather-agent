// Celo network constants the kit needs: chain ids, CAIP-2 network names,
// public RPCs, the Celo x402 facilitators, stablecoin addresses and their
// EIP-712 domains (x402 "exact" signs these; reading them from the chain
// reverts on Celo, so they are pinned here).
import { getAddress, type Address } from "viem";

export type CeloChain = "mainnet" | "sepolia";

export interface StableToken {
  symbol: "USDC" | "USDT";
  address: Address;
  decimals: 6;
  // EIP-712 domain used by EIP-3009 transferWithAuthorization.
  eip712: { name: string; version: string };
}

export interface CeloNetwork {
  chain: CeloChain;
  chainId: number;
  network: `eip155:${number}`;
  rpcUrl: string;
  facilitatorUrl: string;
  explorer: string;
  // About one block a second on Celo.
  blocksPerDay: number;
  usdc: StableToken;
  // No USDT on Celo Sepolia: undefined there.
  usdt?: StableToken;
}

export const CELO_NETWORKS: Record<CeloChain, CeloNetwork> = {
  mainnet: {
    chain: "mainnet",
    chainId: 42220,
    network: "eip155:42220",
    rpcUrl: "https://forno.celo.org",
    facilitatorUrl: "https://api.x402.celo.org",
    explorer: "https://celoscan.io",
    blocksPerDay: 86_400,
    usdc: { symbol: "USDC", address: getAddress("0xcebA9300f2b948710d2653dD7B07f33A8B32118C"), decimals: 6, eip712: { name: "USDC", version: "2" } },
    usdt: { symbol: "USDT", address: getAddress("0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e"), decimals: 6, eip712: { name: "Tether USD", version: "1" } },
  },
  sepolia: {
    chain: "sepolia",
    chainId: 11142220,
    network: "eip155:11142220",
    rpcUrl: "https://forno.celo-sepolia.celo-testnet.org",
    facilitatorUrl: "https://api.x402.sepolia.celo.org",
    explorer: "https://celo-sepolia.blockscout.com",
    blocksPerDay: 86_400,
    usdc: { symbol: "USDC", address: getAddress("0x01C5C0122039549AD1493B8220cABEdD739BC44E"), decimals: 6, eip712: { name: "USDC", version: "2" } },
  },
};

export function celoNetwork(chain: CeloChain | string | undefined): CeloNetwork {
  return chain === "mainnet" || chain === "eip155:42220" || chain === "42220" ? CELO_NETWORKS.mainnet : CELO_NETWORKS.sepolia;
}

export function stableTokens(net: CeloNetwork): StableToken[] {
  return net.usdt ? [net.usdc, net.usdt] : [net.usdc];
}

// Route config for @x402/hono paymentMiddleware (or any x402 v2 resource
// server): one "exact" option per stablecoin on the network.
export function celoAccepts(opts: { chain?: CeloChain; payTo: string; amount: string | bigint; tokens?: StableToken[] }) {
  const net = CELO_NETWORKS[opts.chain ?? "mainnet"];
  return (opts.tokens ?? stableTokens(net)).map((t) => ({
    scheme: "exact" as const,
    network: net.network,
    payTo: opts.payTo,
    price: { asset: t.address, amount: String(opts.amount), extra: { ...t.eip712 } },
  }));
}

// USD amount in 6-decimal base units: "0.01" -> 10000n.
export function usd(amount: string | number): bigint {
  const s = String(amount).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`not a USD amount with at most 6 decimals: ${s}`);
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole) * 1_000_000n + BigInt((frac + "000000").slice(0, 6));
}

export function formatUsd(units: bigint): string {
  const neg = units < 0n;
  const u = neg ? -units : units;
  const cents = (u + 5_000n) / 10_000n;
  return `${neg ? "-" : ""}${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}
