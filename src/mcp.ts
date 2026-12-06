// MCP server for the weather agent, over stdio.
//
// Lets an MCP client (Claude Desktop, Cursor, any agent runtime) buy briefings
// from the live service with the caller's own wallet:
//   - list_cities          free: cities, price, network and pay-to address
//   - get_weather_briefing pays $0.01 over x402 (USDC or USDT on Celo) and
//                          returns the briefing with the settlement tx
//
// Env:
//   BUYER_PRIVATE_KEY    the caller's wallet key (holds USDC or USDT on Celo).
//                        Only used to sign EIP-3009 payments locally, never sent
//                        anywhere or logged. Without it list_cities still works.
//   WEATHER_AGENT_URL    defaults to https://x402-weather-agent.onrender.com
//   MAX_PAYMENT_USD      per-call cap, default 0.01 (the listed price)
//
// Run: npx tsx src/mcp.ts
// Protocol: JSON-RPC 2.0, one message per line on stdin and stdout. Logs go to stderr.
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { createPublicClient, http, erc20Abi, type LocalAccount, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CITIES } from "./briefing.js";
import { checkBriefing } from "./delivery.js";

export const DEFAULT_URL = "https://x402-weather-agent.onrender.com";
const RPC_URL = "https://forno.celo.org";
const STABLECOINS: Record<string, string> = {
  "0xceba9300f2b948710d2653dd7b07f33a8b32118c": "USDC",
  "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e": "USDT",
};
// Render's free tier sleeps when idle; the first request can take up to a minute.
const TIMEOUT_MS = 90_000;

export const TOOLS = [
  {
    name: "list_cities",
    description: "Free. Lists the cities the x402 weather agent covers, the price per briefing, the network and the address payments go to.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_weather_briefing",
    description:
      "Buys a two-day weather briefing for one city from the x402 weather agent on Celo for $0.01 (USDC or USDT), paid from the wallet in BUYER_PRIVATE_KEY. Returns the current temperature, today's and tomorrow's high and low, chance of rain or expected rain, and the settlement transaction.",
    inputSchema: {
      type: "object",
      properties: { city: { type: "string", enum: Object.keys(CITIES), description: "City name, case-insensitive" } },
      required: ["city"],
      additionalProperties: false,
    },
  },
];

export interface McpOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  account?: LocalAccount | null;
  maxUsd?: string;
  // Stablecoin balances of the payer, in base units, used to pick which token to pay with.
  balances?: (owner: Address) => Promise<Record<string, bigint>>;
  now?: () => number;
}

