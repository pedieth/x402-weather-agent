// Optional Self Agent ID on /mcp: a verified calling agent gets the higher free
// quota (counted per human), an unsigned or failing caller is served exactly
// as before. Fake Self SDK, mock facilitator, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";

setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { selfAgentConfig, selfAgentPublic } = await import("../src/self-agent.js");
const { createSelfVerifier } = await import("../src/kit.js");
const { registrationFile } = await import("../src/registration.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const fakeBriefing = async (city: string) => ({ city, unit: "C", generatedAt: new Date().toISOString(), currentTemp: 8 });

function setup(result: any, cfg = selfAgentConfig({}, 2)) {
  const calls: any[] = [];
  const verifier = createSelfVerifier({ network: "testnet", sdk: { SelfAgentVerifier: { fromConfig: () => ({ verify: async (p: any) => (calls.push(p), result) }) } } });
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing, mcpFreeDailyLimit: 2, selfAgent: { verifier, config: cfg } });
  const call = async (headers: Record<string, string> = {}, ip = "198.51.100.9") => {
    const res = await app.request("http://localhost/mcp?ref=t", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_weather_briefing", arguments: { city: "Tokyo" } } }),
    });
    return { res, body: (await res.json()) as any };
  };
  return { call, calls };
}

const SIGNED = { "x-self-agent-signature": "0xsig", "x-self-agent-timestamp": String(Date.now()), "x-self-agent-address": "0xabc" };

test("config: on by default, network follows the chain, verified quota 10x the base", () => {
  const c = selfAgentConfig({}, 50);
  assert.equal(c.enabled, true);
  assert.equal(c.network, "mainnet");
  assert.equal(c.verifiedFreeDailyLimit, 500);
  assert.equal(c.verifiedRatePerMinute, 300);
  assert.equal(selfAgentConfig({ SELF_AGENT_VERIFY: "off" }).enabled, false);
  assert.equal(selfAgentConfig({ SELF_AGENT_NETWORK: "testnet", SELF_VERIFIED_FREE_DAILY_LIMIT: "1000" }, 50).verifiedFreeDailyLimit, 1000);
  assert.equal(selfAgentConfig({}, 0).verifiedFreeDailyLimit, 0, "free tier off stays off");
  assert.equal(selfAgentPublic(c, 50).freeMcpCallsPerDay.selfVerified, 500);
});

test("unsigned callers keep the default free quota and never touch the verifier", async () => {
  const { call, calls } = setup({ valid: true, agentId: 5n, agentAddress: "0xabc", nullifier: 7n, agentCount: 1n });
  const a = JSON.parse((await call()).body.result.content[0].text);
  assert.equal(a.freeTier.dailyLimit, 2);
  assert.equal(a.freeTier.selfAgentVerified, undefined);
  assert.equal(calls.length, 0);
});

test("a Self-verified agent gets the higher quota, counted per human, with a response header", async () => {
  const cfg = { ...selfAgentConfig({}, 2), verifiedFreeDailyLimit: 20 };
  const { call, calls } = setup({ valid: true, agentId: 5n, agentAddress: "0xabc", nullifier: 7n, agentCount: 1n }, cfg);
  const first = await call(SIGNED);
  assert.equal(first.res.headers.get("x-self-agent"), "verified; agentId=5");
  const j = JSON.parse(first.body.result.content[0].text);
  assert.equal(j.freeTier.dailyLimit, 20);
  assert.equal(j.freeTier.remainingToday, 19);
  assert.equal(j.freeTier.selfAgentVerified, true);
  assert.equal(calls[0].url, "/mcp?ref=t");
  assert.match(calls[0].body, /get_weather_briefing/, "the raw body is what was verified");
  // Same human from another IP: same budget.
  const second = JSON.parse((await call(SIGNED, "203.0.113.50")).body.result.content[0].text);
  assert.equal(second.freeTier.remainingToday, 18);
});

test("a failing signature is served as an ordinary caller, not blocked", async () => {
  const { call } = setup({ valid: false, error: "Agent not verified on-chain" });
  const r = await call(SIGNED);
  assert.equal(r.res.status, 200);
  assert.match(r.res.headers.get("x-self-agent")!, /^unverified; Agent not verified on-chain/);
  assert.equal(JSON.parse(r.body.result.content[0].text).freeTier.dailyLimit, 2);
});

test("registration declares Self Agent ID only once SELF_AGENT_ID is set", () => {
  const plain: any = registrationFile("https://x");
  assert.ok(!plain.services.some((s: any) => s.name === "Self Agent ID"));
  assert.deepEqual(plain.supportedTrust, ["reputation"]);
  const withSelf: any = registrationFile("https://x", { SELF_AGENT_ID: "12" } as any);
  const svc = withSelf.services.find((s: any) => s.name === "Self Agent ID");
  assert.equal(svc.endpoint, "https://agent-api.self.xyz/api/agent/info/42220/12");
  assert.deepEqual(withSelf.supportedTrust, ["reputation", "proof-of-human"]);
  assert.equal(withSelf.x402Support, true);
});

test("scripts/register-self-agent.ts: dry run by default, prints both networks, mainnet guarded", async () => {
  const { parseArgs, dryRunText } = await import("../scripts/register-self-agent.js");
  assert.deepEqual(parseArgs([]), { network: undefined, create: false, wait: false, confirmMainnet: false, mode: "wallet-free", human: undefined });
  const a = parseArgs(["--network", "mainnet", "--create", "--mode", "linked", "--human", "0xabc"]);
  assert.equal(a.network, "mainnet");
  assert.equal(a.confirmMainnet, false);
  assert.equal(a.mode, "linked");
  const txt = dryRunText();
  assert.match(txt, /nothing was sent/);
  assert.match(txt, /eip155:11142220:0x043DaCac8b0771DD5b444bCC88f2f8BBDBEdd379/);
  assert.match(txt, /eip155:42220:0xaC3DF9ABf80d0F5c020C06B04Cced27763355944/);
  assert.match(txt, /--network mainnet --create --confirm-mainnet/);
  assert.match(txt, /self-agent register open --session \.self\/session-testnet\.json/);
});
