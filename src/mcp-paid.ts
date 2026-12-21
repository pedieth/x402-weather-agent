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
import { createPaymentWrapper, createToolResourceUrl } from "@x402/mcp";
import type { x402ResourceServer } from "@x402/core/server";
import type { PaymentRequirements } from "@x402/core/types";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { declareBuilderCodeExtension } from "@x402/extensions/builder-code";
import { NETWORK, USDC, USDT, USDC_DOMAIN, USDT_DOMAIN, IS_MAINNET, BRIEFING_PRICE, MARKET_BRIEF_PRICE, BUILDER_CODE, CANONICAL_ORIGIN } from "./config.js";
import { CITIES, resolveCity, resolvePlace } from "./briefing.js";
import { MARKET_CITIES, resolveMarketCity } from "./stations.js";

export const PAID_MCP_TOOLS = [
  {
    name: "get_weather_briefing",
    description: `Paid ($0.01 USDC or USDT on Celo via x402). Two-day weather briefing for any city worldwide: current temperature, today's and tomorrow's high and low, chance of rain or expected rain. The free get_weather tool returns the same data with a rate limit; use this one when you pay per call. Charged only if the briefing is delivered.`,
    title: "Paid two-day weather briefing (x402, $0.01)",
    annotations: { title: "Paid two-day weather briefing (x402, $0.01)", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: { city: { type: "string", description: "Any city name, case-insensitive; add a country or US state to narrow it (\"Paris, FR\"). Examples: " + Object.keys(CITIES).slice(0, 6).join(", ") } },
      required: ["city"],
      additionalProperties: false,
    },
  },
  {
    name: "get_market_brief",
    description: `Paid ($0.03 USDC or USDT on Celo via x402). Polymarket daily highest-temperature brief for one city, at the station the market settles on: observed high so far today from METAR, forecast high, the brackets with current prices, and which bracket each falls in. For settlement facts on every market for free, use get_settlement_status. Charged only if the brief is delivered. Not financial advice. Cities: ${MARKET_CITIES.join(", ")}.`,
    title: "Paid Polymarket temperature market brief (x402, $0.03)",
    annotations: { title: "Paid Polymarket temperature market brief (x402, $0.03)", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: { city: { type: "string", enum: MARKET_CITIES, description: "City name, case-insensitive" } },
      required: ["city"],
      additionalProperties: false,
    },
  },
] as const;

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
}

export function createPaidMcpTools({ server, payTo, briefing, marketBrief }: PaidToolDeps) {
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

  const [briefTool, marketTool] = PAID_MCP_TOOLS;
  const paidBriefing = wrap(briefTool.name, BRIEFING_PRICE, briefTool.description, briefTool.inputSchema as any, { city: "London" })(
    async (args: any) => {
      try {
        return text(await briefing(resolveCity(args?.city) ?? String(args?.city).trim()));
      } catch (e: any) {
        return text(`Briefing unavailable: ${String(e?.message ?? e).slice(0, 200)}. You were not charged.`, true);
      }
    },
  );
  const paidMarket = wrap(marketTool.name, MARKET_BRIEF_PRICE, marketTool.description, marketTool.inputSchema as any, { city: "NYC" })(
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

  // Returns undefined for a tool name this module does not own.
  async function call(name: string, args: any, meta: Record<string, unknown> | undefined): Promise<ToolResult | undefined> {
    if (name === briefTool.name) {
      if (typeof args?.city !== "string" || (!resolveCity(args.city) && !resolvePlace(args.city))) return text(`Unknown or missing city "${String(args?.city ?? "").slice(0, 60)}". Any city name worldwide works, optionally with a country ("Paris, FR"). No payment was requested.`, true);
      if (meta?.["x402/payment"]) await ensureInitialized();
      return (await paidBriefing({ city: args.city }, { _meta: meta } as any)) as ToolResult;
    }
    if (name === marketTool.name) {
      if (!resolveMarketCity(args?.city)) return text(`Unknown or missing city "${args?.city ?? ""}". Cities with a Polymarket temperature market: ${MARKET_CITIES.join(", ")}. No payment was requested.`, true);
      if (meta?.["x402/payment"]) await ensureInitialized();
      return (await paidMarket({ city: args.city }, { _meta: meta } as any)) as ToolResult;
    }
    return undefined;
  }

  return { tools: PAID_MCP_TOOLS, call };
}
