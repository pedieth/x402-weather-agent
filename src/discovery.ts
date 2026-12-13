// Agent discovery surfaces, inspired by the x402 Bazaar discovery pattern,
// A2A agent cards, llms.txt and MCP. Implemented with zero new dependencies:
// plain JSON/text documents plus a minimal MCP JSON-RPC endpoint exposing
// only free tools (sample, cities, payment info). Paid briefings still go
// through the x402 payment middleware; MCP never bypasses payment.
import { NETWORK, IS_MAINNET } from "./config.js";
import { CITIES } from "./briefing.js";
import { MARKET_CITIES, SETTLEMENT_STATIONS } from "./stations.js";
import { A2A_PROTOCOL_VERSION, REGISTRATION_PATH } from "./registration.js";

export function x402Manifest(origin: string, payTo: string, accepts: unknown) {
  return {
    x402Version: 2,
    name: "x402-weather-agent",
    description: "Daily weather briefings for 16 cities, sold per request over x402 on Celo.",
    resources: [
      {
        resource: `${origin}/briefing`,
        type: "http",
        method: "GET",
        description: "Weather briefing for one city. Query: city (one of the listed cities).",
        mimeType: "application/json",
        accepts: (accepts as any[]).map((a) => ({
          scheme: a.scheme,
          network: a.network,
          amount: a.price?.amount,
          asset: a.price?.asset,
          payTo: a.payTo,
          maxTimeoutSeconds: 300,
          extra: a.price?.extra,
        })),
      },
    ],
    freeResources: [
      { resource: `${origin}/sample`, description: "Free sample London briefing, same shape as paid." },
      { resource: `${origin}/status`, description: "Agent wallet, identity, session and daily job status." },
      { resource: `${origin}/mcp`, description: "MCP endpoint (streamable HTTP, JSON-RPC): free tools plus x402-paid get_weather_briefing ($0.01) and get_market_brief ($0.03)." },
      { resource: `${origin}${REGISTRATION_PATH}`, description: "ERC-8004 registration file." },
    ],
    cities: Object.keys(CITIES),
    payTo,
    network: NETWORK,
    docs: "https://github.com/pedieth/x402-weather-agent",
  };
}

export function agentCard(origin: string, payTo: string) {
  return {
    name: "x402 Weather Agent",
    description: "An agent that sells a two-day weather briefing for 16 cities at $0.01 a call and a Polymarket temperature-market brief at $0.03 a call, in USDC or USDT on Celo over x402, and buys data the same way under a capped session key. Skills are called over the x402 HTTP endpoints or the MCP endpoint listed below.",
    url: origin,
    protocolVersion: A2A_PROTOCOL_VERSION,
    iconUrl: `${origin}/logo.png`,
    documentationUrl: "https://github.com/pedieth/x402-weather-agent",
    provider: { organization: "pedi", url: "https://github.com/pedieth" },
    version: "1.1.0",
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [
      {
        id: "weather-briefing",
        name: "Weather briefing",
        description: "Current temperature, today and tomorrow high and low, and rain chance for one city.",
        tags: ["weather", "x402", "celo", "micropayments"],
        examples: [`GET ${origin}/briefing?city=NYC`, `GET ${origin}/sample`],
      },
      {
        id: "market-brief",
        name: "Polymarket temperature market brief",
        description: `For one city's Polymarket "Highest temperature" market, at the station it settles on: observed high so far today (METAR), forecast high, the day's brackets with current prices, and which bracket each high falls in. $0.03 over x402. Informational only, not financial advice. Cities: ${MARKET_CITIES.join(", ")}.`,
        tags: ["weather", "polymarket", "metar", "prediction-markets", "x402", "celo"],
        examples: [`GET ${origin}/market-brief?city=NYC`, `GET ${origin}/market-brief?city=London`],
      },
      {
        id: "mcp-tools",
        name: "MCP tools",
        description: "MCP endpoint (streamable HTTP) with free tools (list-cities, sample-briefing, payment-info) and x402-paid tools get_weather_briefing ($0.01) and get_market_brief ($0.03), paid with the x402 MCP transport.",
        tags: ["mcp", "x402", "weather"],
        examples: [`POST ${origin}/mcp {"jsonrpc":"2.0","id":1,"method":"tools/list"}`],
      },
    ],
    endpoints: {
      briefing: `${origin}/briefing?city=NYC`,
      marketBrief: `${origin}/market-brief?city=NYC`,
      registration: `${origin}${REGISTRATION_PATH}`,
      sample: `${origin}/sample`,
      status: `${origin}/status`,
      mcp: `${origin}/mcp`,
      x402Manifest: `${origin}/.well-known/x402`,
      openapi: `${origin}/openapi.json`,
    },
    payment: {
      protocol: "x402",
      scheme: "exact",
      network: NETWORK,
      price: IS_MAINNET ? "$0.01 USDC or USDT" : "$0.01 USDC",
      prices: { briefing: IS_MAINNET ? "$0.01 USDC or USDT" : "$0.01 USDC", marketBrief: IS_MAINNET ? "$0.03 USDC or USDT" : "$0.03 USDC" },
      payTo,
    },
    identity: { standard: "ERC-8004", agentId: 10170, network: NETWORK },
  };
}