async function readBalances(owner: Address): Promise<Record<string, bigint>> {
  const client = createPublicClient({ transport: http(RPC_URL, { timeout: 10_000 }) });
  const out: Record<string, bigint> = {};
  await Promise.all(
    Object.keys(STABLECOINS).map(async (token) => {
      out[token] = await client.readContract({ address: token as Address, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
    }),
  );
  return out;
}

export function createMcpServer(opts: McpOptions = {}) {
  const base = (opts.baseUrl ?? DEFAULT_URL).replace(/\/$/, "");
  const doFetch = opts.fetch ?? fetch;
  const account = opts.account ?? null;
  const maxUsd = opts.maxUsd ?? "0.01";
  const maxUnits = BigInt(Math.round(Number(maxUsd) * 1e6));

  const text = (value: unknown, isError = false) => ({
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  });

  async function listCities() {
    const res = await doFetch(`${base}/?format=json`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`service answered ${res.status}`);
    const info: any = await res.json();
    return { cities: info.cities, price: info.price, network: info.network, payTo: info.payTo, terms: `${base}/terms` };
  }

  async function briefing(city: string) {
    if (!account) return text("Set BUYER_PRIVATE_KEY to a Celo wallet holding USDC or USDT to buy briefings. list_cities works without it.", true);
    const known = Object.keys(CITIES).find((c) => c.toLowerCase() === String(city ?? "").trim().toLowerCase());
    if (!known) return text(`Unknown city "${city}". Cities: ${Object.keys(CITIES).join(", ")}`, true);

    // Pay with a stablecoin the wallet can cover; if balances cannot be read, take the first offer.
    let balances: Record<string, bigint> = {};
    try {
      balances = await (opts.balances ?? readBalances)(account.address);
    } catch {}
    const client = new x402Client((_v: number, accepts: any[]) => {
      const ok = accepts.filter((a) => STABLECOINS[String(a.asset).toLowerCase()] && BigInt(a.amount ?? a.maxAmountRequired ?? 0) <= maxUnits);
      return ok.find((a) => (balances[String(a.asset).toLowerCase()] ?? 0n) >= BigInt(a.amount ?? a.maxAmountRequired ?? 0)) ?? ok[0] ?? accepts[0];
    });
    client.setSpendControls({ maxAmountPerPayment: `$${maxUsd}` as `$${string}` });
    client.register("eip155:*", new ExactEvmScheme(account as any, { rpcUrl: RPC_URL }));
    const payFetch = wrapFetchWithPayment(doFetch, client);

    const res = await payFetch(`${base}/briefing?city=${encodeURIComponent(known)}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body: any = await res.json().catch(() => null);
    if (res.status !== 200) return text(`Briefing not bought: service answered ${res.status}${body?.error ? ` (${body.error})` : ""}.`, true);
    let payment: any = null;
    try {
      const s = JSON.parse(Buffer.from(res.headers.get("payment-response") ?? "", "base64").toString("utf8"));
      payment = { transaction: s.transaction, network: s.network, explorer: s.transaction ? `https://celoscan.io/tx/${s.transaction}` : undefined };
    } catch {}
    // Paid already; check what came back before handing it to the model.
    const delivery = checkBriefing(body, known, { now: (opts.now ?? Date.now)() });
    if (delivery.status !== "ok") {
      return text({ warning: `Paid, but the briefing failed the delivery check: ${delivery.reason}. Do not rely on it. Support and refunds: ${base}/terms`, delivery, briefing: body, payment }, true);
    }
    return text({ briefing: body, payment, delivery });
  }

  // Handles one JSON-RPC message. Returns the response, or null for notifications.
  async function handle(msg: any): Promise<any | null> {
    const { id, method, params } = msg ?? {};
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const isNotification = id === undefined || id === null;
    try {
      switch (method) {
        case "initialize":
          return reply({
            protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "x402-weather-agent", version: "1.0.0" },
          });
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: TOOLS });
        case "tools/call": {
          const name = params?.name;
          if (name === "list_cities") return reply(text(await listCities()));
          if (name === "get_weather_briefing") return reply(await briefing(params?.arguments?.city));
          return { jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool: ${name}` } };
        }
        default:
          if (isNotification) return null;
          return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
      }
    } catch (e: any) {
      // Tool failures are reported to the model as tool errors, not protocol errors.
      if (method === "tools/call") return reply(text(`Request failed: ${String(e?.message ?? e).slice(0, 300)}`, true));
      return { jsonrpc: "2.0", id, error: { code: -32603, message: String(e?.message ?? e).slice(0, 300) } };
    }
  }

  return { handle };
}

function accountFromEnv(): LocalAccount | null {
  const key = process.env.BUYER_PRIVATE_KEY?.trim();
  if (!key) return null;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    console.error("BUYER_PRIVATE_KEY is not a 32-byte hex key; paid tools are disabled.");
    return null;
  }
  return privateKeyToAccount(key as `0x${string}`);
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const account = accountFromEnv();
  const server = createMcpServer({ baseUrl: process.env.WEATHER_AGENT_URL, account, maxUsd: process.env.MAX_PAYMENT_USD });
  console.error(`x402-weather-agent MCP server on stdio${account ? `, paying from ${account.address}` : ", no wallet (list_cities only)"}`);
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n");
      return;
    }
    const res = await createResponse(server, msg);
    if (res) process.stdout.write(JSON.stringify(res) + "\n");
  });
}

async function createResponse(server: ReturnType<typeof createMcpServer>, msg: any) {
  if (Array.isArray(msg)) {
    const all = (await Promise.all(msg.map((m) => server.handle(m)))).filter(Boolean);
    return all.length ? all : null;
  }
  return server.handle(msg);
}
