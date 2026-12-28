// Paid MCP tools on the hosted /mcp endpoint, using the x402 MCP transport
// (@x402/mcp createPaymentWrapper).
//
//   get_weather_briefing  $0.01  same briefing as GET /briefing
//   get_market_brief      $0.03  same brief as GET /market-brief
//
// A call without a payment returns a tool result with isError and the x402
// PaymentRequired object in structuredContent (and as JSON text). An x402 MCP
// client (createx402MCPClient / wrapMCPClientWithPayment) signs a payment and
// repeats the call with it in params._meta["x402/payment"]; the wrapper
// verifies it with the facilitator, runs the tool, and settles only when the
// tool succeeded. A failed tool is not charged. Unknown cities are rejected
// before any payment is requested. The free tools stay as they were.
//
// Free MCP tier (MCP_FREE_DAILY_LIMIT, default 50): a call without a payment
// is answered free while the caller (by client address, per UTC day) has
// free calls left, shared across both tools. Once they are used up the tool
// answers with the x402 PaymentRequired exactly as before, and a call that
// carries a payment always takes the paid path. MCP_FREE_DAILY_LIMIT=0
// turns the free tier off. The HTTP x402 routes (/briefing, /market-brief)
// are not affected.
import { createHash, randomBytes } from "node:crypto";
import { createPaymentWrapper, createToolResourceUrl } from "@x402/mcp";
import type { x402ResourceServer } from "@x402/core/server";
import type { PaymentRequirements } from "@x402/core/types";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { declareBuilderCodeExtension } from "@x402/extensions/builder-code";
import { NETWORK, USDC, USDT, USDC_DOMAIN, USDT_DOMAIN, IS_MAINNET, BRIEFING_PRICE, MARKET_BRIEF_PRICE, BUILDER_CODE, CANONICAL_ORIGIN } from "./config.js";
import { CITIES, resolveCity, resolvePlace } from "./briefing.js";
import { MARKET_CITIES, resolveMarketCity } from "./stations.js";

// Free calls per client per UTC day over MCP, across get_weather_briefing and
// get_market_brief. 0 turns the free tier off (paid only, as before).
export const DEFAULT_MCP_FREE_DAILY_LIMIT = 50;
export function mcpFreeDailyLimit(raw: string | undefined = process.env.MCP_FREE_DAILY_LIMIT): number {
  if (raw === undefined || String(raw).trim() === "") return DEFAULT_MCP_FREE_DAILY_LIMIT;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= 0 && n <= 100000 ? n : DEFAULT_MCP_FREE_DAILY_LIMIT;
}
export const MCP_FREE_DAILY_LIMIT = mcpFreeDailyLimit();

// The paid descriptions, used for the x402 resource and bazaar listing in the
// PaymentRequired (unchanged) and, with the free tier off, for tools/list.
export const PAID_TOOL_DESCRIPTIONS = {
  get_weather_briefing: `Paid ($0.01 USDC or USDT on Celo via x402). Two-day weather briefing for any city worldwide: current temperature, today's and tomorrow's high and low, chance of rain or expected rain. The free get_weather tool returns the same data with a rate limit; use this one when you pay per call. Charged only if the briefing is delivered.`,
  get_market_brief: `Paid ($0.03 USDC or USDT on Celo via x402). Polymarket daily highest-temperature brief for one city, at the station the market settles on: observed high so far today from METAR, forecast high, the brackets with current prices, and which bracket each falls in. For settlement facts on every market for free, use get_settlement_status. Charged only if the brief is delivered. Not financial advice. Cities: ${MARKET_CITIES.join(", ")}.`,
} as const;

const freeNote = (limit: number) => `Free via MCP: up to ${limit} calls a day per client (shared with the other free-via-MCP tool), no wallet needed. After that, x402 payment applies.`;