export function llmsTxt(origin: string) {
  return [
    "# x402 Weather Agent",
    "",
    "> Daily weather briefings for 16 cities, sold per request over x402 on Celo for $0.01 USDC or USDT. Free sample and status endpoints for agents.",
    "",
    "## Endpoints",
    `- [Free sample briefing](${origin}/sample): London briefing, same JSON shape as paid.`,
    `- [Paid briefing](${origin}/briefing?city=NYC): x402 payment required. Cities: ${Object.keys(CITIES).join(", ")}.`,
    `- [Paid market brief](${origin}/market-brief?city=NYC): $0.03 over x402. Polymarket "Highest temperature" brief for the station each market settles on (${MARKET_CITIES.map((c) => `${c} ${SETTLEMENT_STATIONS[c].icao}`).join(", ")}): observed high so far today from METAR, forecast high, bracket prices, and which bracket each falls in. Not financial advice.`,
    `- [ERC-8004 registration](${origin}${REGISTRATION_PATH}): agent 10170 on Celo.`,
    `- [Agent status](${origin}/status): wallet balances, ERC-8004 identity, session limits, daily job.`,
    `- [x402 discovery manifest](${origin}/.well-known/x402): machine-readable payment requirements.`,
    `- [Agent card](${origin}/.well-known/agent-card.json): A2A-style agent description.`,
    `- [OpenAPI](${origin}/openapi.json): API schema.`,
    `- MCP endpoint: POST ${origin}/mcp (JSON-RPC, free tools: list-cities, sample-briefing, payment-info; x402-paid tools: get_weather_briefing $0.01, get_market_brief $0.03).`,
    "",
    "## Source",
    "- [GitHub](https://github.com/pedieth/x402-weather-agent)",
    "",
  ].join("\n");
}

