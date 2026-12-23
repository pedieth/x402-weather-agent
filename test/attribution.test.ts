// Per-directory attribution (src/attribution.ts, GET /stats/sources) and the
// Glama connector claim file (GET /.well-known/glama.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";
setTestEnv("mainnet");
const U = await import("../src/usage.js");
const A = await import("../src/attribution.js");
const { createApp, glamaConnectorClaim } = await import("../src/app.js");
const { MCP_TOOLS } = await import("../src/discovery.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

function setup(usage = new U.UsageStats()) {
  const app = createApp({
    facilitator: mockFacilitator("eip155:42220").facilitator,
    usage,
    briefing: async (city: string) => ({ city, unit: "C", currentTemp: 10 }),
    weather: async (q: any) => ({ city: q.city }) as any,
    settlement: async () => ({ report: {}, sources: [], disclaimer: "d" }) as any,
    settlementAll: async () => ({ markets: [] }) as any,
    settlementCityList: async () => ({ cities: [] }) as any,
    settlementHistory: async () => ({ dates: [] }),
  });
  const mcp = async (body: any, path = "/mcp", headers: Record<string, string> = {}): Promise<any> =>
    (await app.request(`https://example.com${path}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9", ...headers }, body: JSON.stringify(body) })).json();
  return { app, usage, mcp };
}
const init = (name = "claude-ai") => ({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1" } } });

test("refTag: known tags, synonyms, unknown -> _other, absent -> direct", () => {
  assert.equal(A.refTag("glama"), "glama");
  assert.equal(A.refTag(" GLAMA "), "glama");
  assert.equal(A.refTag("themcpindex"), "mcpindex");
  assert.equal(A.refTag("mcp.directory"), "mcpdirectory");
  assert.equal(A.refTag("<script>"), "_other");
  assert.equal(A.refTag("x".repeat(500)), "_other");
  assert.equal(A.refTag(undefined), "direct");
  assert.equal(A.refTag(""), "direct");
});

test("refererTag keeps only a directory bucket, never the URL", () => {
  assert.equal(A.refererTag("https://glama.ai/mcp/connectors/io.github.pedieth/x402-weather-agent?x=1"), "glama");
  assert.equal(A.refererTag("https://www.themcpindex.com/servers/abc"), "mcpindex");
  assert.equal(A.refererTag("https://example.org/secret/path"), "_other");
  assert.equal(A.refererTag("https://x402-weather-agent.onrender.com/", "x402-weather-agent.onrender.com"), "self");
  assert.equal(A.refererTag("not a url"), undefined);
  assert.equal(A.refererTag(undefined), undefined);
});

test("uaFamily buckets User-Agents and prefers the MCP client name", () => {
  assert.equal(A.uaFamily("node", "claude-ai"), "claude");
  assert.equal(A.uaFamily("Cursor/1.2 (darwin)"), "cursor");
  assert.equal(A.uaFamily("python-httpx/0.27"), "python");
  assert.equal(A.uaFamily("GlamaBot/1.0"), "glama");
  assert.equal(A.uaFamily("Mozilla/5.0 Chrome/130"), "browser");
  assert.equal(A.uaFamily("weird-thing/1"), "other");
  assert.equal(A.uaFamily(undefined), "none");
});

test("MCP initialize and tools/call are counted by ref, UA family, client and referer; not as requests", async () => {
  const { mcp, usage } = setup();
  await mcp(init("claude-ai"), "/mcp?ref=glama", { "user-agent": "node", referer: "https://glama.ai/mcp/connectors/x" });
  await mcp(init("cursor-vscode"), "/mcp?ref=glama", { "user-agent": "Cursor/1.2" });
  await mcp(init("inspector"), "/mcp", { "user-agent": "node" });
  await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_cities", arguments: {} } }, "/mcp?ref=glama");
  await mcp({ jsonrpc: "2.0", id: 3, method: "tools/list" }, "/mcp?ref=glama");
  const s: any = await usage.stats();
  const a = s.totals.attribution;
  assert.deepEqual(a.mcpInitializeByRef, { glama: 2, direct: 1 });
  assert.deepEqual(a.mcpToolCallsByRef, { glama: 1 });
  assert.equal(a.userAgents.claude, 1);
  assert.equal(a.userAgents.cursor, 1);
  assert.equal(a.userAgents["mcp-inspector"], 1);
  assert.equal(a.clients["claude-ai"], 1);
  assert.deepEqual(a.referers, { glama: 1 });
  // The existing counters are unchanged: 3 initialize + 1 call + 1 tools/list.
  assert.equal(s.totals.requests, 5);
  assert.equal(s.totals.byRoute["mcp:initialize"], 3);
  assert.equal(Object.keys(s.totals.byRoute).some((k: string) => A.isAttributionKey(k)), false);
  assert.ok(s.days[0].attribution.mcpInitializeByRef.glama === 2);
});

test("GET /stats/sources: attribution only, tagged links, no IPs or raw headers", async () => {
  const { app, mcp } = setup();
  await mcp(init(), "/mcp?ref=open402", { "user-agent": "secret-agent/9 (contact me@example.com)", referer: "https://example.org/private/page" });
  await app.request("https://example.com/?ref=mcpindex", { headers: { accept: "text/html", referer: "https://themcpindex.com/servers/x", "x-forwarded-for": "198.51.100.7" } });
  const res = await app.request("https://example.com/stats/sources", { headers: { "x-forwarded-for": "203.0.113.9" } });
  assert.equal(res.status, 200);
  const j: any = await res.json();
  assert.deepEqual(j.totals.mcpInitializeByRef, { open402: 1 });
  assert.deepEqual(j.totals.landingVisitsByRef, { mcpindex: 1 });
  assert.equal(j.totals.referers._other, 1);
  assert.equal(j.totals.referers.mcpindex, 1);
  assert.equal(j.links.glama.mcp, "https://x402-weather-agent.onrender.com/mcp?ref=glama");
  assert.equal(j.links.smithery.web, "https://x402-weather-agent.onrender.com/?ref=smithery");
  const raw = JSON.stringify(j);
  for (const leak of ["203.0.113.9", "198.51.100.7", "secret-agent", "me@example.com", "private/page", "example.org"]) assert.equal(raw.includes(leak), false, leak);
});

test("unknown refs and many client names stay bounded (the saved file stays valid)", () => {
  const u = new U.UsageCounter(() => Date.parse("2026-12-21T12:00:00Z"), { bootId: "d".repeat(24) });
  for (let i = 0; i < 50; i++) for (const k of A.mcpAttributionKeys({ method: "initialize", ref: `spam${i}`, ua: `ua${i}`, clientName: `client-${i}` })) u.record(k);
  const live = u.live();
  const sum = U.summarize(live.totals).attribution;
  assert.deepEqual(sum.mcpInitializeByRef, { _other: 50 });
  assert.equal(Object.keys(sum.clients).length, A.MAX_CLIENT_NAMES + 1);
  assert.equal(sum.clients._other, 50 - A.MAX_CLIENT_NAMES);
  const file = U.mergeUsage(null, live, Date.parse("2026-12-21T13:00:00Z"));
  assert.ok(U.parseUsageFile(JSON.parse(JSON.stringify(file))), "merged file still parses");
});

test("attribution never breaks an MCP call with odd input", async () => {
  const { mcp } = setup();
  const r = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: { evil: true } } } }, "/mcp?ref=%00%ff", { referer: "::::" });
  assert.equal(r.result.serverInfo.name, "x402-weather-agent");
});

test("Glama connector claim: default token, GLAMA_CLAIM_TOKEN overrides with well-formed tokens only", async () => {
  assert.equal(glamaConnectorClaim(undefined), null);
  assert.equal(glamaConnectorClaim("not-a-token"), null);
  const tok = "glama_claim_" + "A".repeat(32);
  assert.deepEqual(glamaConnectorClaim(tok), { $schema: "https://glama.ai/mcp/schemas/connector.json", claim: tok });
  const tok2 = "glama_claim_" + "b".repeat(32);
  assert.deepEqual(glamaConnectorClaim(`${tok}, ${tok2}, junk`)?.claim, [tok, tok2]);
  const { app } = setup();
  const prev = process.env.GLAMA_CLAIM_TOKEN;
  delete process.env.GLAMA_CLAIM_TOKEN;
  for (const path of ["/.well-known/glama.json", "/mcp/.well-known/glama.json"]) {
    const d = await app.request(`https://example.com${path}`);
    assert.equal(d.status, 200, path);
    assert.deepEqual(await d.json(), { $schema: "https://glama.ai/mcp/schemas/connector.json", claim: "glama_claim_fqb97xI8s6hyG_9pgd5g6Pq7K9ido-qo" });
  }
  process.env.GLAMA_CLAIM_TOKEN = "junk";
  assert.equal(((await (await app.request("https://example.com/.well-known/glama.json")).json()) as any).claim, "glama_claim_fqb97xI8s6hyG_9pgd5g6Pq7K9ido-qo");
  process.env.GLAMA_CLAIM_TOKEN = tok;
  const res = await app.request("https://example.com/.well-known/glama.json");
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as any).claim, tok);
  assert.equal(((await (await app.request("https://example.com/mcp/.well-known/glama.json")).json()) as any).claim, tok);
  if (prev === undefined) delete process.env.GLAMA_CLAIM_TOKEN;
  else process.env.GLAMA_CLAIM_TOKEN = prev;
});

