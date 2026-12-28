// Arc (Circle's L1, USDC as gas) as an x402 payment network: Milestone 1 of
// the Circle grant. Off by default. Nothing here signs or sends a transaction;
// it only builds the payment option a 402 lists and a facilitator client that
// forwards the buyer's own signed EIP-3009 authorization for settlement.
//
// Network facts (checked 2026-12-28):
// - Arc testnet: chain 5042002 (CAIP-2 eip155:5042002), RPC https://rpc.testnet.arc.io,
//   explorer https://explorer.testnet.arc.io. Arc mainnet: chain 5042, RPC
//   https://rpc.mainnet.arc.io, explorer https://explorer.arc.io
//   (https://docs.arc.network/arc/references/connect-to-arc; also viem/chains arc, arcTestnet).
// - USDC is the native gas token and also an ERC-20 at 0x3600000000000000000000000000000000000000
//   (6 decimals for the ERC-20 interface). EIP-712 domain name "USDC", version "2":
//   read from the testnet contract with eth_call name()/version()/decimals(), and the
//   same entry is in @x402/evm's default asset table for both Arc networks.
// - Facilitator: Circle Facilitator Service, https://api.circle.com/v1/facilitator/x402.
//   Its public /supported lists scheme "exact" on eip155:5042002 and eip155:5042.
//   Every verify/settle call carries a Facilitator-Seller-Proof header: an EIP-712
//   signature by the key that controls payTo, bound to the request body
//   (https://developers.circle.com/facilitator-service/quickstart). The keyless
//   trial works on Arc testnet; mainnet needs a Circle API key (Bearer).
//   A "settlement_pending" answer is not success, so the paid data is not served.
//
// Env:
//   ARC_PAYMENTS            testnet | mainnet (anything else: off)
//   ARC_PAY_TO              address that receives USDC on Arc (required)
//   ARC_SELLER_PRIVATE_KEY  key for ARC_PAY_TO, signs Circle seller proofs only
//                           (required with the Circle facilitator; never logged)
//   ARC_FACILITATOR_URL     default Circle Facilitator Service
//   ARC_CIRCLE_API_KEY      optional Bearer key (mainnet, or past the trial)
//
// Safety: Arc testnet USDC is free from a faucet, so a mainnet service
// (X402_NETWORK=mainnet) refuses ARC_PAYMENTS=testnet: real paid data would
// otherwise be given away for test money. Run the testnet setup on a
// testnet or staging instance.
import { getAddress, isAddress, keccak256, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { FacilitatorClient } from "@x402/core/server";

export const ARC_USDC: Address = "0x3600000000000000000000000000000000000000";
export const ARC_USDC_DOMAIN = { name: "USDC", version: "2" } as const;
export const CIRCLE_FACILITATOR_URL = "https://api.circle.com/v1/facilitator/x402";

export const ARC_CHAINS = {
  testnet: {
    network: "eip155:5042002" as const,
    chainId: 5042002,
    name: "Arc Testnet",
    rpcUrl: "https://rpc.testnet.arc.io",
    explorer: "https://explorer.testnet.arc.io",
    faucet: "https://faucet.circle.com",
  },
  mainnet: {
    network: "eip155:5042" as const,
    chainId: 5042,
    name: "Arc",
    rpcUrl: "https://rpc.mainnet.arc.io",
    explorer: "https://explorer.arc.io",
    faucet: null,
  },
};
export type ArcMode = keyof typeof ARC_CHAINS;

export interface ArcConfig {
  mode: ArcMode;
  network: `eip155:${number}`;
  chainId: number;
  name: string;
  rpcUrl: string;
  explorer: string;
  asset: Address;
  payTo: Address;
  facilitatorUrl: string;
  usesCircle: boolean;
  hasSellerKey: boolean;
  hasApiKey: boolean;
}

export interface ArcConfigResult {
  config?: ArcConfig;
  error?: string; // why Arc stays off although ARC_PAYMENTS asked for it
}

const KEY_RE = /^0x[0-9a-fA-F]{64}$/;

// Pure: reads Arc settings from an env object. Never returns or logs the key.
export function readArcConfig(env: Record<string, string | undefined> = process.env, serviceIsMainnet = env.X402_NETWORK === "mainnet"): ArcConfigResult {
  const mode = (env.ARC_PAYMENTS ?? "").trim().toLowerCase();
  if (mode !== "testnet" && mode !== "mainnet") return {};
  if (mode === "testnet" && serviceIsMainnet) return { error: "ARC_PAYMENTS=testnet is refused on a mainnet service (faucet USDC would buy real data); use a testnet or staging instance" };
  if (mode === "mainnet" && !serviceIsMainnet) return { error: "ARC_PAYMENTS=mainnet needs X402_NETWORK=mainnet" };
  const payToRaw = (env.ARC_PAY_TO ?? "").trim();
  if (!isAddress(payToRaw) || /^0x0{40}$/i.test(payToRaw)) return { error: "ARC_PAY_TO is missing or not an address" };
  const payTo = getAddress(payToRaw);
  const facilitatorUrl = ((env.ARC_FACILITATOR_URL ?? "").trim() || CIRCLE_FACILITATOR_URL).replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(facilitatorUrl);
  } catch {
    return { error: "ARC_FACILITATOR_URL is not a URL" };
  }
  if (url.protocol !== "https:") return { error: "ARC_FACILITATOR_URL must be https" };
  const usesCircle = url.host === "api.circle.com";
  const key = (env.ARC_SELLER_PRIVATE_KEY ?? "").trim();
  const hasSellerKey = KEY_RE.test(key);
  if (usesCircle) {
    if (!hasSellerKey) return { error: "ARC_SELLER_PRIVATE_KEY is required to sign Circle seller proofs" };
    let signer: Address;
    try {
      signer = privateKeyToAccount(key as Hex).address;
    } catch {
      return { error: "ARC_SELLER_PRIVATE_KEY does not parse" };
    }
    if (signer.toLowerCase() !== payTo.toLowerCase()) return { error: "ARC_SELLER_PRIVATE_KEY does not control ARC_PAY_TO" };
  }
  const chain = ARC_CHAINS[mode];
  return {
    config: {
      mode,
      network: chain.network,
      chainId: chain.chainId,
      name: chain.name,
      rpcUrl: (env.ARC_RPC_URL ?? "").trim() || chain.rpcUrl,
      explorer: chain.explorer,
      asset: ARC_USDC,
      payTo,
      facilitatorUrl,
      usesCircle,
      hasSellerKey,
      hasApiKey: !!(env.ARC_CIRCLE_API_KEY ?? "").trim(),
    },
  };
}

