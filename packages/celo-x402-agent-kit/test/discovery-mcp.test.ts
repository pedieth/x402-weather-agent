// Discovery files, paid MCP tool helper, delivery checks, MiniPay fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData, erc20Abi, encodeEventTopics, encodeAbiParameters, getAddress, type Address } from "viem";
import {
  erc8004Registration, validateRegistration, a2aAgentCard, x402Manifest, llmsTxt, openApiDocument, discoveryFiles,
  REGISTRATION_PATH, AGENT_CARD_PATH, X402_MANIFEST_PATH, LLMS_PATH, OPENAPI_PATH,
  FreeQuota, createPaidTool, paymentRequired, paymentRequiredResult, toolRequirements, MCP_PAYMENT_META_KEY,
  checkJsonShape, checkJsonRpcBlockNumber, DeliveryLog,
  verifyPlainTransfer, RedeemedStore, withFallback, type ChainReader,
  celoAccepts, CELO_NETWORKS, type AgentSpec,
} from "../src/index.js";

const PAY_TO = "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51";
const spec: AgentSpec = {
  name: "Quote Agent",
  description: "Sells quotes.",
  origin: "https://quotes.example/",
  version: "0.1.0",
  image: "https://quotes.example/logo.png",
  sourceUrl: "https://github.com/example/quotes",
  mcp: { path: "/mcp", version: "2025-06-18" },
  erc8004: { agentId: 42, chainId: 42220, registry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" },
  paid: [{ method: "GET", path: "/quote", summary: "A quote", priceUsd: "0.001", accepts: celoAccepts({ chain: "mainnet", payTo: PAY_TO, amount: 1000n }), query: [{ name: "topic", example: "code" }] }],
  free: [{ path: "/health", summary: "Health" }],
};

test("ERC-8004 registration: x402Support true, services in order, registrations, valid", () => {
  const r = erc8004Registration(spec);
  assert.equal(r.x402Support, true);
  assert.equal(r.active, true);
  assert.deepEqual(r.services.map((s) => s.name), ["web", "MCP", "A2A", "source"]);
  assert.equal(r.services[0].endpoint, "https://quotes.example", "trailing slash trimmed");
  assert.deepEqual(r.registrations, [{ agentId: 42, agentRegistry: "eip155:42220:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" }]);
  assert.deepEqual(validateRegistration(r, { agentId: 42, registry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" }), []);
  assert.ok(validateRegistration({ ...r, x402Support: false }).some((p) => /x402Support/.test(p)));
  assert.ok(validateRegistration(r, { agentId: 7 }).some((p) => /agent 7/.test(p)));
  assert.ok(validateRegistration({ ...r, image: "http://x" }).some((p) => /https/.test(p)));
});

test("A2A card, x402 manifest, llms.txt, OpenAPI", () => {
  const card = a2aAgentCard(spec);
  assert.equal(card.protocolVersion, "0.3.0");
  assert.match(card.skills[0].name, /\$0\.001/);
  const m = x402Manifest(spec);
  assert.equal(m.x402Version, 2);
  assert.equal(m.resources[0].resource, "https://quotes.example/quote");
  assert.equal(m.resources[0].accepts.length, 2);
  assert.equal(m.resources[0].accepts[0].amount, "1000");
  assert.deepEqual(m.networks, ["eip155:42220"]);
  const txt = llmsTxt(spec);
  assert.match(txt, /^# Quote Agent/);
  assert.match(txt, /\[A quote\]\(https:\/\/quotes\.example\/quote\): GET, \$0\.001/);
  assert.match(txt, /agent-registration\.json/);
  const api: any = openApiDocument(spec);
  assert.equal(api.openapi, "3.1.0");
  assert.deepEqual(api.paths["/quote"].get.security, [{ x402: [] }]);
  assert.ok(api.paths["/quote"].get.responses["402"]);
  assert.deepEqual(api.paths["/health"].get.security, []);
  const files = discoveryFiles(spec);
  assert.deepEqual(Object.keys(files).sort(), [AGENT_CARD_PATH, REGISTRATION_PATH, X402_MANIFEST_PATH, LLMS_PATH, OPENAPI_PATH].sort());
  assert.equal(JSON.parse(files[REGISTRATION_PATH].body).x402Support, true);
  assert.match(files[LLMS_PATH].contentType, /text\/plain/);
});

test("FreeQuota: per client per day, per-caller limit override, refund, off at 0", () => {
  let now = Date.UTC(2027, 0, 2, 10);
  const q = new FreeQuota(2, () => now);
  assert.deepEqual(q.take("a"), { ok: true, remaining: 1 });
  assert.deepEqual(q.take("a"), { ok: true, remaining: 0 });
  assert.equal(q.take("a").ok, false);
  assert.equal(q.take("a", 5).ok, true, "a verified caller gets a higher limit");
  q.refund("a");
  assert.equal(q.take("b").ok, true);
  now += 86400_000;
  assert.equal(q.take("a").remaining, 1, "new UTC day");
  assert.equal(new FreeQuota(0).take("x").ok, false);
  assert.equal(q.resetsAt(), new Date(Date.UTC(2027, 0, 4)).toISOString());
});

test("createPaidTool: rejects bad input before payment, answers free within quota, else PaymentRequired via the wrapper", async () => {
  const accepts = toolRequirements({ network: "eip155:42220", payTo: PAY_TO, amount: 1000n, tokens: [CELO_NETWORKS.mainnet.usdc] });
  assert.equal(accepts[0].extra!.name, "USDC");
  const pr = paymentRequired({ resourceUrl: "mcp://tool/quote", description: "A quote", accepts });
  const seen: any[] = [];
  const wrapper = {
    createPaymentWrapper: (_server: any, cfg: any) => (handler: any) => async (args: any, extra: any) => {
      seen.push({ cfg, extra });
      return extra?._meta?.[MCP_PAYMENT_META_KEY] ? handler(args) : paymentRequiredResult(pr);
    },
  };
  const tool = createPaidTool({
    server: {}, name: "quote", description: "A quote", inputSchema: { type: "object" }, accepts, wrapper,
    validate: (a) => (typeof a?.topic === "string" ? null : "topic is required."),
    freeQuota: new FreeQuota(1),
    run: async (a: any) => ({ quote: `about ${a.topic}` }),
  });
  const bad = await tool.call({}, undefined);
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /topic is required\. No payment was requested\./);
  const free = JSON.parse((await tool.call({ topic: "x" })).content[0].text);
  assert.equal(free.quote, "about x");
  assert.equal(free.freeTier.remainingToday, 0);
  const unpaid = await tool.call({ topic: "x" });
  assert.equal(unpaid.isError, true);
  assert.equal((unpaid.structuredContent as any).x402Version, 2);
  assert.equal(seen[0].cfg.resource.url, "mcp://tool/quote");
  const paid = await tool.call({ topic: "y" }, { [MCP_PAYMENT_META_KEY]: { any: 1 } });
  assert.equal(JSON.parse(paid.content[0].text).quote, "about y");
  const vip = await tool.call({ topic: "z" }, undefined, { client: "self:1", freeLimit: 5 });
  assert.equal(JSON.parse(vip.content[0].text).freeTier.dailyLimit, 5);
});

test("checkJsonShape and checkJsonRpcBlockNumber", async () => {
  const now = Date.UTC(2027, 0, 2, 12);
  assert.equal(checkJsonShape({ a: 1, at: new Date(now).toISOString() }, { required: ["a"], numeric: ["a"], timestampField: "at" }, { now }).status, "ok");
  assert.match(checkJsonShape([], {}, { now }).reason!, /not a JSON object/);
  assert.match(checkJsonShape({}, { required: ["a"] }, { now }).reason!, /no a/);
  assert.match(checkJsonShape({ a: "x" }, { numeric: ["a"] }, { now }).reason!, /a is not a number/);
  assert.match(checkJsonShape({ k: "B" }, { equals: { k: "a" } }, { now }).reason!, /expected a/);
  assert.equal(checkJsonShape({ k: "A" }, { equals: { k: "a" } }, { now }).status, "ok");
  assert.match(checkJsonShape({ at: new Date(now - 5 * 3600e3).toISOString() }, { timestampField: "at" }, { now }).reason!, /older than 3 hours/);
  const blockTime = async (n: bigint) => (n === 100n ? now / 1000 - 60 : null);
  assert.equal((await checkJsonRpcBlockNumber({ jsonrpc: "2.0", result: "0x64" }, { blockTime, now })).status, "ok");
  assert.match((await checkJsonRpcBlockNumber({ jsonrpc: "2.0", result: "0x65" }, { blockTime, now })).reason!, /does not exist on Celo/);
  assert.match((await checkJsonRpcBlockNumber({ error: { message: "boom" } }, { blockTime, now })).reason!, /JSON-RPC error: boom/);
  let tries = 0;
  const late = async () => (++tries < 2 ? null : now / 1000);
  assert.equal((await checkJsonRpcBlockNumber({ jsonrpc: "2.0", result: "0x1" }, { blockTime: late, now, retryDelaysMs: [1], sleep: async () => {} })).status, "ok");
  assert.equal((await checkJsonRpcBlockNumber({ jsonrpc: "2.0", result: "0x1" }, { blockTime: async () => { throw new Error("timeout"); }, now })).status, "unchecked");
  const log = new DeliveryLog(2);
  log.record("0xA", { status: "ok", checkedAt: "" });
  log.record("0xb", { status: "failed", checkedAt: "" });
  log.record("0xc", { status: "unchecked", checkedAt: "" });
  assert.equal(log.get("0xa"), undefined, "bounded, oldest dropped");
  assert.deepEqual([log.counts().ok, log.counts().failed, log.counts().unchecked], [0, 1, 1]);
});

const TOKEN = CELO_NETWORKS.mainnet.usdt!.address;
const PAYER = getAddress("0x576099D18f380677E341C1915bcD7d7791e11Ee0");
const HASH = ("0x" + "cd".repeat(32)) as `0x${string}`;
function chain(o: { to?: Address; amount?: bigint; fn?: "transfer" | "approve"; status?: "success" | "reverted"; ts?: number } = {}): ChainReader {
  const amount = o.amount ?? 10000n;
  const input = o.fn === "approve" ? encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PAY_TO, amount] }) : encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [o.to ?? PAY_TO, amount] });
  return {
    async getTransaction() {
      return { to: TOKEN, input, from: PAYER };
    },
    async getTransactionReceipt() {
      return { status: o.status ?? "success", blockNumber: 1n, logs: [{ address: TOKEN, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: PAYER, to: o.to ?? PAY_TO } }) as any, data: encodeAbiParameters([{ type: "uint256" }], [amount]) }] };
    },
    async getBlockTimestamp() {
      return o.ts ?? 1_800_000_000;
    },
  };
}

