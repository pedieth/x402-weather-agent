// Self Agent ID verifier (fake SDK), the Hono middleware, and kit hygiene:
// no weather-specific code, the example stays small.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Hono } from "hono";
import { createSelfVerifier, selfAgentMiddleware, hasSelfHeaders, freeQuotaFor, quotaKey, selfAgentInfoUrl, SELF_REGISTRY } from "../src/index.js";

function fakeSdk(result: any | (() => any)) {
  const calls: any[] = [];
  const configs: any[] = [];
  return {
    calls,
    configs,
    sdk: {
      SelfAgentVerifier: {
        fromConfig(cfg: any) {
          configs.push(cfg);
          return { verify: async (p: any) => (calls.push(p), typeof result === "function" ? result() : result) };
        },
      },
    },
  };
}

const headers: Record<string, string> = { "x-self-agent-signature": "0xsig", "x-self-agent-timestamp": "1800000000000", "x-self-agent-address": "0xabc" };
const header = (h: Record<string, string>) => (n: string) => h[n.toLowerCase()];

test("verifier: no headers is not an error, just unverified, and never calls the SDK", async () => {
  const f = fakeSdk({ valid: true });
  const v = createSelfVerifier({ network: "testnet", sdk: f.sdk });
  const r = await v.verify({ method: "POST", pathWithQuery: "/mcp", body: "{}", header: header({}) });
  assert.deepEqual(r, { verified: false, reason: "no Self Agent ID headers" });
  assert.equal(f.calls.length, 0);
  assert.equal(hasSelfHeaders(header(headers)), true);
});

test("verifier: passes method, path, raw body and headers; maps a valid result", async () => {
  const f = fakeSdk({ valid: true, agentId: 5n, agentAddress: "0xabc", nullifier: 77n, agentCount: 1n });
  const v = createSelfVerifier({ network: "testnet", sdk: f.sdk });
  const r = await v.verify({ method: "post", pathWithQuery: "/mcp?ref=x", body: '{"a":1}', header: header(headers) });
  assert.deepEqual(r, { verified: true, agentId: "5", agentAddress: "0xabc", nullifier: "77", agentCount: "1" });
  assert.deepEqual(f.calls[0], { signature: "0xsig", timestamp: "1800000000000", method: "POST", url: "/mcp?ref=x", body: '{"a":1}', keytype: undefined, agentKey: undefined });
  assert.equal(f.configs[0].network, "testnet");
  assert.equal(f.configs[0].sybilLimit, 0);
  assert.equal(await v.available(), true);
});

test("verifier: invalid, rate limited, chain down, SDK missing", async () => {
  const bad = await createSelfVerifier({ sdk: fakeSdk({ valid: false, error: "Agent not verified on-chain" }).sdk }).verify({ method: "GET", pathWithQuery: "/", body: "", header: header(headers) });
  assert.deepEqual(bad, { verified: false, reason: "Agent not verified on-chain", status: 401 });
  const rl = await createSelfVerifier({ sdk: fakeSdk({ valid: false, error: "Rate limit exceeded", retryAfterMs: 10 }).sdk }).verify({ method: "GET", pathWithQuery: "/", body: "", header: header(headers) });
  assert.equal((rl as any).status, 429);
  const down = await createSelfVerifier({ sdk: fakeSdk(() => { throw new Error("rpc"); }).sdk }).verify({ method: "GET", pathWithQuery: "/", body: "", header: header(headers) });
  assert.equal((down as any).status, 503);
  const none = createSelfVerifier({ sdk: null });
  assert.equal(await none.available(), false);
  assert.match((await none.verify({ method: "GET", pathWithQuery: "/", body: "", header: header(headers) }) as any).reason, /not installed/);
});

test("middleware: optional by default, 401 when required; the route can still read the body", async () => {
  const f = fakeSdk({ valid: true, agentId: 9n, agentAddress: "0xabc", nullifier: 1n, agentCount: 1n });
  const v = createSelfVerifier({ sdk: f.sdk });
  const app = new Hono();
  app.use("/open", selfAgentMiddleware(v));
  app.use("/closed", selfAgentMiddleware(v, { required: true }));
  const handler = async (c: any) => c.json({ body: await c.req.json(), agent: c.get("selfAgent") ?? null });
  app.post("/open", handler);
  app.post("/closed", handler);
  const plain = await app.request("/open", { method: "POST", body: '{"x":1}' });
  assert.deepEqual(await plain.json(), { body: { x: 1 }, agent: null });
  assert.equal((await app.request("/closed", { method: "POST", body: "{}" })).status, 401);
  const signed = await app.request("/closed?q=1", { method: "POST", body: '{"x":2}', headers });
  assert.equal(signed.status, 200);
  assert.equal(signed.headers.get("x-self-agent-verified"), "agentId=9");
  const j: any = await signed.json();
  assert.deepEqual(j.body, { x: 2 });
  assert.equal(j.agent.verified, true);
  assert.equal(f.calls.at(-1).url, "/closed?q=1");
  assert.equal(f.calls.at(-1).body, '{"x":2}');
});

test("quota helpers and registry constants", () => {
  const ok = { verified: true as const, agentId: "1", agentAddress: "0x", nullifier: "42", agentCount: "1" };
  assert.equal(freeQuotaFor(ok, { base: 50, verified: 500 }), 500);
  assert.equal(freeQuotaFor({ verified: false, reason: "x" }, { base: 50, verified: 500 }), 50);
  assert.equal(quotaKey(ok, "1.2.3.4"), "self:42");
  assert.equal(quotaKey(null, "1.2.3.4"), "1.2.3.4");
  assert.equal(SELF_REGISTRY.mainnet.chainId, 42220);
  assert.equal(selfAgentInfoUrl(5, "testnet"), "https://agent-api.self.xyz/api/agent/info/11142220/5");
});

test("the kit has no weather-specific code, and the example stays under ~100 lines", () => {
  const dir = new URL("../src/", import.meta.url);
  for (const f of readdirSync(dir)) {
    const src = readFileSync(new URL(f, dir), "utf8");
    assert.doesNotMatch(src, /weather|briefing|polymarket|metar|forecast|temperature/i, `${f} mentions weather-specific terms`);
  }
  const ex = readFileSync(new URL("../examples/quote-agent.ts", import.meta.url), "utf8");
  assert.ok(ex.split("\n").length <= 100, "example under 100 lines");
  assert.doesNotMatch(ex, /weather/i);
});

test("with @selfxyz/agent-sdk installed: the verifier loads and outgoing requests can be signed (offline)", async (t) => {
  let installed = true;
  try {
    await import("@selfxyz/agent-sdk" as string);
  } catch {
    installed = false;
  }
  if (!installed) return t.skip("@selfxyz/agent-sdk not installed");
  const { selfSignedHeaders } = await import("../src/index.js");
  assert.equal(await createSelfVerifier({ network: "testnet" }).available(), true);
  const h = await selfSignedHeaders("0x" + "22".repeat(32), "POST", "https://agent.example/mcp", "{}", "testnet");
  assert.match(h["x-self-agent-signature"], /^0x[0-9a-f]+$/i);
  assert.ok(Number(h["x-self-agent-timestamp"]) > 0);
});
