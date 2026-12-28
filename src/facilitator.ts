// Facilitator clients: Celo (metering API key) and, behind BASE_PAYMENTS,
// Base via the Coinbase CDP x402 facilitator (CDP API key JWT auth).
// A routing client sends each payment to the facilitator for its network,
// so a CDP outage can never block Celo payments and vice versa.
import { createPrivateKey, randomBytes, sign as cryptoSign } from "node:crypto";
import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import { BASE_FACILITATOR_URL, BASE_NETWORK, FACILITATOR_URL } from "./config.js";

export const facilitator = new HTTPFacilitatorClient({
  url: FACILITATOR_URL,
  createAuthHeaders: async () => {
    const h = { "X-API-Key": process.env.X402_API_KEY! };
    return { verify: h, settle: h, supported: h };
  },
});

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

// One CDP JWT scoped to a single method + path, per CDP auth docs:
// header {alg, typ, kid, nonce}, claims {sub, iss: "cdp", aud, nbf, exp,
// uris: ["METHOD host/path"]}. Supports Ed25519 secrets (base64, 64 bytes:
// 32-byte seed + 32-byte public key) and EC P-256 PEM secrets (ES256).
export function cdpJwt(apiKeyId: string, apiKeySecret: string, method: string, path: string, now = Math.floor(Date.now() / 1000)): string {
  const claims = {
    sub: apiKeyId,
    iss: "cdp",
    aud: ["cdp_service"],
    nbf: now,
    exp: now + 120,
    uris: [`${method} api.cdp.coinbase.com${path}`],
  };
  const secret = apiKeySecret.includes("\\n") ? apiKeySecret.replace(/\\n/g, "\n") : apiKeySecret;
  const isPem = secret.includes("BEGIN");
  const header = { alg: isPem ? "ES256" : "EdDSA", typ: "JWT", kid: apiKeyId, nonce: randomBytes(16).toString("hex") };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  let signature: Buffer;
  if (isPem) {
    signature = cryptoSign("sha256", Buffer.from(input), { key: createPrivateKey(secret), dsaEncoding: "ieee-p1363" });
  } else {
    const raw = Buffer.from(secret, "base64");
    if (raw.length !== 64 && raw.length !== 32) throw new Error("CDP API key secret must be a PEM EC key or base64 Ed25519 key");
    // PKCS8 DER prefix for an Ed25519 private key wrapping the 32-byte seed.
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), raw.subarray(0, 32)]);
    signature = cryptoSign(null, Buffer.from(input), createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
  }
  return `${input}.${b64url(signature)}`;
}

export function cdpAuthHeaders(apiKeyId: string, apiKeySecret: string) {
  const make = async (method: string, path: string) => ({
    Authorization: `Bearer ${cdpJwt(apiKeyId, apiKeySecret, method, path)}`,
  });
  return async () => ({
    verify: await make("POST", "/platform/v2/x402/verify"),
    settle: await make("POST", "/platform/v2/x402/settle"),
    supported: await make("GET", "/platform/v2/x402/supported"),
  });
}

// Null when CDP credentials are not configured: Base payments then stay
// unlisted instead of being advertised without a way to settle them.
export function createBaseFacilitator(env: NodeJS.ProcessEnv = process.env): FacilitatorClient | null {
  const id = env.CDP_API_KEY_ID?.trim();
  const secret = env.CDP_API_KEY_SECRET?.trim();
  if (!id || !secret) return null;
  // Validate the secret parses now, so a present-but-invalid credential
  // never advertises Base payments that cannot settle.
  try {
    cdpJwt(id, secret, "GET", "/platform/v2/x402/supported");
  } catch {
    console.error("BASE_PAYMENTS on but CDP credentials do not parse; Base payments stay unlisted");
    return null;
  }
  return new HTTPFacilitatorClient({ url: BASE_FACILITATOR_URL, createAuthHeaders: cdpAuthHeaders(id, secret) });
}

// Routes verify/settle by the payment requirement's network. getSupported
// merges the facilitators and tolerates any one being down, so the surviving
// networks keep selling. `extra` adds facilitators that own one network each
// (Arc, src/arc.ts); only their own network's kinds are taken from them.
// `base` may be null when only an extra network is on.
export function routingFacilitator(celo: FacilitatorClient, base: FacilitatorClient | null, extra: { network: string; client: FacilitatorClient }[] = []): FacilitatorClient {
  const pick = (req: any) => {
    const x = extra.find((e) => e.network === req?.network);
    if (x) return x.client;
    return req?.network === BASE_NETWORK && base ? base : celo;
  };
  const sources: { client: FacilitatorClient; only?: string }[] = [{ client: celo }, ...(base ? [{ client: base }] : []), ...extra.map((e) => ({ client: e.client, only: e.network }))];
  return {
    async getSupported() {
      const settled = await Promise.allSettled(sources.map((s) => s.client.getSupported()));
      if (settled.every((r) => r.status === "rejected")) throw (settled[0] as PromiseRejectedResult).reason;
      // Only kinds from facilitators that actually answered: a down CDP
      // drops Base from the 402 instead of advertising unsettleable
      // payments, while Celo keeps working.
      const ok = settled.flatMap((r, i) => (r.status === "fulfilled" ? [{ v: r.value as any, only: sources[i].only }] : []));
      const kinds = ok
        .flatMap(({ v, only }) => (v.kinds ?? []).filter((k: any) => !only || k.network === only))
        .filter((k: any, i: number, all: any[]) => all.findIndex((x) => x.scheme === k.scheme && x.network === k.network && x.x402Version === k.x402Version) === i);
      return {
        kinds,
        extensions: [...new Set(ok.flatMap(({ v }) => v.extensions ?? []))],
        signers: Object.assign({}, ...ok.map(({ v }) => v.signers ?? {})),
      } as any;
    },
    verify: (payload: any, req: any) => pick(req).verify(payload, req),
    settle: (payload: any, req: any) => pick(req).settle(payload, req),
  } as FacilitatorClient;
}
