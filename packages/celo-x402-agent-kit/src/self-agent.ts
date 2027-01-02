// Self Agent ID (https://docs.self.xyz/docs/agent-id/overview): optional
// proof-of-human for calling agents.
//
// A calling agent signs each request with its Self-registered key
// (x-self-agent-signature / -timestamp / -address headers). The verifier
// recovers the signer and reads the Self registry on Celo: the agent is
// verified when it has a human proof and the proof is fresh. Nothing is sent
// to Self; the check is an on-chain read.
//
// This module never makes Self mandatory. A request without the headers is
// an ordinary request. A request whose headers fail is treated as unverified
// (or rejected with 401 when `required`). Use the result to give verified
// agents more: here, a higher free quota.
//
// The SDK (@selfxyz/agent-sdk, BUSL-1.1) is an optional peer dependency,
// loaded on first use. Without it, verification reports "sdk not installed"
// and every caller stays unverified.

export type SelfNetwork = "mainnet" | "testnet";

export const SELF_REGISTRY: Record<SelfNetwork, { chainId: number; address: string }> = {
  mainnet: { chainId: 42220, address: "0xaC3DF9ABf80d0F5c020C06B04Cced27763355944" },
  testnet: { chainId: 11142220, address: "0x043DaCac8b0771DD5b444bCC88f2f8BBDBEdd379" },
};

export const SELF_HEADERS = {
  signature: "x-self-agent-signature",
  timestamp: "x-self-agent-timestamp",
  address: "x-self-agent-address",
  keytype: "x-self-agent-keytype",
  key: "x-self-agent-key",
} as const;

export type SelfVerification =
  | { verified: true; agentId: string; agentAddress: string; nullifier: string; agentCount: string }
  | { verified: false; reason: string; status?: 401 | 429 | 500 | 503 };

export interface SelfVerifyRequest {
  method: string;
  pathWithQuery: string;
  body: string;
  header: (name: string) => string | undefined | null;
}

export interface SelfVerifier {
  readonly network: SelfNetwork;
  readonly available: () => Promise<boolean>;
  verify(req: SelfVerifyRequest): Promise<SelfVerification>;
}

export interface SelfVerifierOptions {
  network?: SelfNetwork;
  // Agents per human the verifier accepts; 0 = no cap (group by nullifier).
  sybilLimit?: number;
  maxAgeMs?: number;
  rpcUrl?: string;
  // The SDK module, injected for tests. Default: import("@selfxyz/agent-sdk").
  sdk?: { SelfAgentVerifier: { fromConfig(cfg: any): { verify(p: any): Promise<any> } } } | null;
}

export function hasSelfHeaders(header: (name: string) => string | undefined | null): boolean {
  return !!(header(SELF_HEADERS.signature) && header(SELF_HEADERS.timestamp));
}

async function loadSdk(): Promise<SelfVerifierOptions["sdk"]> {
  try {
    const name = "@selfxyz/agent-sdk";
    return (await import(name)) as any;
  } catch {
    return null;
  }
}

export function createSelfVerifier(opts: SelfVerifierOptions = {}): SelfVerifier {
  const network = opts.network ?? "mainnet";
  let inner: Promise<{ verify(p: any): Promise<any> } | null> | null = null;
  const get = () =>
    (inner ??= (async () => {
      const sdk = opts.sdk === undefined ? await loadSdk() : opts.sdk;
      if (!sdk?.SelfAgentVerifier) return null;
      return sdk.SelfAgentVerifier.fromConfig({
        network,
        sybilLimit: opts.sybilLimit ?? 0,
        replayProtection: true,
        ...(opts.maxAgeMs ? { maxAgeMs: opts.maxAgeMs } : {}),
        ...(opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : {}),
      });
    })());
  return {
    network,
    available: async () => !!(await get()),
    async verify(req) {
      if (!hasSelfHeaders(req.header)) return { verified: false, reason: "no Self Agent ID headers" };
      const v = await get();
      if (!v) return { verified: false, reason: "Self Agent ID verification is not installed on this server (@selfxyz/agent-sdk)", status: 503 };
      let r: any;
      try {
        r = await v.verify({
          signature: req.header(SELF_HEADERS.signature) ?? "",
          timestamp: req.header(SELF_HEADERS.timestamp) ?? "",
          method: req.method.toUpperCase(),
          url: req.pathWithQuery,
          body: req.body,
          keytype: req.header(SELF_HEADERS.keytype) ?? undefined,
          agentKey: req.header(SELF_HEADERS.key) ?? undefined,
        });
      } catch {
        // The SDK throws when the chain cannot be read.
        return { verified: false, reason: "Agent verification unavailable, try again later", status: 503 };
      }
      if (!r?.valid) return { verified: false, reason: String(r?.error ?? "not verified"), status: r?.retryAfterMs ? 429 : 401 };
      return { verified: true, agentId: String(r.agentId), agentAddress: String(r.agentAddress), nullifier: String(r.nullifier), agentCount: String(r.agentCount ?? "") };
    },
  };
}

// Free calls per day for a caller: the verified quota for Self-verified
// agents, the base quota for everyone else.
export function freeQuotaFor(v: SelfVerification | null | undefined, quotas: { base: number; verified: number }): number {
  return v?.verified ? quotas.verified : quotas.base;
}

// Rate-limit / quota key: one human behind many agents shares one key.
export function quotaKey(v: SelfVerification | null | undefined, fallback: string): string {
  return v?.verified ? `self:${v.nullifier}` : fallback;
}

// Hono-compatible middleware. Sets c.set("selfAgent", SelfVerification) for
// every request that carried Self headers; never blocks unless `required`.
export function selfAgentMiddleware(verifier: SelfVerifier, opts: { required?: boolean } = {}) {
  return async (c: any, next: () => Promise<void>) => {
    const header = (n: string) => c.req.header(n);
    if (!hasSelfHeaders(header)) {
      if (opts.required) return c.json({ error: "Missing agent authentication headers" }, 401);
      return next();
    }
    const url = new URL(c.req.url);
    // HonoRequest caches the body, so the route can still read it afterwards.
    const body = ["GET", "HEAD"].includes(c.req.method) ? "" : await c.req.text();
    const result = await verifier.verify({ method: c.req.method, pathWithQuery: url.pathname + url.search, body, header });
    c.set("selfAgent", result);
    if (result.verified) c.header("x-self-agent-verified", `agentId=${result.agentId}`);
    else if (opts.required) return c.json({ error: result.reason }, result.status ?? 401);
    return next();
  };
}

// Headers for an outgoing request signed as a Self agent (ECDSA key).
export async function selfSignedHeaders(privateKey: string, method: string, url: string, body?: string, network: SelfNetwork = "mainnet"): Promise<Record<string, string>> {
  const sdk: any = await loadSdk();
  if (!sdk?.SelfAgent) throw new Error("@selfxyz/agent-sdk is not installed");
  const agent = new sdk.SelfAgent({ privateKey, network });
  return agent.signRequest(method, url, body);
}

// The public API page for a registered agent.
export function selfAgentInfoUrl(agentId: number | string, network: SelfNetwork = "mainnet"): string {
  return `https://agent-api.self.xyz/api/agent/info/${SELF_REGISTRY[network].chainId}/${agentId}`;
}
