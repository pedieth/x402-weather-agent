// Two more discovery manifests, both plain JSON and free:
//
//   GET /.well-known/agent.json  Open 402 / agent.json v1.4 capability manifest
//                                (https://agentinternetruntime.com/spec/agent-json).
//                                The Open 402 Directory (github.com/ArcedeDev/open-402)
//                                crawls this path nightly and lists a domain as
//                                "verified" once it validates with agent-json-validate.
//   GET /api/manifest            Entangle x402market manifest
//                                (https://entangleit.com/x402market/standard): name,
//                                baseUrl, network and tools[]; the registry calls the
//                                first paid tool and checks its 402 PAYMENT-REQUIRED.
//
// Prices, networks, assets and payTo come from src/config.ts, the same values the
// payment middleware charges, so the manifests cannot drift from the live 402s.
// /.well-known/agent-card.json (A2A) is a separate route and is not changed.
import {
  BASE_FACILITATOR_URL,
  BASE_USDC,
  BRIEFING_PRICE,
  CANONICAL_ORIGIN,
  FACILITATOR_URL,
  IS_MAINNET,
  MARKET_BRIEF_PRICE,
  NETWORK,
  BASE_NETWORK,
  SIGNAL_ALL_PRICE,
  SIGNAL_MARKET_PRICE,
  USDC,
  USDT,
} from "./config.js";
import { AGENT_ID, REGISTRATION_PATH } from "./registration.js";

export const AGENT_JSON_VERSION = "1.4";
export const AGENT_JSON_PATH = "/.well-known/agent.json";
export const ENTANGLE_MANIFEST_PATH = "/api/manifest";

// USDC/USDT have 6 decimals; config prices are base units ("10000" = $0.01).
const usd = (baseUnits: string) => Number(baseUnits) / 1_000_000;

// The paid routes, one place. Endpoints are relative to the origin.
const PAID = [
  {
    name: "get_weather_briefing",
    endpoint: "/briefing",
    price: BRIEFING_PRICE,
    description:
      "Two-day weather briefing for any city worldwide: current temperature, today's and tomorrow's high and low, rain chance or expected rain. Data: US National Weather Service and MET Norway. The same data is free and rate limited at /weather.",
    parameters: {
      city: { type: "string", required: false, description: "Any city name worldwide, optionally with a country or US state (e.g. London, \"Paris,FR\", \"Springfield,IL\"). Default NYC." },
    },
  },
  {
    name: "get_market_brief",
    endpoint: "/market-brief",
    price: MARKET_BRIEF_PRICE,
    description:
      "Polymarket highest-temperature brief for one city, read at the airport station the market settles on: observed high so far today (METAR), forecast high, the brackets with current prices, and which bracket each high falls in. Informational only, not financial advice.",
    parameters: {
      city: { type: "string", required: false, description: "A city with an active Polymarket highest-temperature market (list: /settlement/cities). Default NYC." },
    },
  },
  {
    name: "get_weather_market_probabilities",
    endpoint: "/signal/weather-markets",
    price: SIGNAL_ALL_PRICE,
    description:
      "Agent vs market for every active Polymarket highest-temperature market (local today and the next two days): the agent's probability for each bracket from the settlement-station forecast, the market's implied probability, and the difference. Experimental; a free public scoreboard compares agent and market at /scoreboard. Not financial advice.",
    parameters: {},
  },
  {
    name: "get_market_probabilities",
    endpoint: "/signal/{marketId}",
    price: SIGNAL_MARKET_PRICE,
    description:
      "Agent vs market for one Polymarket highest-temperature market, by event slug (e.g. highest-temperature-in-nyc-on-december-22-2026): the agent's probability for each bracket, the market's implied probability, and the difference. Experimental. Not financial advice.",
    parameters: {
      marketId: { type: "string", required: true, description: "Polymarket event slug of an active highest-temperature market (path parameter; active slugs: /settlement/today)." },
    },
  },
] as const;

const FREE = [
  {
    name: "get_settlement_today",
    endpoint: "/settlement/today",
    description:
      "Free settlement facts for every Polymarket highest-temperature market whose local day is today: settlement station and rules, observed max so far, ruled-out brackets, hours left, favourite, data freshness and risks. Rate limited.",
    parameters: {},
  },
  {
    name: "get_settlement_status",
    endpoint: "/settlement",
    description: "Free settlement facts for one Polymarket highest-temperature market, by city, station id or event slug. Rate limited.",
    parameters: {
      city: { type: "string", required: false, description: "City name or station id (give city or market)." },
      date: { type: "string", required: false, description: "YYYY-MM-DD, default the station's local today." },
      market: { type: "string", required: false, description: "Polymarket event slug (instead of city)." },
    },
  },
  {
    name: "get_weather",
    endpoint: "/weather",
    description: "Free two-day weather for any city name or latitude/longitude worldwide. Rate limited, 30 a minute.",
    parameters: {
      city: { type: "string", required: false, description: "Any city name (or give lat and lon)." },
      lat: { type: "number", required: false, description: "Latitude." },
      lon: { type: "number", required: false, description: "Longitude." },
    },
  },
] as const;