export function openApi(origin: string) {
  const briefing = {
    type: "object",
    properties: {
      city: { type: "string" },
      unit: { type: "string", enum: ["F", "C"] },
      generatedAt: { type: "string", format: "date-time" },
      currentTemp: { type: "number" },
      todayMax: { type: "number" },
      todayMin: { type: "number" },
      tomorrowMax: { type: "number" },
      tomorrowMin: { type: "number" },
      precipChanceToday: { type: "number" },
      precipChanceTomorrow: { type: "number" },
      source: { type: "string" },
    },
  };
  return {
    openapi: "3.1.0",
    info: { title: "x402 Weather Agent", version: "1.1.0", description: "Weather briefings sold per request over x402 on Celo." },
    servers: [{ url: origin }],
    paths: {
      "/sample": { get: { summary: "Free sample London briefing", responses: { "200": { description: "Briefing", content: { "application/json": { schema: briefing } } } } } },
      "/briefing": {
        get: {
          summary: "Paid weather briefing (x402, $0.01)",
          parameters: [{ name: "city", in: "query", required: false, schema: { type: "string", enum: Object.keys(CITIES), default: "NYC" } }],
          responses: {
            "200": { description: "Briefing after payment", content: { "application/json": { schema: briefing } } },
            "402": { description: "Payment required (x402 payment requirements in body and headers)" },
            "400": { description: "Unknown city" },
          },
        },
      },
      "/market-brief": {
        get: {
          summary: "Paid Polymarket temperature market brief (x402, $0.03)",
          description: "Observed high so far today (METAR, settlement station), forecast high, the day's brackets with current prices, and which bracket each high falls in. Informational only, not financial advice.",
          parameters: [{ name: "city", in: "query", required: false, schema: { type: "string", enum: MARKET_CITIES, default: "NYC" } }],
          responses: {
            "200": { description: "Market brief after payment", content: { "application/json": { schema: { type: "object" } } } },
            "402": { description: "Payment required (x402 payment requirements in body and headers)" },
            "400": { description: "City without a Polymarket temperature market" },
            "502": { description: "Market and observations both unavailable (payment not settled)" },
          },
        },
      },
      "/status": { get: { summary: "Agent wallet, identity, session and daily job status", responses: { "200": { description: "Status" } } } },
      "/health": { get: { summary: "Liveness probe", responses: { "200": { description: "OK" } } } },
    },
  };
}

export const MCP_TOOLS = [
  {
    name: "list-cities",
    description: "List the 16 cities with paid weather briefings.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sample-briefing",
    description: "Get the free sample London weather briefing, same shape as the paid briefing.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "payment-info",
    description: "How to buy a briefing for any city over x402 (price, network, endpoint).",
    inputSchema: { type: "object", properties: { city: { type: "string", description: "City name, optional" } }, additionalProperties: false },
  },
];

// Paid tools (src/mcp-paid.ts) plug in here; without them /mcp serves the free tools only.
export interface PaidMcp {
  tools: readonly { name: string; description: string; inputSchema: unknown }[];
  call: (name: string, args: any, meta: Record<string, unknown> | undefined) => Promise<unknown | undefined>;
}

export async function handleMcp(body: any, origin: string, payTo: string, briefing: (city: string) => Promise<unknown>, paid?: PaidMcp) {
  const id = body?.id ?? null;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  switch (body?.method) {
    case "initialize":
      return reply({
        protocolVersion: body?.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "x402-weather-agent", version: "1.1.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: [...MCP_TOOLS, ...(paid?.tools ?? [])] });
    case "tools/call": {
      const name = body?.params?.name;
      const text = (value: unknown) => reply({ content: [{ type: "text", text: JSON.stringify(value) }] });
      if (name === "list-cities") return text({ cities: Object.keys(CITIES) });
      if (name === "sample-briefing") { const sample = (await briefing("London")) as Record<string, unknown>; return text({ ...sample, sample: true, note: "Free sample briefing for London. Paid briefings cover 16 cities via x402." }); }
      if (name === "payment-info") {
        const city = typeof body?.params?.arguments?.city === "string" ? body.params.arguments.city : "NYC";
        return text({
          endpoint: `${origin}/briefing?city=${encodeURIComponent(city)}`,
          protocol: "x402",
          scheme: "exact",
          network: NETWORK,
          price: IS_MAINNET ? "$0.01 USDC or USDT" : "$0.01 USDC",
          payTo,
          note: "Call the endpoint with an x402 client; it answers 402 with payment requirements, then 200 with the briefing after payment.",
        });
      }
      if (paid && typeof name === "string") {
        const args = body?.params?.arguments ?? {};
        const meta = body?.params?._meta && typeof body.params._meta === "object" ? body.params._meta : undefined;
        const result = await paid.call(name, args, meta);
        if (result !== undefined) return reply(result);
      }
      return fail(-32602, `unknown tool: ${name}`);
    }
    default:
      return fail(-32601, `method not found: ${body?.method}`);
  }
}