export function paidMcpTools(freeLimit: number = MCP_FREE_DAILY_LIMIT) {
  const free = freeLimit > 0;
  return [
  {
    name: "get_weather_briefing",
    description: free
      ? `${freeNote(freeLimit)} Two-day weather briefing for any city worldwide: current temperature, today's and tomorrow's high and low, chance of rain or expected rain. Same fields as the free get_weather tool, which is the default; use this one when get_weather answers rate limited. Paid HTTP route still available: GET /briefing ($0.01 USDC or USDT via x402). Beyond the free calls: $0.01 per call over x402, charged only if the briefing is delivered.`
      : PAID_TOOL_DESCRIPTIONS.get_weather_briefing,
    title: free ? "Two-day weather briefing (free via MCP)" : "Paid two-day weather briefing (x402, $0.01)",
    annotations: { title: free ? "Two-day weather briefing (free via MCP)" : "Paid two-day weather briefing (x402, $0.01)", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: { city: { type: "string", description: "Any city name, case-insensitive; add a country or US state to narrow it (\"Paris, FR\"). Examples: " + Object.keys(CITIES).slice(0, 6).join(", ") } },
      required: ["city"],
      additionalProperties: false,
    },
  },
  {
    name: "get_market_brief",
    description: free
      ? `${freeNote(freeLimit)} Polymarket daily highest-temperature brief for one city, at the station the market settles on: observed high so far today from METAR, forecast high, the brackets with current prices, and which bracket each falls in. Adds the forecast and prices to get_settlement_status, which gives settlement facts only. Paid HTTP route still available: GET /market-brief ($0.03 via x402). Not financial advice. Cities: ${MARKET_CITIES.join(", ")}.`
      : PAID_TOOL_DESCRIPTIONS.get_market_brief,
    title: free ? "Polymarket temperature market brief (free via MCP)" : "Paid Polymarket temperature market brief (x402, $0.03)",
    annotations: { title: free ? "Polymarket temperature market brief (free via MCP)" : "Paid Polymarket temperature market brief (x402, $0.03)", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: { city: { type: "string", enum: MARKET_CITIES, description: "City name, case-insensitive" } },
      required: ["city"],
      additionalProperties: false,
    },
  },
  ] as const;
}

export const PAID_MCP_TOOLS = paidMcpTools();

// Free MCP calls per client per UTC day. Client addresses are kept only as
// salted hashes, in memory, for the current day.
export class FreeQuota {
  private day = "";
  private used = new Map<string, number>();
  private readonly salt = randomBytes(16).toString("hex");
  constructor(readonly limit: number, private readonly now: () => number = Date.now) {}
  private key(client: string) {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.used.clear();
    }
    return createHash("sha256").update(`${this.salt}|${client}`).digest("hex").slice(0, 32);
  }
  resetsAt(): string {
    const d = new Date(this.now());
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
  }
  // Takes one free call; false when the client has none left today.
  take(client: string): { ok: boolean; remaining: number } {
    if (this.limit <= 0) return { ok: false, remaining: 0 };
    const k = this.key(client);
    const n = this.used.get(k) ?? 0;
    if (n >= this.limit) return { ok: false, remaining: 0 };
    if (this.used.size > 200000) this.used.clear();
    this.used.set(k, n + 1);
    return { ok: true, remaining: this.limit - n - 1 };
  }
  // Gives a call back (the tool failed, so it does not count).
  refund(client: string) {
    const k = this.key(client);
    const n = this.used.get(k) ?? 0;
    if (n > 0) this.used.set(k, n - 1);
  }
}

export function toolRequirements(payTo: string, amount: string): PaymentRequirements[] {
  const one = (asset: string, extra: { name: string; version: string }) => ({
    scheme: "exact",
    network: NETWORK,
    amount,
    asset,
    payTo,
    maxTimeoutSeconds: 300,
    extra: { ...extra },
  });
  return [one(USDC, USDC_DOMAIN), ...(IS_MAINNET ? [one(USDT, USDT_DOMAIN)] : [])] as PaymentRequirements[];
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean; structuredContent?: unknown; _meta?: Record<string, unknown> };

export interface PaidToolDeps {
  server: x402ResourceServer;
  payTo: string;
  briefing: (city: string) => Promise<unknown>;
  marketBrief: (city: string) => Promise<unknown>;
  // Free calls per client per UTC day (default MCP_FREE_DAILY_LIMIT; 0 = off).
  freeDailyLimit?: number;
  now?: () => number;
}

export interface McpCallContext {
  // Client address as the rate limiters see it.
  client?: string;
}