test("free MCP tools carry read-only annotations; aliases say they are deprecated", () => {
  for (const t of MCP_TOOLS as any[]) {
    assert.equal(t.annotations?.readOnlyHint, true, t.name);
    assert.equal(t.annotations?.destructiveHint, false, t.name);
    assert.ok(typeof t.title === "string" && t.title.length > 0, t.name);
  }
  for (const old of ["list-cities", "sample-briefing", "payment-info"]) {
    const t = (MCP_TOOLS as any[]).find((x) => x.name === old);
    assert.match(t.description, /^Deprecated alias of [a-z_]+/);
  }
});

test("Agent Tools claim file: default token as text, AGENT_TOOLS_VERIFY overrides when well-formed", async () => {
  const { app } = setup();
  const prev = process.env.AGENT_TOOLS_VERIFY;
  delete process.env.AGENT_TOOLS_VERIFY;
  const d = await app.request("https://example.com/.well-known/agent-tools-verify.txt");
  assert.equal(d.status, 200);
  assert.match(d.headers.get("content-type") ?? "", /text\/plain/);
  assert.equal(await d.text(), "atc_rsX-8ugEfyfoqF4W6DK9dJjznSVAfZYM");
  process.env.AGENT_TOOLS_VERIFY = "bad token with spaces";
  assert.equal(await (await app.request("https://example.com/.well-known/agent-tools-verify.txt")).text(), "atc_rsX-8ugEfyfoqF4W6DK9dJjznSVAfZYM");
  process.env.AGENT_TOOLS_VERIFY = "atc_abc123DEF456";
  const res = await app.request("https://example.com/.well-known/agent-tools-verify.txt");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "atc_abc123DEF456");
  if (prev === undefined) delete process.env.AGENT_TOOLS_VERIFY;
  else process.env.AGENT_TOOLS_VERIFY = prev;
});