// Config or undefined; logs (once, without secrets) why a requested Arc setup stays off.
export function arcConfig(env: Record<string, string | undefined> = process.env): ArcConfig | undefined {
  const r = readArcConfig(env);
  if (r.error) console.error(`Arc payments stay off: ${r.error}`);
  return r.config;
}

// The x402 "exact" payment option for one paid route, in the same shape as
// the Base and Celo options (price.asset + amount in 6-decimal units).
export function arcAccept(arc: ArcConfig, amount: string) {
  return {
    scheme: "exact",
    network: arc.network,
    payTo: arc.payTo,
    price: { asset: arc.asset, amount, extra: { name: ARC_USDC_DOMAIN.name, version: ARC_USDC_DOMAIN.version } },
  };
}

// Circle Facilitator Service seller proof (EIP-712, purpose-bound, 5 minutes).
export const SELLER_PROOF_DOMAIN_NAME = "Circle Facilitator Seller Request";
export const SELLER_PROOF_TYPES = {
  SellerRequest: [
    { name: "purpose", type: "string" },
    { name: "method", type: "string" },
    { name: "bodyHash", type: "bytes32" },
    { name: "network", type: "string" },
    { name: "payTo", type: "address" },
    { name: "nonce", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
  ],
} as const;

export async function circleSellerProof(
  args: { key: Hex; network: string; chainId: number; payTo: Address; purpose: "verify" | "settle" | "status"; method: string; body: string },
  now = Math.floor(Date.now() / 1000),
  nonceBytes: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
): Promise<string> {
  const account = privateKeyToAccount(args.key);
  const nonce = `0x${Buffer.from(nonceBytes).toString("hex")}` as Hex;
  const issuedAt = now;
  const expiresAt = now + 300;
  const signature = await account.signTypedData({
    domain: { name: SELLER_PROOF_DOMAIN_NAME, version: "1", chainId: args.chainId },
    types: SELLER_PROOF_TYPES,
    primaryType: "SellerRequest",
    message: {
      purpose: args.purpose,
      method: args.method.toUpperCase(),
      bodyHash: keccak256(toBytes(args.body)),
      network: args.network,
      payTo: args.payTo,
      nonce,
      issuedAt: BigInt(issuedAt),
      expiresAt: BigInt(expiresAt),
    },
  });
  const envelope = { version: 1, signature, network: args.network, payTo: args.payTo, nonce, issuedAt, expiresAt };
  return Buffer.from(JSON.stringify(envelope)).toString("base64url");
}

const jsonSafe = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

// Facilitator client for Arc. Same request body as @x402/core's
// HTTPFacilitatorClient ({x402Version, paymentPayload, paymentRequirements});
// adds the per-request seller proof (Circle) and the optional API key.
// getSupported only reports Arc kinds, so a routing facilitator never sends
// Base or Celo payments here.
export function createArcFacilitator(
  arc: ArcConfig,
  env: Record<string, string | undefined> = process.env,
  deps: { fetch?: typeof fetch; timeoutMs?: number } = {},
): FacilitatorClient {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 30_000;
  const key = (env.ARC_SELLER_PRIVATE_KEY ?? "").trim() as Hex;
  const apiKey = (env.ARC_CIRCLE_API_KEY ?? "").trim();
  const post = async (purpose: "verify" | "settle", paymentPayload: any, paymentRequirements: any) => {
    const body = JSON.stringify({ x402Version: paymentPayload?.x402Version ?? 2, paymentPayload: jsonSafe(paymentPayload), paymentRequirements: jsonSafe(paymentRequirements) });
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    if (arc.usesCircle) headers["facilitator-seller-proof"] = await circleSellerProof({ key, network: arc.network, chainId: arc.chainId, payTo: arc.payTo, purpose, method: "POST", body });
    const res = await doFetch(`${arc.facilitatorUrl}/${purpose}`, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Arc facilitator ${purpose} failed (${res.status})`);
    }
    if (purpose === "verify" && typeof data?.isValid === "boolean") return data;
    if (purpose === "settle" && typeof data?.success === "boolean") {
      // Pending is not settled: never serve paid data on it (Circle docs).
      if (data.success !== true && !data.errorReason) data.errorReason = "settlement_failed";
      return data;
    }
    throw new Error(`Arc facilitator ${purpose} failed (${res.status})`);
  };
  return {
    async getSupported() {
      const res = await doFetch(`${arc.facilitatorUrl}/supported`, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`Arc facilitator supported failed (${res.status})`);
      const data: any = await res.json();
      const kinds = (data?.kinds ?? []).filter((k: any) => k?.network === arc.network && k?.scheme === "exact" && Number(k?.x402Version ?? 2) === 2);
      return { kinds, extensions: [], signers: {} } as any;
    },
    verify: (payload: any, req: any) => post("verify", payload, req),
    settle: (payload: any, req: any) => post("settle", payload, req),
  } as FacilitatorClient;
}

// Public description for /health, / and docs. No key material.
export function arcPublicInfo(arc: ArcConfig | undefined) {
  if (!arc) return { enabled: false, plannedNetworks: [ARC_CHAINS.testnet.network, ARC_CHAINS.mainnet.network], docs: "docs/ARC.md" };
  return { enabled: true, mode: arc.mode, network: arc.network, asset: arc.asset, payTo: arc.payTo, explorer: arc.explorer, facilitator: arc.usesCircle ? "Circle Facilitator Service" : arc.facilitatorUrl };
}