test("verifyPlainTransfer: accepts a fresh direct transfer, rejects the rest", async () => {
  const base = { payTo: PAY_TO as Address, tokens: { [TOKEN]: "USDT" as const }, price: 10000n, now: () => 1_800_000_000_000 + 60_000, priceLabel: "$0.01" };
  const ok = await verifyPlainTransfer(HASH, { ...base, chain: chain() });
  assert.deepEqual(ok, { ok: true, token: "USDT", amount: 10000n, payer: PAYER });
  assert.equal((await verifyPlainTransfer("0x12", { ...base, chain: chain() }) as any).status, 400);
  assert.match((await verifyPlainTransfer(HASH, { ...base, chain: chain({ amount: 9999n }) }) as any).error, /below \$0\.01/);
  assert.match((await verifyPlainTransfer(HASH, { ...base, chain: chain({ to: PAYER }) }) as any).error, /did not go to the agent wallet/);
  assert.match((await verifyPlainTransfer(HASH, { ...base, chain: chain({ fn: "approve" }) }) as any).error, /not a direct transfer/);
  assert.equal((await verifyPlainTransfer(HASH, { ...base, chain: chain({ status: "reverted" }) }) as any).status, 402);
  assert.equal((await verifyPlainTransfer(HASH, { ...base, chain: chain({ ts: 1_799_990_000 }) }) as any).status, 410);
  const missing: ChainReader = { ...chain(), getTransaction: async () => null };
  assert.equal((await verifyPlainTransfer(HASH, { ...base, chain: missing }) as any).status, 404);
  const down: ChainReader = { ...chain(), getTransactionReceipt: async () => { throw new Error("x"); } };
  assert.equal((await verifyPlainTransfer(HASH, { ...base, chain: down }) as any).status, 503);
  assert.equal((await verifyPlainTransfer(HASH, { ...base, chain: withFallback(missing, chain()) }) as any).ok, true, "fallback reader fills a miss");
});

test("RedeemedStore: one claim per hash, release, window pruning", () => {
  let now = 0;
  const s = new RedeemedStore(1000, 10, () => now);
  assert.equal(s.claim(HASH), true);
  assert.equal(s.claim(HASH.toUpperCase().replace("0X", "0x")), false);
  s.release(HASH);
  assert.equal(s.claim(HASH), true);
  now = 5000;
  s.claim("0x" + "ef".repeat(32));
  assert.equal(s.has(HASH), false, "pruned after twice the window");
});