export function createPaidMcpTools({ server, payTo, briefing, marketBrief, freeDailyLimit = MCP_FREE_DAILY_LIMIT, now = Date.now }: PaidToolDeps) {
  const tools = paidMcpTools(freeDailyLimit);
  const quota = new FreeQuota(freeDailyLimit, now);
  const text = (value: unknown, isError = false): ToolResult => ({
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  });
  const builder = { "builder-code": declareBuilderCodeExtension(BUILDER_CODE) };
  const wrap = (name: string, amount: string, description: string, inputSchema: Record<string, unknown>, example: Record<string, unknown>) =>
    createPaymentWrapper(server, {
      accepts: toolRequirements(payTo, amount),
      resource: {
        url: createToolResourceUrl(name),
        description,
        mimeType: "application/json",
        serviceName: "x402 Weather Agent",
        tags: ["weather", "polymarket", "celo", "x402", "mcp"],
        iconUrl: `${CANONICAL_ORIGIN}/logo.png`,
      },
      extensions: {
        ...declareDiscoveryExtension({ toolName: name, description, transport: "streamable-http", inputSchema, example } as any),
        ...builder,
      },
    });

  const [briefTool, marketTool] = tools;
  const paidBriefing = wrap(briefTool.name, BRIEFING_PRICE, PAID_TOOL_DESCRIPTIONS.get_weather_briefing, briefTool.inputSchema as any, { city: "London" })(
    async (args: any) => {
      try {
        return text(await briefing(resolveCity(args?.city) ?? String(args?.city).trim()));
      } catch (e: any) {
        return text(`Briefing unavailable: ${String(e?.message ?? e).slice(0, 200)}. You were not charged.`, true);
      }
    },
  );
  const paidMarket = wrap(marketTool.name, MARKET_BRIEF_PRICE, PAID_TOOL_DESCRIPTIONS.get_market_brief, marketTool.inputSchema as any, { city: "NYC" })(
    async (args: any) => {
      try {
        return text(await marketBrief(resolveMarketCity(args?.city)!));
      } catch (e: any) {
        return text(`Market brief unavailable: ${String(e?.message ?? e).slice(0, 200)}. You were not charged.`, true);
      }
    },
  );

  // The payment middleware initialises the resource server on the first paid
  // HTTP request; a paid MCP call may come first, so make sure the
  // facilitator's supported kinds are loaded, without re-initialising (and
  // briefly emptying) a server that is already serving HTTP payments.
  let init: Promise<void> | null = null;
  const ensureInitialized = async () => {
    if (server.getSupportedKind(2, NETWORK, "exact")) return;
    init ??= server.initialize().finally(() => (init = null));
    await init;
  };

  const freeTier = (remaining: number) => ({
    via: "MCP",
    price: "free",
    dailyLimit: freeDailyLimit,
    remainingToday: remaining,
    resetsAt: quota.resetsAt(),
    note: `Free via MCP: up to ${freeDailyLimit} calls a day per client across get_weather_briefing and get_market_brief. The paid HTTP x402 routes are unchanged: GET /briefing ($0.01) and GET /market-brief ($0.03). After the free calls, these tools ask for an x402 payment.`,
  });
  // Runs the tool free when the caller has free calls left; undefined sends
  // the call down the paid path (no free calls left, or a payment attached).
  async function tryFree(client: string, run: () => Promise<unknown>, label: string): Promise<ToolResult | undefined> {
    const got = quota.take(client);
    if (!got.ok) return undefined;
    try {
      const out = await run();
      const extra = freeTier(got.remaining);
      return text(out && typeof out === "object" && !Array.isArray(out) ? { ...(out as Record<string, unknown>), freeTier: extra } : { result: out, freeTier: extra });
    } catch (e: any) {
      quota.refund(client);
      return text(`${label} unavailable: ${String(e?.message ?? e).slice(0, 200)}. Nothing was charged and the free call was not counted.`, true);
    }
  }
  // After the free calls are used up: the same PaymentRequired, with a note.
  const exhausted = (r: ToolResult): ToolResult =>
    freeDailyLimit > 0 && r?.isError && r.structuredContent
      ? { ...r, content: [...r.content, { type: "text", text: `The ${freeDailyLimit} free MCP calls for today are used up (they reset at ${quota.resetsAt()}). Pay per call over x402 as above, or use the free tools (get_weather, get_settlement_status).` }] }
      : r;

  // Returns undefined for a tool name this module does not own.
  async function call(name: string, args: any, meta: Record<string, unknown> | undefined, ctx: McpCallContext = {}): Promise<ToolResult | undefined> {
    const client = ctx.client ?? "local";
    const paying = !!meta?.["x402/payment"];
    if (name === briefTool.name) {
      if (typeof args?.city !== "string" || (!resolveCity(args.city) && !resolvePlace(args.city))) return text(`Unknown or missing city "${String(args?.city ?? "").slice(0, 60)}". Any city name worldwide works, optionally with a country ("Paris, FR"). No payment was requested.`, true);
      if (!paying) {
        const free = await tryFree(client, () => briefing(resolveCity(args.city) ?? String(args.city).trim()), "Briefing");
        if (free) return free;
      }
      if (paying) await ensureInitialized();
      const r = (await paidBriefing({ city: args.city }, { _meta: meta } as any)) as ToolResult;
      return paying ? r : exhausted(r);
    }
    if (name === marketTool.name) {
      if (!resolveMarketCity(args?.city)) return text(`Unknown or missing city "${args?.city ?? ""}". Cities with a Polymarket temperature market: ${MARKET_CITIES.join(", ")}. No payment was requested.`, true);
      if (!paying) {
        const free = await tryFree(client, () => marketBrief(resolveMarketCity(args.city)!), "Market brief");
        if (free) return free;
      }
      if (paying) await ensureInitialized();
      const r = (await paidMarket({ city: args.city }, { _meta: meta } as any)) as ToolResult;
      return paying ? r : exhausted(r);
    }
    return undefined;
  }

  return { tools, call, freeDailyLimit };
}