const host = (origin: string) => new URL(origin).host;

/** agent.json v1.4 networks: lowercase chain names, one entry per accepted asset. */
function x402Networks(basePayments: boolean) {
  const celo = IS_MAINNET ? "celo" : "celo-sepolia";
  const out: { network: string; asset: string; contract: string; facilitator: string }[] = [];
  if (basePayments) out.push({ network: "base", asset: "USDC", contract: BASE_USDC, facilitator: BASE_FACILITATOR_URL });
  out.push({ network: celo, asset: "USDC", contract: USDC, facilitator: FACILITATOR_URL });
  // Sepolia has no USDT (config falls back to USDC there), so list it on mainnet only.
  if (IS_MAINNET) out.push({ network: celo, asset: "USDT", contract: USDT, facilitator: FACILITATOR_URL });
  return out;
}

/**
 * Open 402 agent.json (spec v1.4). `origin` is the canonical public origin,
 * never the request host: the spec requires `origin` to equal the domain the
 * directory crawls (x402-weather-agent.onrender.com).
 */
export function openAgentJson(payTo: string, basePayments: boolean, origin: string = CANONICAL_ORIGIN) {
  const networks = x402Networks(basePayments);
  const priceNetworks = [...new Set(networks.map((n) => n.network))];
  const pay = basePayments ? "USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "USDC or USDT on Celo" : "USDC on Celo Sepolia";
  return {
    version: AGENT_JSON_VERSION,
    origin: host(origin),
    payout_address: payTo,
    display_name: "x402 Weather Agent",
    description: `Weather briefings for any city and Polymarket highest-temperature market data, paid per request over x402 (${pay}): briefing $0.01, market brief $0.03, agent vs market probabilities $0.05 for all markets or $0.02 for one. Free settlement checker, any-city weather and MCP server. Not financial advice.`,
    payments: { x402: { networks } },
    intents: [
      ...PAID.map((p) => ({
        name: p.name,
        description: p.description,
        endpoint: p.endpoint,
        method: "GET",
        ...(Object.keys(p.parameters).length ? { parameters: p.parameters } : {}),
        returns: { type: "object", description: "JSON" },
        price: { amount: usd(p.price), currency: "USDC", model: "per_call", network: priceNetworks.length === 1 ? priceNetworks[0] : priceNetworks },
      })),
      ...FREE.map((f) => ({
        name: f.name,
        description: f.description,
        endpoint: f.endpoint,
        method: "GET",
        ...(Object.keys(f.parameters).length ? { parameters: f.parameters } : {}),
        returns: { type: "object", description: "JSON" },
        price: { amount: 0, currency: "USDC", model: "per_call" },
      })),
    ],
    extensions: {
      x402_weather_agent: {
        x402_manifest: `${origin}/.well-known/x402`,
        openapi: `${origin}/openapi.json`,
        mcp: `${origin}/mcp`,
        a2a_agent_card: `${origin}/.well-known/agent-card.json`,
        erc8004: { agent_id: AGENT_ID, registration: `${origin}${REGISTRATION_PATH}` },
        llms_txt: `${origin}/llms.txt`,
        terms: `${origin}/terms`,
        docs: "https://github.com/pedieth/x402-weather-agent",
      },
    },
  };
}

/**
 * Entangle x402market manifest. `network` is the first network the 402 offers
 * (Base when on, else Celo); prices are not in sats, so priceSats is 0 and
 * paid: true marks the paid tools, with the USDC price alongside. Only concrete
 * paths are listed as tools (the registry quotes each one by calling it), so
 * /signal/{marketId} is described in the all-markets tool instead.
 */
export function entangleManifest(basePayments: boolean, origin: string = CANONICAL_ORIGIN) {
  const network = basePayments ? BASE_NETWORK : NETWORK;
  return {
    name: "x402-weather-agent",
    baseUrl: origin,
    network,
    networks: basePayments ? [BASE_NETWORK, NETWORK] : [NETWORK],
    description: "Weather briefings for any city and Polymarket highest-temperature market data, paid per request over x402 v2 (exact scheme) in USDC on Base, or USDC or USDT on Celo.",
    tools: [
      ...PAID.filter((p) => !p.endpoint.includes("{")).map((p) => ({
        name: p.name,
        method: "GET",
        path: `${origin}${p.endpoint}`,
        paid: true,
        priceSats: 0,
        priceUsdc: usd(p.price).toFixed(2),
        description: p.name === "get_weather_market_probabilities" ? `${p.description} One market: GET ${origin}/signal/{marketId} ($${usd(SIGNAL_MARKET_PRICE).toFixed(2)}).` : p.description,
        ...("city" in p.parameters ? { query: "city" } : {}),
      })),
      ...FREE.map((f) => ({ name: f.name, method: "GET", path: `${origin}${f.endpoint}`, paid: false, priceSats: 0, description: f.description })),
      { name: "health", method: "GET", path: `${origin}/health`, paid: false, priceSats: 0, description: "Liveness probe" },
    ],
  };
}
