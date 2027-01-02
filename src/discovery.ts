// Agent discovery surfaces: x402 manifest, A2A agent card, llms.txt, OpenAPI
// and a minimal MCP JSON-RPC endpoint. Plain JSON/text, no extra
// dependencies. Free tools answer directly; paid tools go through the x402
// MCP payment wrapper (src/mcp-paid.ts), which answers them free over MCP up to
// a per-client daily limit (MCP_FREE_DAILY_LIMIT) and asks for x402 after that.
//
// Wording rule for every surface: say plainly what a call answers. The agent's
// own probabilities are "agent vs market", not an "edge" or a "signal": they
// are experimental, and a public scoreboard compares them with the market (see
// /scoreboard). Never claim either side wins. Not financial advice. Not affiliated with Polymarket.
import { MCP_FREE_DAILY_LIMIT } from "./mcp-paid.js";
import { NETWORK, IS_MAINNET, BASE_NETWORK, BASE_PAY_TO } from "./config.js";
import { CITIES } from "./briefing.js";
import { MARKET_CITIES, SETTLEMENT_STATIONS } from "./stations.js";
import { A2A_PROTOCOL_VERSION, REGISTRATION_PATH } from "./registration.js";
import { WeatherInputError } from "./weather.js";
import { SettlementNotFound, SETTLEMENT_DISCLAIMER } from "./settlement.js";
import { HistoryNotFound } from "./settlement-archive.js";
import { settlementAlerts, AlertsInputError, ALERT_TYPES } from "./settlement-alerts.js";
import type { TelegramPublic } from "./telegram.js";

const PAY_BASE = "USDC on Base first, or USDC or USDT on Celo";
const payWords = (basePayments: boolean) => (basePayments ? PAY_BASE : IS_MAINNET ? "USDC or USDT on Celo" : "USDC on Celo Sepolia");

export function x402Manifest(origin: string, payTo: string, accepts: unknown, basePayments = false) {
  return {
    x402Version: 2,
    name: "x402-weather-agent",
    description: basePayments
      ? `Free: settlement facts for every Polymarket highest-temperature market (station, rules, observed max, ruled-out brackets) and two-day weather for any city. Paid per request over x402, ${PAY_BASE}: weather briefing $0.01, market brief $0.03, agent vs market probabilities $0.05 for all markets or $0.02 for one.`
      : `Free: settlement facts for every Polymarket highest-temperature market and two-day weather for any city. Paid per request over x402 on Celo: weather briefing $0.01, market brief $0.03, agent vs market probabilities $0.05 or $0.02.`,
    resources: [
      {
        resource: `${origin}/briefing`,
        type: "http",
        method: "GET",
        description: "Two-day weather briefing for any city worldwide. Query: city.",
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
      { resource: `${origin}/settlement/today`, description: "Free settlement checker for every Polymarket highest-temperature market whose local day is today: settlement station and rules, observed max so far, ruled-out brackets, hours left, market favourite, data freshness and settlement risks. Not financial advice." },
      { resource: `${origin}/settlement?city={city}&date={YYYY-MM-DD}`, description: "Free settlement checker for one market (city name, station id, or ?market=<event slug>)." },
      { resource: `${origin}/settlement/cities`, description: "Free list of every city with an active Polymarket highest-temperature market, its station, unit and open dates." },
      { resource: `${origin}/settlement/alerts?since={ISO time}`, description: "Free settlement alerts since a time (default the last hour): brackets newly ruled out, a max 0.1 °C from a rounding boundary, stale or missing reports, end of the local day near. Stateless; poll with since = the previous until." },
      { resource: `${origin}/settlement/history?city={city}&date={YYYY-MM-DD}`, description: "Free settlement archive: for each resolved Polymarket highest-temperature market, the winning bracket and the station's max for that local day, recorded once a day." },
      { resource: `${origin}/stats`, description: "Free usage counts for the free routes and MCP tools (no IPs stored)." },
      { resource: `${origin}/weather?city={city}`, description: "Free two-day weather for any city name or ?lat=&lon= worldwide (MET Norway, NWS for US places). Rate limited." },
      { resource: `${origin}/sample`, description: "Free sample London briefing, same shape as paid." },
      { resource: `${origin}/scoreboard`, description: "Free agent vs market scoreboard: probabilities at snapshot time, Brier scores, which model made each row. Not financial advice. Not affiliated with Polymarket." },
      { resource: `${origin}/status`, description: "Agent wallets (Celo and Base), identity, session and daily job status." },
      { resource: `${origin}/mcp`, description: "MCP endpoint (streamable HTTP, JSON-RPC): free tools get_settlement_status, get_settlement_alerts, get_settlement_history, list_temperature_markets, get_new_markets, get_weather; x402-paid tools get_weather_briefing ($0.01) and get_market_brief ($0.03)." },
      { resource: `${origin}${REGISTRATION_PATH}`, description: "ERC-8004 registration file." },
    ],
    cities: Object.keys(CITIES),
    anyCity: true,
    payTo,
    network: basePayments ? BASE_NETWORK : NETWORK,
    networks: basePayments ? [BASE_NETWORK, NETWORK] : [NETWORK],
    docs: "https://github.com/pedieth/x402-weather-agent",
  };
}

export function agentCard(origin: string, payTo: string, basePayments = false, telegram?: TelegramPublic) {
  const pay = payWords(basePayments);
  const chainTags = basePayments ? ["base", "celo"] : ["celo"];
  return {
    name: "x402 Weather Agent",
    description: basePayments
      ? `Weather and Polymarket temperature-market data for agents. Free: a settlement checker for every Polymarket highest-temperature market (about 50 cities: station, rules, observed max, ruled-out brackets, risks) and two-day weather for any city worldwide. Paid per request over x402, ${PAY_BASE}: weather briefing $0.01, market brief $0.03, and agent vs market probabilities ($0.05 all markets, $0.02 one). The agent's probabilities are experimental; a free scoreboard compares them with the market's. Not financial advice.`
      : `Weather and Polymarket temperature-market data for agents. Free: a settlement checker for every Polymarket highest-temperature market and two-day weather for any city worldwide. Paid per request over x402 in ${pay}: weather briefing $0.01, market brief $0.03, and agent vs market probabilities ($0.05 all markets, $0.02 one). A free scoreboard shows the agent's probabilities against the market's. Not financial advice.`,
    url: origin,
    protocolVersion: A2A_PROTOCOL_VERSION,
    iconUrl: `${origin}/logo.png`,
    documentationUrl: "https://github.com/pedieth/x402-weather-agent",
    provider: { organization: "pedi", url: "https://github.com/pedieth" },
    version: "1.5.0",
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [
      {
        id: "settlement-checker",
        name: "Polymarket temperature settlement checker (free)",
        description: "For every Polymarket 'Highest temperature in <city>' market: the station and rules it settles on, the highest qualifying observation so far in the station's local day (METAR, or the Hong Kong Observatory), when it was seen, hours left in the local day, brackets already ruled out, the market's favourite, data freshness, and settlement risks such as a reading 0.1 °C from a rounding boundary or missing reports. Free, rate limited. Not financial advice. Not affiliated with Polymarket.",
        tags: ["weather", "polymarket", "settlement", "metar", "prediction-markets", "free"],
        examples: [`GET ${origin}/settlement/today`, `GET ${origin}/settlement?city=London`, `GET ${origin}/settlement/cities`, `GET ${origin}/settlement/history?city=London`, `GET ${origin}/settlement/alerts?since=2026-12-19T09:00:00Z`],
      },
      {
        id: "any-city-weather",
        name: "Any-city weather (free)",
        description: "Current temperature, today's and tomorrow's high and low, and rain for any city name or lat/lon worldwide. MET Norway everywhere, US National Weather Service first for US places. Free, rate limited.",
        tags: ["weather", "forecast", "free"],
        examples: [`GET ${origin}/weather?city=Lagos`, `GET ${origin}/weather?lat=-33.92&lon=18.42`],
      },
      {
        id: "weather-briefing",
        name: "Weather briefing (paid)",
        description: `The same two-day briefing as /weather for any city, as a paid x402 route without the free rate limit. $0.01 in ${pay}.`,
        tags: ["weather", "x402", ...chainTags, "micropayments"],
        examples: [`GET ${origin}/briefing?city=NYC`, `GET ${origin}/sample`],
      },
      {
        id: "market-brief",
        name: "Polymarket temperature market brief (paid)",
        description: `For one city's Polymarket "Highest temperature" market, at the station it settles on: observed high so far today (METAR), forecast high, the brackets with current prices, and which bracket each high falls in. $0.03 in ${pay}. Informational only, not financial advice. Cities: ${MARKET_CITIES.join(", ")}.`,
        tags: ["weather", "polymarket", "metar", "prediction-markets", "x402", ...chainTags],
        examples: [`GET ${origin}/market-brief?city=NYC`, `GET ${origin}/market-brief?city=London`],
      },
      {
        id: "weather-market-signal",
        name: "Agent vs market probabilities (paid)",
        description: `For every active Polymarket "Highest temperature" market (${MARKET_CITIES.join(", ")}; local today and the next two days): the agent's probability for each outcome from the settlement station's forecast (MET Norway, plus NWS for US stations), the market's implied probability, and the difference. Experimental; a free public scoreboard compares the agent with the market (see /scoreboard). $0.05 for all markets, $0.02 for one, in ${pay}. Not a trading signal. Not financial advice. Not affiliated with Polymarket.`,
        tags: ["weather", "polymarket", "probability", "prediction-markets", "x402", ...chainTags],
        examples: [`GET ${origin}/signal/weather-markets`, `GET ${origin}/signal/highest-temperature-in-nyc-on-december-14-2026`],
      },
      {
        id: "scoreboard",
        name: "Agent vs market scoreboard (free)",
        description: "Resolved markets with the agent's and the market's probability at snapshot time, Brier scores for both, the model that made each row, running totals and yesterday's result. Not financial advice. Not affiliated with Polymarket.",
        tags: ["weather", "polymarket", "brier", "forecast-verification"],
        examples: [`GET ${origin}/scoreboard`, `GET ${origin}/scoreboard/yesterday`],
      },
      {
        id: "mcp-tools",
        name: "MCP tools",
        description: "MCP endpoint (streamable HTTP). Free tools: get_settlement_status, get_settlement_alerts, get_settlement_history, list_temperature_markets, get_new_markets, get_weather, list_cities, sample_briefing, payment_info (also under their original names list-cities, sample-briefing, payment-info). x402-paid tools: get_weather_briefing ($0.01) and get_market_brief ($0.03), paid with the x402 MCP transport.",
        tags: ["mcp", "x402", "weather", "polymarket"],
        examples: [`POST ${origin}/mcp {"jsonrpc":"2.0","id":1,"method":"tools/list"}`],
      },
    ],
    endpoints: {
      settlementToday: `${origin}/settlement/today`,
      settlement: `${origin}/settlement?city=London`,
      settlementCities: `${origin}/settlement/cities`,
      settlementHistory: `${origin}/settlement/history`,
      settlementAlerts: `${origin}/settlement/alerts`,
      stats: `${origin}/stats`,
      weather: `${origin}/weather?city=Lagos`,
      briefing: `${origin}/briefing?city=NYC`,
      marketBrief: `${origin}/market-brief?city=NYC`,
      signals: `${origin}/signal/weather-markets`,
      signal: `${origin}/signal/{marketId}`,
      scoreboard: `${origin}/scoreboard`,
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
      // Base first (primary for every paid HTTP route), Celo second, when enabled.
      network: basePayments ? BASE_NETWORK : NETWORK,
      networks: basePayments ? [BASE_NETWORK, NETWORK] : [NETWORK],
      price: basePayments ? "$0.01 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.01 USDC or USDT" : "$0.01 USDC",
      prices: {
        briefing: basePayments ? "$0.01 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.01 USDC or USDT" : "$0.01 USDC",
        marketBrief: basePayments ? "$0.03 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.03 USDC or USDT" : "$0.03 USDC",
        signals: basePayments ? "$0.05 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.05 USDC or USDT" : "$0.05 USDC",
        signal: basePayments ? "$0.02 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.02 USDC or USDT" : "$0.02 USDC",
        settlement: "free",
        weather: "free",
      },
      payTo,
      payToByNetwork: basePayments ? { [BASE_NETWORK]: BASE_PAY_TO, [NETWORK]: payTo } : { [NETWORK]: payTo },
    },
    identity: { standard: "ERC-8004", agentId: 10170, network: NETWORK },
    ...(telegram ? { alerts: { telegram: { channel: telegram.channel, url: telegram.link, description: "Free Telegram channel with settlement alerts: brackets and favourites ruled out by the observed max, rounding edges, missing station reports. The bot answers /city <name> and /cities." } } } : {}),
    disclaimer: "Not financial advice. Not affiliated with Polymarket.",
  };
}

export function llmsTxt(origin: string, basePayments = false, telegram?: TelegramPublic, mcpFreeLimit: number = MCP_FREE_DAILY_LIMIT) {
  const paid = basePayments ? ` (${PAY_BASE})` : "";
  return [
    "# x402 Weather Agent",
    "",
    basePayments
      ? `> Weather and Polymarket temperature-market data for agents. Free: settlement checker for every Polymarket highest-temperature market and two-day weather for any city. Paid per request over x402, ${PAY_BASE}: briefings $0.01, market briefs $0.03, agent vs market probabilities $0.05/$0.02.`
      : "> Weather and Polymarket temperature-market data for agents. Free: settlement checker for every Polymarket highest-temperature market and two-day weather for any city. Paid per request over x402 on Celo for $0.01 USDC or USDT and up.",
    "",
    "## Quick start",
    `- MCP, no key and no wallet: \`claude mcp add --transport http x402-weather ${origin}/mcp?ref=llms\`, or give any MCP client the URL ${origin}/mcp?ref=llms (Streamable HTTP). Server card: ${origin}/.well-known/mcp/server-card.json.`,
    `- Try it free over HTTP: \`curl "${origin}/settlement?city=London"\` (settlement facts) and \`curl "${origin}/weather?city=Lagos"\` (any-city weather). Paid shape preview: ${origin}/sample.`,
    `- Pay per call: \`curl -i "${origin}/briefing?city=NYC"\` answers 402 with the x402 v2 terms (also base64 in the PAYMENT-REQUIRED header). Any x402 client pays and retries in one step, e.g. @x402/fetch wrapFetchWithPayment; the buyer signs an EIP-3009 authorization and pays no gas. Code: https://github.com/pedieth/x402-weather-agent#pay-for-it-x402-client-typescript . No code: ${origin}/buy (any browser wallet).`,
    "",
    "## Free (no payment, 30 requests a minute per client)",
    `- [Settlement checker, all markets today](${origin}/settlement/today): for every Polymarket "Highest temperature in <city>" market whose local day is today (about 50 cities): settlement station and rules (unit, rounding), observed max so far and when, hours left in the local day, brackets already ruled out ("dead"), the market's favourite, last observation time, data freshness, and settlement risks.`,
    `- [Settlement checker, one market](${origin}/settlement?city=London): ?city=<name or station id>&date=YYYY-MM-DD (default: the station's local today), or ?market=<event slug>.`,
    `- [Cities with a market](${origin}/settlement/cities): city, station, unit, time zone and open dates.`,
    `- [Settlement alerts](${origin}/settlement/alerts): what changed since ?since=<ISO time> (default the last hour) in today's markets: brackets newly ruled out by the observed max (and the favourite), a max 0.1 °C from a rounding boundary, stale or missing station reports, under an hour of the local day left. Stateless; each event has its time and a stable id; poll with since = the previous answer's until.`,
    `- [Settlement archive](${origin}/settlement/history?city=London): every resolved market, recorded once a day: the bracket Polymarket resolved and the station's max for that local day as read here, and whether they agree. ?date=YYYY-MM-DD for one day (all cities), ?city= for one city, both for one market; no parameters lists the dates and cities.`,
    `- [Any-city weather](${origin}/weather?city=Lagos): two-day forecast for any city name ("Paris,FR", "Springfield,IL") or ?lat=&lon=; ?unit=C|F. MET Norway, plus NWS first for US places.`,
    `- [Sample briefing](${origin}/sample): London, same JSON shape as paid.`,
    ...(mcpFreeLimit > 0 ? [`- Free via MCP (${origin}/mcp): get_weather_briefing and get_market_brief answer free over MCP, up to ${mcpFreeLimit} calls a day per client (no wallet), then ask for an x402 payment. The paid HTTP x402 routes below are unchanged.`] : []),
    `- [New weather markets](${origin}/markets/new): Polymarket highest-temperature markets opened in the last 7 days, newest first, with the city page and Polymarket links. Feeds: [RSS](${origin}/markets/new.rss), [JSON](${origin}/markets/new.json) (?days=1..14, ?city=).`,
    `- [City pages](${origin}/cities): one indexable page per city with a Polymarket highest-temperature market (${origin}/city/<slug>): today's market status, observed max so far, settlement station and source. [Sitemap](${origin}/sitemap.xml).`,
    ...(telegram ? [`- ${telegram.link ? `[Telegram alerts](${telegram.link})` : `Telegram alerts (${telegram.channel})`}: free channel posting settlement alerts (a bracket or the favourite ruled out by the observed max, a rounding edge, missing station reports); the bot answers /city <name> and /cities.`] : []),
    `- [Usage stats](${origin}/stats): request counts per free route and MCP tool, 429s, and distinct clients per day (no IPs stored).`,
    `- [Scoreboard](${origin}/scoreboard): agent vs market probabilities at snapshot time, Brier scores, the model behind each row (JSON with Accept: application/json; ${origin}/scoreboard/yesterday).`,
    "",
    "## Paid (x402)",
    `- [Paid briefing](${origin}/briefing?city=NYC): $0.01 over x402${paid}. Same data as /weather, any city, no free-tier rate limit.`,
    `- [Paid market brief](${origin}/market-brief?city=NYC): $0.03 over x402${paid}. Polymarket "Highest temperature" brief at the station each market settles on (${MARKET_CITIES.map((c) => `${c} ${SETTLEMENT_STATIONS[c].icao}`).join(", ")}): observed high so far today, forecast high, bracket prices, and which bracket each falls in.`,
    `- [Paid agent vs market probabilities](${origin}/signal/weather-markets): $0.05 over x402${paid} for every active market (or $0.02 for one: ${origin}/signal/<event-slug>). The agent's probability per outcome, the market's implied probability and the difference. The probabilities are experimental; a free public scoreboard at /scoreboard compares the agent with the market, so check it before relying on them.`,
    "",
    "## Notes",
    "- Not financial advice. Not affiliated with Polymarket. Observations are provisional; each market resolves on its own rules and source.",
    `- MCP endpoint: POST ${origin}/mcp (JSON-RPC). Free tools: get_settlement_status, get_settlement_alerts, get_settlement_history, list_temperature_markets, get_new_markets, get_weather, list_cities, sample_briefing, payment_info (also under their original names list-cities, sample-briefing, payment-info). ${mcpFreeLimit > 0 ? `Free via MCP, up to ${mcpFreeLimit} calls a day per client, then x402` : "Paid tools"}: get_weather_briefing $0.01, get_market_brief $0.03.`,
    `- [ERC-8004 registration](${origin}${REGISTRATION_PATH}): agent 10170 on Celo.`,
    `- [Agent status](${origin}/status): wallet balances${basePayments ? " on Celo and Base" : ""}, ERC-8004 identity, session limits, daily job.`,
    `- [x402 discovery manifest](${origin}/.well-known/x402), [agent card](${origin}/.well-known/agent-card.json), [agent.json](${origin}/.well-known/agent.json), [OpenAPI](${origin}/openapi.json), [MCP server card](${origin}/.well-known/mcp/server-card.json).`,
    "- Data: Polymarket gamma API, aviationweather.gov METAR, Iowa Environmental Mesonet (fallback), Hong Kong Observatory open data, MET Norway (CC BY 4.0), US National Weather Service, GeoNames (CC BY 4.0).",
    "",
    "## Source",
    "- [GitHub](https://github.com/pedieth/x402-weather-agent)",
    "",
  ].join("\n");
}

// MCP server card (draft SEP-1649, /.well-known/mcp/server-card.json): lets
// crawlers and clients learn the endpoint, transport and tools without an MCP
// handshake. Static, public, no secrets.
export function mcpServerCard(origin: string, paidTools: readonly { name: string; description: string }[] = [], mcpFreeLimit: number = MCP_FREE_DAILY_LIMIT) {
  const free = MCP_TOOLS.filter((t) => !t.name.includes("-")).map((t: any) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema }));
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json",
    version: "1.0",
    protocolVersion: "2025-06-18",
    serverInfo: { name: "io.github.pedieth/x402-weather-agent", title: "x402 Weather Agent", version: "1.5.0" },
    description: "Polymarket highest-temperature settlement facts and any-city weather for agents. Free tools need no key and no wallet; briefings are free over MCP up to a daily limit, then paid per call over x402.",
    iconUrl: `${origin}/logo.png`,
    documentationUrl: `${origin}/llms.txt`,
    websiteUrl: origin,
    repository: { url: "https://github.com/pedieth/x402-weather-agent", source: "github" },
    transport: { type: "streamable-http", endpoint: `${origin}/mcp` },
    remotes: [{ type: "streamable-http", url: `${origin}/mcp` }],
    authentication: { required: false, schemes: [] },
    capabilities: { tools: { listChanged: false }, resources: {} },
    payments: { protocol: "x402", version: 2, freeCallsPerDay: mcpFreeLimit, manifest: `${origin}/.well-known/x402` },
    tools: [...free, ...paidTools.map((t) => ({ name: t.name, description: t.description }))],
  };
}

// JSON schemas shared by the OpenAPI document and the MCP tool descriptions.
const BRIEFING_SCHEMA = {
  type: "object",
  properties: {
    city: { type: "string" },
    unit: { type: "string", enum: ["F", "C"] },
    generatedAt: { type: "string", format: "date-time" },
    currentTemp: { type: "number" },
    todayMax: { type: "number", description: "Forecast high for the rest of today (local)" },
    todayMin: { type: "number" },
    tomorrowMax: { type: "number" },
    tomorrowMin: { type: "number" },
    precipChanceToday: { type: "number", description: "Percent, NWS only" },
    precipChanceTomorrow: { type: "number" },
    precipMmToday: { type: "number", description: "mm, MET Norway only" },
    precipMmTomorrow: { type: "number" },
    source: { type: "string" },
    attribution: { type: "string" },
    location: {
      type: "object",
      description: "Present for places outside the fixed city list",
      properties: {
        query: { type: "string" },
        name: { type: "string" },
        admin1: { type: "string" },
        country: { type: "string", description: "ISO 3166-1 alpha-2" },
        lat: { type: "number" },
        lon: { type: "number" },
        timezone: { type: "string" },
        matchedBy: { type: "string", enum: ["fixed city list", "name", "name+qualifier", "coordinates"] },
        alternatives: { type: "array", items: { type: "object" }, description: "Other places with the same name, most populous first" },
      },
    },
  },
};

const BRACKET_STATUS_SCHEMA = {
  type: "object",
  properties: {
    label: { type: "string", example: "62-63°F" },
    low: { type: ["number", "null"], description: "Inclusive whole-degree lower bound; null = open-ended" },
    high: { type: ["number", "null"] },
    yesPrice: { type: ["number", "null"] },
    bestBid: { type: ["number", "null"] },
    bestAsk: { type: ["number", "null"] },
    impliedProbability: { type: ["number", "null"], description: "YES prices normalised to sum 1" },
    status: { type: "string", enum: ["dead", "alive", "contains_observed_max"], description: "dead = already ruled out by the observations" },
    deadReason: { type: "string" },
    deadAt: { type: "string", format: "date-time", description: "When the observations first ruled the bracket out" },
  },
};

export const SETTLEMENT_REPORT_SCHEMA = {
  type: "object",
  required: ["marketId", "city", "date", "phase", "settlement", "localDay", "observed", "brackets", "deadBrackets", "favourite", "freshness", "risks"],
  properties: {
    marketId: { type: "string", description: "Polymarket event slug", example: "highest-temperature-in-london-on-december-15-2026" },
    city: { type: "string" },
    date: { type: "string", format: "date", description: "Market date in the station's local time" },
    title: { type: ["string", "null"] },
    url: { type: "string" },
    phase: { type: "string", enum: ["not_started", "in_progress", "day_over"], description: "Where the station's local day is now" },
    settlement: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["metar", "hko", "wunderground", "unknown"] },
        station: { type: ["object", "null"], properties: { id: { type: "string", description: "ICAO id, or HKO" }, name: { type: ["string", "null"] }, lat: { type: ["number", "null"] }, lon: { type: ["number", "null"] }, timezone: { type: "string" }, timezoneSource: { type: "string" } } },
        resolutionSource: { type: ["string", "null"] },
        unit: { type: "string", enum: ["F", "C"] },
        rules: { type: "object", properties: { type: { type: "string" }, unit: { type: "string" }, value: { type: "string" }, rounding: { type: "string" }, conversion: { type: ["string", "null"] }, roundingStated: { type: "boolean" } } },
      },
    },
    localDay: { type: "object", properties: { start: { type: "string", format: "date-time" }, end: { type: "string", format: "date-time" }, timezone: { type: "string" }, hoursLeft: { type: "number" } } },
    observed: {
      type: ["object", "null"],
      properties: {
        maxCelsius: { type: "number" },
        maxMarketValue: { type: "number", description: "The max so far as the market counts it, in the market unit (rounded per the rules; truncated for Hong Kong, see risks)" },
        maxAt: { type: "string", format: "date-time" },
        maxAtLocal: { type: "string" },
        maxPrecision: { type: "string" },
        reportsCounted: { type: "integer" },
        lastObservationAt: { type: "string", format: "date-time" },
        lastObservationAgeMinutes: { type: "integer" },
        latestCelsius: { type: "number" },
        source: { type: "string" },
      },
    },
    brackets: { type: "array", items: BRACKET_STATUS_SCHEMA },
    deadBrackets: { type: "array", items: { type: "string" } },
    observedBracket: { type: ["string", "null"], description: "Bracket that holds the max so far (the final value can only be this or higher)" },
    favourite: { type: ["object", "null"], properties: { label: { type: "string" }, yesPrice: { type: "number" }, impliedProbability: { type: ["number", "null"] }, isDead: { type: "boolean" } } },
    freshness: { type: "object", properties: { generatedAt: { type: "string" }, observationsFetchedAt: { type: ["string", "null"] }, lastObservationAgeMinutes: { type: ["integer", "null"] }, stale: { type: "boolean" } } },
    risks: {
      type: "array",
      items: { type: "object", properties: { code: { type: "string", enum: ["rounding_edge", "whole_degree_reading", "observation_gap", "stale_observations", "no_observations", "hko_provisional", "rounding_unstated", "fallback_source", "wunderground_source", "station_conflict", "unknown_rules", "market_closed", "awaiting_resolution", "late_in_day", "station_changed", "favourite_ruled_out", "dead_bracket_priced", "unreadable_outcomes"] }, note: { type: "string" } } },
    },
    market: { type: "object", properties: { active: { type: ["boolean", "null"] }, closed: { type: ["boolean", "null"] }, volume: { type: ["number", "null"] }, liquidity: { type: ["number", "null"] } } },
  },
};

const COUNTS = { type: "object", additionalProperties: { type: "integer" } };
const USAGE_SUMMARY = { type: "object", properties: { requests: { type: "integer" }, byRoute: COUNTS, rateLimited: COUNTS, unknownTools: { ...COUNTS, description: "MCP tool names clients called that this server does not have (sanitized, capped); not included in requests" } } };
export const USAGE_STATS_SCHEMA = {
  type: "object",
  required: ["generatedAt", "since", "totals", "sinceBoot", "days", "persistence", "privacy"],
  properties: {
    service: { type: "string" },
    generatedAt: { type: "string", format: "date-time" },
    since: { type: "string", format: "date-time", description: "Start of the counted period" },
    bootedAt: { type: "string", format: "date-time" },
    totals: USAGE_SUMMARY,
    sinceBoot: USAGE_SUMMARY,
    days: { type: "array", items: { type: "object", properties: { date: { type: "string", format: "date" }, requests: { type: "integer" }, byRoute: COUNTS, rateLimited: COUNTS, uniqueClients: { type: "integer" } } } },
    persistence: { type: "object", properties: { mode: { type: "string", enum: ["data-branch", "memory"] }, loaded: { type: "boolean" }, lastSnapshotAt: { type: ["string", "null"] }, file: { type: ["string", "null"] }, note: { type: "string" } } },
    counted: { type: "string" },
    privacy: { type: "string" },
    live: { type: "object", description: "Raw counters of this process, read by the snapshot job" },
  },
};
export const ARCHIVE_RECORD_SCHEMA = {
  type: "object",
  properties: {
    marketId: { type: "string" },
    city: { type: "string" },
    citySlug: { type: "string" },
    date: { type: "string", format: "date" },
    url: { type: "string" },
    settlementType: { type: "string", enum: ["metar", "hko", "wunderground", "unknown"] },
    station: { type: ["string", "null"] },
    unit: { type: "string", enum: ["C", "F"] },
    resolutionSource: { type: ["string", "null"] },
    winner: { type: ["string", "null"], description: "Bracket Polymarket resolved; null when void" },
    resolution: { type: "string", enum: ["resolved", "void"] },
    archivedAt: { type: "string", format: "date-time" },
    observed: { type: ["object", "null"], properties: { maxCelsius: { type: "number" }, maxMarketValue: { type: "integer" }, maxAt: { type: "string" }, maxAtLocal: { type: "string" }, precision: { type: "string" }, reportsCounted: { type: "integer" }, source: { type: "string" } } },
    observedBracket: { type: ["string", "null"] },
    agreesWithWinner: { type: ["boolean", "null"] },
    risks: { type: "array", items: { type: "string" } },
    note: { type: "string" },
  },
};
export const ARCHIVE_SCHEMA = {
  type: "object",
  description: "One of: the index (dates, cities), a day (date, markets), a city (city, markets), or one market (market).",
  properties: {
    updatedAt: { type: "string" },
    dates: { type: "array", items: { type: "object", properties: { date: { type: "string" }, count: { type: "integer" }, agree: { type: "integer" }, disagree: { type: "integer" }, noObservation: { type: "integer" } } } },
    cities: { type: "array", items: { type: "object", properties: { city: { type: "string" }, slug: { type: "string" }, station: { type: ["string", "null"] }, count: { type: "integer" }, latest: { type: "string" } } } },
    date: { type: "string" },
    city: { type: "string" },
    count: { type: "integer" },
    markets: { type: "array", items: { $ref: "#/components/schemas/SettlementArchiveRecord" } },
    market: { $ref: "#/components/schemas/SettlementArchiveRecord" },
    method: { type: "string" },
    disclaimer: { type: "string" },
  },
};

export const SETTLEMENT_ALERTS_SCHEMA = {
  type: "object",
  properties: {
    generatedAt: { type: "string", format: "date-time" },
    since: { type: "string", format: "date-time" },
    until: { type: "string", format: "date-time", description: "Pass as since on the next call" },
    sinceClamped: { type: "boolean" },
    count: { type: "integer" },
    marketsChecked: { type: "integer" },
    types: { type: "array", items: { type: "string", enum: [...ALERT_TYPES] } },
    events: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          at: { type: "string", format: "date-time" },
          type: { type: "string", enum: [...ALERT_TYPES] },
          marketId: { type: "string" },
          city: { type: "string" },
          date: { type: "string", format: "date" },
          url: { type: "string" },
          unit: { type: "string", enum: ["C", "F"] },
          bracket: { type: "string" },
          observed: { type: ["object", "null"], properties: { maxCelsius: { type: "number" }, maxMarketValue: { type: "number" }, maxAt: { type: "string" } } },
          hoursLeft: { type: "number" },
          note: { type: "string" },
        },
      },
    },
    how: { type: "string" },
    disclaimer: { type: "string" },
  },
};

// The x402-paid paths in the OpenAPI document. Every other path is free and
// is marked "security": [] so indexers and probes (x402scan) skip it.
export const OPENAPI_PAID_PATHS = ["/briefing", "/market-brief", "/signal/weather-markets", "/signal/{marketId}"];
export const OPENAPI_CONTACT = { name: "pedieth", url: "https://github.com/pedieth/x402-weather-agent", email: "pedi.eth.dao@gmail.com" };

export function openApi(origin: string, basePayments = false) {
  const spec: any = openApiSpec(origin, basePayments);
  spec.info.contact = { ...OPENAPI_CONTACT };
  for (const [path, item] of Object.entries<any>(spec.paths)) {
    if (OPENAPI_PAID_PATHS.includes(path)) continue;
    for (const op of Object.values<any>(item)) if (op && typeof op === "object") op.security = [];
  }
  return spec;
}

function openApiSpec(origin: string, basePayments = false) {
  const free429 = { description: "Rate limited (30 requests a minute per client on free routes)" };
  return {
    openapi: "3.1.0",
    info: {
      title: "x402 Weather Agent",
      version: "1.5.0",
      description: basePayments
        ? `Free settlement checker for Polymarket highest-temperature markets and free any-city weather; paid briefings, market briefs and agent vs market probabilities in ${PAY_BASE}, per request over x402. Not financial advice.`
        : "Free settlement checker for Polymarket highest-temperature markets and free any-city weather; paid weather briefings over x402 on Celo. Not financial advice.",
    },
    servers: [{ url: origin }],
    components: { schemas: { Briefing: BRIEFING_SCHEMA, SettlementReport: SETTLEMENT_REPORT_SCHEMA, BracketStatus: BRACKET_STATUS_SCHEMA, SettlementArchiveRecord: ARCHIVE_RECORD_SCHEMA, SettlementArchive: ARCHIVE_SCHEMA, UsageStats: USAGE_STATS_SCHEMA, SettlementAlerts: SETTLEMENT_ALERTS_SCHEMA } },
    paths: {
      "/settlement/today": {
        get: {
          summary: "Free: settlement facts for every Polymarket highest-temperature market whose local day is today",
          description: "Station and rules each market settles on, observed max so far, hours left, ruled-out brackets, the favourite, freshness and settlement risks. Cached for about 2 minutes. Not financial advice.",
          responses: {
            "200": { description: "All of today's markets", content: { "application/json": { schema: { type: "object", properties: { generatedAt: { type: "string" }, count: { type: "integer" }, coverage: { type: "object" }, markets: { type: "array", items: { $ref: "#/components/schemas/SettlementReport" } }, skipped: { type: "array", items: { type: "object" } }, sources: { type: "array", items: { type: "string" } }, disclaimer: { type: "string" } } } } } },
            "429": free429,
            "502": { description: "Upstream unavailable" },
          },
        },
      },
      "/settlement": {
        get: {
          summary: "Free: settlement facts for one Polymarket highest-temperature market",
          parameters: [
            { name: "city", in: "query", required: false, schema: { type: "string", example: "London" }, description: "City as Polymarket names it, an alias (NYC, LA, SF), or the station id (EGLC)" },
            { name: "date", in: "query", required: false, schema: { type: "string", format: "date" }, description: "Market date; default the station's local today" },
            { name: "market", in: "query", required: false, schema: { type: "string" }, description: "Polymarket event slug instead of city and date" },
          ],
          responses: {
            "200": { description: "One market", content: { "application/json": { schema: { type: "object", properties: { report: { $ref: "#/components/schemas/SettlementReport" }, sources: { type: "array", items: { type: "string" } }, disclaimer: { type: "string" } } } } } },
            "400": { description: "Missing city/market or a bad date" },
            "404": { description: "No such market" },
            "429": free429,
            "502": { description: "Upstream unavailable" },
          },
        },
      },
      "/settlement/alerts": {
        get: {
          summary: "Free: settlement alerts since a time",
          description: "Events in today's Polymarket highest-temperature markets (station-local today) since ?since: bracket_ruled_out and favourite_ruled_out (at = the first reading above the bracket), rounding_edge (the max so far is 0.1 °C from a rounding boundary), stale_observations, no_observations, late_in_day. Stateless, derived from the /settlement/today reports; ids are stable so repeated events can be dropped. Not financial advice.",
          parameters: [{ name: "since", in: "query", required: false, schema: { type: "string", format: "date-time" }, description: "Default one hour ago; clamped to 36 hours" }],
          responses: {
            "200": { description: "Events, newest first", content: { "application/json": { schema: { $ref: "#/components/schemas/SettlementAlerts" } } } },
            "400": { description: "since is not an ISO time or is in the future" },
            "429": free429,
            "502": { description: "Upstream unavailable" },
          },
        },
      },
      "/settlement/cities": { get: { summary: "Free: every city with an active Polymarket highest-temperature market", responses: { "200": { description: "Cities with station, unit, time zone and open dates" }, "429": free429 } } },
      "/markets/new.json": {
        get: {
          summary: "Free: Polymarket highest-temperature markets opened recently, newest first",
          parameters: [
            { name: "days", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 14, default: 7 } },
            { name: "city", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: { "200": { description: "New markets with city, market date, station, unit, opened time, Polymarket URL and city page; empty with unavailable: true when Polymarket cannot be read" }, "429": free429 },
        },
      },
      "/settlement/history": {
        get: {
          summary: "Free: settlement archive of resolved Polymarket highest-temperature markets",
          description: "Recorded once a day after each market resolves: the winning bracket (Polymarket's resolution) and the station's max for that local day as read by this service (routine METARs at the resolution station; Hong Kong has the winner only), the bracket that max falls in, and whether the two agree. No parameters: the archived dates and cities. ?date: every market of that date. ?city: every archived market of that city, newest first. Both: one market. Not financial advice.",
          parameters: [
            { name: "city", in: "query", required: false, schema: { type: "string", example: "London" }, description: "City as Polymarket names it, an alias (NYC, LA, SF), or the station id (EGLC)" },
            { name: "date", in: "query", required: false, schema: { type: "string", format: "date" }, description: "Market date (the station's local date)" },
          ],
          responses: {
            "200": { description: "Archive index, a day, a city, or one market", content: { "application/json": { schema: { $ref: "#/components/schemas/SettlementArchive" } } } },
            "400": { description: "Bad date" },
            "404": { description: "Nothing archived for that city or date" },
            "429": free429,
            "502": { description: "Archive unavailable" },
          },
        },
      },
      "/stats": {
        get: {
          summary: "Free: usage counts for the free routes and MCP tools",
          description: "Requests per free route (/settlement, /settlement/today, /settlement/cities, /settlement/history, /weather, /sample), MCP calls by tool name, 429 answers per route, and distinct clients per UTC day. No IP addresses are stored: distinct clients are counted with salted hashes kept in memory for the day only. Totals add the counts saved on the public scoreboard-data branch to this process's counts since boot; persistence says when the last save was. Cached about 30 seconds.",
          responses: { "200": { description: "Usage counts", content: { "application/json": { schema: { $ref: "#/components/schemas/UsageStats" } } } }, "429": { description: "Rate limited" } },
        },
      },
      "/weather": {
        get: {
          summary: "Free: two-day weather for any city or lat/lon worldwide",
          parameters: [
            { name: "city", in: "query", required: false, schema: { type: "string", example: "Lagos" }, description: "Any city name; add a country or US state to narrow it (Paris,FR; Springfield,IL)" },
            { name: "lat", in: "query", required: false, schema: { type: "number" } },
            { name: "lon", in: "query", required: false, schema: { type: "number" } },
            { name: "unit", in: "query", required: false, schema: { type: "string", enum: ["C", "F"] }, description: "Default: F for US places, C elsewhere" },
          ],
          responses: { "200": { description: "Forecast", content: { "application/json": { schema: { $ref: "#/components/schemas/Briefing" } } } }, "400": { description: "Unknown place or bad coordinates" }, "429": free429, "502": { description: "Forecast source unavailable" } },
        },
      },
      "/sample": { get: { summary: "Free sample London briefing", responses: { "200": { description: "Briefing", content: { "application/json": { schema: { $ref: "#/components/schemas/Briefing" } } } } } } },
      "/briefing": {
        get: {
          summary: "Paid weather briefing for any city (x402, $0.01)",
          description: "Same data as the free /weather, as a paid x402 route without the free rate limit.",
          parameters: [{ name: "city", in: "query", required: false, schema: { type: "string", default: "NYC" }, description: "Any city name worldwide" }],
          responses: {
            "200": { description: "Briefing after payment", content: { "application/json": { schema: { $ref: "#/components/schemas/Briefing" } } } },
            "402": { description: "Payment required (x402 payment requirements in body and headers)" },
            "400": { description: "Unknown city (free, before payment)" },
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
      "/signal/weather-markets": {
        get: {
          summary: "Paid agent vs market probabilities for every active Polymarket temperature market (x402, $0.05)",
          description: "The agent's probability per outcome, the market's implied probability and their difference. Experimental; a free public scoreboard compares the agent with the market (see /scoreboard). Not a trading signal. Not financial advice. Not affiliated with Polymarket.",
          responses: { "200": { description: "Probabilities after payment" }, "402": { description: "Payment required" }, "502": { description: "Upstream unavailable (payment not settled)" } },
        },
      },
      "/signal/{marketId}": {
        get: {
          summary: "Paid agent vs market probabilities for one market (x402, $0.02)",
          parameters: [{ name: "marketId", in: "path", required: true, schema: { type: "string", example: "highest-temperature-in-nyc-on-december-14-2026" } }],
          responses: { "200": { description: "Probabilities after payment" }, "400": { description: "Not an active highest-temperature market id (free, before payment)" }, "402": { description: "Payment required" }, "404": { description: "Market cannot be priced now (payment not settled)" }, "502": { description: "Upstream unavailable (payment not settled)" } },
        },
      },
      "/scoreboard": { get: { summary: "Free agent vs market scoreboard (Brier scores by model, running totals)", responses: { "200": { description: "Scoreboard (HTML for browsers, JSON otherwise)" } } } },
      "/scoreboard/yesterday": { get: { summary: "Free: yesterday's resolved markets and scores", responses: { "200": { description: "Yesterday's result" } } } },
      "/status": { get: { summary: "Agent wallets on Celo and Base, identity, session and daily job status", responses: { "200": { description: "Status" } } } },
      "/ledger": { get: { summary: "x402 sales and purchases on Celo and Base", responses: { "200": { description: "Ledger" } } } },
      "/health": { get: { summary: "Liveness probe", responses: { "200": { description: "OK" } } } },
    },
  };
}

export const MCP_TOOLS = [
  {
    name: "get_settlement_status",
    description:
      "Free. Settlement facts for Polymarket 'Highest temperature in <city>' markets: the station and rules a market settles on, the highest qualifying observation so far in the station's local day and when, hours left, brackets already ruled out, the market's favourite, data freshness and settlement risks. Give a city (or station id) and optionally a date (YYYY-MM-DD, default the station's local today); give no city to get every market whose local day is today. Settlement facts only, no prices or forecast: for the forecast high and live bracket prices in one of the 14 big cities, use get_market_brief. Not financial advice.",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City as Polymarket names it (London, NYC, Seoul, Hong Kong...) or its station id (EGLC). Omit for all of today's markets." },
        date: { type: "string", description: "Market date, YYYY-MM-DD. Default: the station's local today." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_settlement_alerts",
    description:
      "Free. Settlement alerts for Polymarket 'Highest temperature in <city>' markets whose station-local day is today, since a time you give (default the last hour): brackets newly ruled out by the observed max (and the favourite), a max 0.1 °C from a rounding boundary, stale or missing station reports, and less than an hour of the local day left. Each event has the time it happened and a stable id; poll with since = the previous answer's until. Not financial advice.",
    inputSchema: {
      type: "object",
      properties: { since: { type: "string", description: "ISO 8601 time, e.g. 2026-12-19T09:00:00Z. Default: one hour ago; at most 36 hours back." } },
      additionalProperties: false,
    },
  },
  {
    name: "get_settlement_history",
    description:
      "Free. Archive of resolved Polymarket 'Highest temperature in <city>' markets, recorded once a day: the bracket Polymarket resolved and the station's max for that local day as read by this service, and whether they agree. Give a city for its archived markets (newest first), a date (YYYY-MM-DD) for every market of that day, both for one market, or neither for the list of archived dates and cities. Not financial advice.",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City as Polymarket names it (London, NYC, Seoul...) or its station id (EGLC)." },
        date: { type: "string", description: "Market date, YYYY-MM-DD." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_temperature_markets",
    description: "Free. Every city with an active Polymarket highest-temperature market: settlement station, unit, time zone and the dates open now.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_new_markets",
    description: "Free, read-only. Polymarket 'Highest temperature in <city> on <date>' weather markets opened recently (default the last 7 days), newest first: city, market date, settlement station, unit, when the market opened, the Polymarket event URL and this service's city page. Optional days (1 to 14) and city filter. Not financial advice. Not affiliated with Polymarket.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 14, description: "Look-back window in days, default 7." },
        city: { type: "string", description: "Optional city as Polymarket names it (London, NYC, Seoul...), its page slug or station id." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_weather",
    description: "Free. Two-day weather for any city name or lat/lon worldwide: current temperature, today's and tomorrow's high and low, rain chance or expected rain. MET Norway, with the US National Weather Service first for US places. Free and rate limited per client; use this by default. get_weather_briefing returns the same fields; use it only when this tool answers rate limited or you want a metered call.",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "Any city name; add a country or US state to narrow it (\"Paris, FR\", \"Springfield, IL\")" },
        lat: { type: "number" },
        lon: { type: "number" },
        unit: { type: "string", enum: ["C", "F"], description: "Default: F for US places, C elsewhere" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_cities",
    description: "Free. Returns the example city names for the weather tools (they accept any city name worldwide) and the cities get_market_brief covers. For cities with an active Polymarket temperature market and their settlement stations, use list_temperature_markets.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sample_briefing",
    description: "Free. Returns a sample weather briefing for London in exactly the JSON shape get_weather_briefing returns, so an agent can check the fields before paying. No wallet needed.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "payment_info",
    description: "Free, read-only. Returns how to buy a weather briefing for one city over plain HTTP x402 (outside MCP): the /briefing endpoint URL, price, network, accepted tokens and the payTo address, plus the free rate-limited /weather URL for the same data. It pays nothing; to pay inside MCP, call get_weather_briefing.",
    inputSchema: { type: "object", properties: { city: { type: "string", description: "City name for the endpoint URL, optional (default NYC)" } }, additionalProperties: false },
  },
  // Original hyphenated names, kept so existing clients keep working. Same
  // tools as the snake_case names above.
  {
    name: "list-cities",
    description: "Deprecated alias of list_cities, kept so older clients keep working; returns exactly the same result. New clients should call list_cities.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sample-briefing",
    description: "Deprecated alias of sample_briefing, kept so older clients keep working; returns exactly the same result. New clients should call sample_briefing.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "payment-info",
    description: "Deprecated alias of payment_info, kept so older clients keep working; returns exactly the same result. New clients should call payment_info.",
    inputSchema: { type: "object", properties: { city: { type: "string", description: "City name, optional" } }, additionalProperties: false },
  },
];

// MCP tool annotations (spec 2025-03-26+): every free tool only reads public
// data, never changes anything, and can be called again safely. Additive: clients
// that do not know annotations ignore them.
const TOOL_TITLES: Record<string, string> = {
  get_settlement_status: "Polymarket temperature settlement status",
  get_settlement_alerts: "Settlement alerts since a time",
  get_settlement_history: "Resolved temperature markets archive",
  list_temperature_markets: "Active Polymarket temperature markets",
  get_new_markets: "New Polymarket weather markets",
  get_weather: "Two-day weather for any city (free)",
  list_cities: "Example cities and market brief cities",
  sample_briefing: "Sample weather briefing (London)",
  payment_info: "How to pay for a briefing over HTTP x402",
  "list-cities": "list_cities (deprecated alias)",
  "sample-briefing": "sample_briefing (deprecated alias)",
  "payment-info": "payment_info (deprecated alias)",
};
for (const t of MCP_TOOLS as any[]) {
  t.title = TOOL_TITLES[t.name];
  t.annotations = { title: TOOL_TITLES[t.name], readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
}

// snake_case name -> the original hyphenated tool it answers as.
export const MCP_TOOL_ALIASES: Readonly<Record<string, string>> = { list_cities: "list-cities", sample_briefing: "sample-briefing", payment_info: "payment-info" };

// Paid tools (src/mcp-paid.ts) plug in here; without them /mcp serves the free tools only.
export interface PaidMcp {
  tools: readonly { name: string; description: string; inputSchema: unknown }[];
  call: (name: string, args: any, meta: Record<string, unknown> | undefined, ctx?: { client?: string; freeLimit?: number }) => Promise<unknown | undefined>;
  // Free calls per client per UTC day on the paid tools over MCP (0 = paid only).
  freeDailyLimit?: number;
}

// Free tools that read upstream data (src/weather.ts, src/settlement.ts).
export interface FreeMcp {
  weather: (q: { city?: string; lat?: string | number; lon?: string | number; unit?: string }) => Promise<unknown>;
  settlement: (q: { city?: string; date?: string }) => Promise<unknown>;
  settlementAll: () => Promise<unknown>;
  settlementCityList: () => Promise<unknown>;
  settlementHistory?: (q: { city?: string; date?: string }) => Promise<unknown>;
  // Fresh weather markets (src/new-markets.ts); get_new_markets is listed only when wired.
  newMarkets?: (q: { days?: number; city?: string }) => Promise<unknown>;
  now?: () => number;
}

// Public MCP resources. agent-tools://ownership is the Agent Tools
// (agent-tools.cloud/docs/claim) service URL ownership proof:
// {"agentToolsVerify":"<TOKEN>"}. The token is public by design;
// AGENT_TOOLS_MCP_VERIFY overrides the default.
export const AGENT_TOOLS_OWNERSHIP_URI = "agent-tools://ownership";
export const DEFAULT_AGENT_TOOLS_MCP_VERIFY = "atc_PdJFUtvkIodammeABXML8zdIHy92Oy5f";
export function agentToolsMcpToken(raw: string | undefined): string {
  const tok = String(raw ?? "").trim();
  return /^[A-Za-z0-9._:-]{8,200}$/.test(tok) ? tok : DEFAULT_AGENT_TOOLS_MCP_VERIFY;
}
export const MCP_RESOURCES = [
  { uri: AGENT_TOOLS_OWNERSHIP_URI, name: "agent-tools-ownership", title: "Agent Tools ownership proof", description: "Public ownership verification document for the Agent Tools directory.", mimeType: "application/json" },
];

// Tools that need the free upstream readers; listed only when they are wired.
const UPSTREAM_TOOLS = new Set(["get_settlement_status", "get_settlement_alerts", "get_settlement_history", "list_temperature_markets", "get_new_markets", "get_weather"]);
export const ALL_MCP_TOOL_NAMES: readonly string[] = MCP_TOOLS.map((t) => t.name);

export async function handleMcp(body: any, origin: string, payTo: string, briefing: (city: string) => Promise<unknown>, paid?: PaidMcp, free?: FreeMcp, ctx: { client?: string; freeLimit?: number } = {}) {
  const id = body?.id ?? null;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  switch (body?.method) {
    case "initialize":
      return reply({
        protocolVersion: body?.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "x402-weather-agent", version: "1.5.0" },
        instructions: paid?.freeDailyLimit
          ? `Start here: list_temperature_markets (cities with an open market), then get_settlement_status with a city; get_weather for any city's forecast. Free tools: get_settlement_status (Polymarket temperature settlement facts), get_settlement_alerts (what changed since a time), get_settlement_history (resolved markets archive), list_temperature_markets, get_new_markets (markets opened this week), get_weather (any city). Free via MCP, up to ${paid.freeDailyLimit} calls a day per client: get_weather_briefing, get_market_brief (x402 payment after that; the paid HTTP x402 routes /briefing and /market-brief are unchanged). Not financial advice.`
          : "Start here: list_temperature_markets (cities with an open market), then get_settlement_status with a city; get_weather for any city's forecast. Free tools: get_settlement_status (Polymarket temperature settlement facts), get_settlement_alerts (what changed since a time), get_settlement_history (resolved markets archive), list_temperature_markets, get_new_markets (markets opened this week), get_weather (any city). Paid x402 tools: get_weather_briefing, get_market_brief. Not financial advice.",
      });
    case "ping":
      return reply({});
    case "resources/list":
      return reply({ resources: MCP_RESOURCES });
    case "resources/templates/list":
      return reply({ resourceTemplates: [] });
    case "resources/read": {
      const uri = body?.params?.uri;
      if (uri === AGENT_TOOLS_OWNERSHIP_URI) return reply({ contents: [{ uri, mimeType: "application/json", text: JSON.stringify({ agentToolsVerify: agentToolsMcpToken(process.env.AGENT_TOOLS_MCP_VERIFY) }) }] });
      return fail(-32002, `resource not found: ${String(uri ?? "").slice(0, 100)}`);
    }
    case "tools/list":
      return reply({ tools: [...MCP_TOOLS.filter((t) => (UPSTREAM_TOOLS.has(t.name) ? !!free && (t.name !== "get_settlement_history" || !!free.settlementHistory) && (t.name !== "get_new_markets" || !!free.newMarkets) : true)), ...(paid?.tools ?? [])] });
    case "tools/call": {
      const name = typeof body?.params?.name === "string" && MCP_TOOL_ALIASES[body.params.name] ? MCP_TOOL_ALIASES[body.params.name] : body?.params?.name;
      const args = body?.params?.arguments ?? {};
      const text = (value: unknown) => reply({ content: [{ type: "text", text: JSON.stringify(value) }] });
      const toolError = (message: string) => reply({ content: [{ type: "text", text: message }], isError: true });
      if (free && name === "get_weather") {
        try {
          return text(await free.weather({ city: typeof args.city === "string" ? args.city : undefined, lat: args.lat, lon: args.lon, unit: args.unit }));
        } catch (e: any) {
          return toolError(e instanceof WeatherInputError ? e.message : `Forecast unavailable right now: ${String(e?.message ?? e).slice(0, 200)}`);
        }
      }
      if (free && name === "get_settlement_status") {
        try {
          const city = typeof args.city === "string" && args.city.trim() ? args.city : undefined;
          const date = typeof args.date === "string" && args.date.trim() ? args.date.trim() : undefined;
          if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return toolError("date must be YYYY-MM-DD");
          if (!city) return text(await free.settlementAll());
          return text(await free.settlement({ city, date }));
        } catch (e: any) {
          return toolError(e instanceof SettlementNotFound ? `${e.message}. Call list_temperature_markets for the cities. ${SETTLEMENT_DISCLAIMER}` : `Settlement data unavailable right now: ${String(e?.message ?? e).slice(0, 200)}`);
        }
      }
      if (free && name === "get_settlement_alerts") {
        try {
          const since = typeof args.since === "string" && args.since.trim() ? args.since.trim() : undefined;
          return text(await settlementAlerts({ since }, free.settlementAll as any, (free.now ?? Date.now)()));
        } catch (e: any) {
          return toolError(e instanceof AlertsInputError ? e.message : `Settlement data unavailable right now: ${String(e?.message ?? e).slice(0, 200)}`);
        }
      }
      if (free?.settlementHistory && name === "get_settlement_history") {
        try {
          const city = typeof args.city === "string" && args.city.trim() ? args.city.trim() : undefined;
          const date = typeof args.date === "string" && args.date.trim() ? args.date.trim() : undefined;
          if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)))) return toolError("date must be YYYY-MM-DD");
          return text(await free.settlementHistory({ city, date }));
        } catch (e: any) {
          return toolError(e instanceof HistoryNotFound ? `${e.message}. ${SETTLEMENT_DISCLAIMER}` : `Settlement archive unavailable right now: ${String(e?.message ?? e).slice(0, 200)}`);
        }
      }
      if (free && name === "list_temperature_markets") {
        try {
          return text(await free.settlementCityList());
        } catch (e: any) {
          return toolError(`Market list unavailable right now: ${String(e?.message ?? e).slice(0, 200)}`);
        }
      }
      if (free?.newMarkets && name === "get_new_markets") {
        try {
          const days = typeof args.days === "number" || (typeof args.days === "string" && args.days.trim()) ? Number(args.days) : undefined;
          if (days !== undefined && (!Number.isFinite(days) || days < 1 || days > 14)) return toolError("days must be a number from 1 to 14");
          const city = typeof args.city === "string" && args.city.trim() ? args.city.trim().slice(0, 60) : undefined;
          return text(await free.newMarkets({ days, city }));
        } catch (e: any) {
          return toolError(`New market list unavailable right now: ${String(e?.message ?? e).slice(0, 200)}`);
        }
      }
      if (name === "list-cities") return text({ cities: Object.keys(CITIES), anyCity: "Briefings and /weather accept any city name worldwide; these are examples.", marketBriefCities: MARKET_CITIES });
      if (name === "sample-briefing") { const sample = (await briefing("London")) as Record<string, unknown>; return text({ ...sample, sample: true, note: "Free sample briefing for London. Free any-city weather: get_weather. Paid briefings via x402." }); }
      if (name === "payment-info") {
        const city = typeof args.city === "string" ? args.city : "NYC";
        return text({
          endpoint: `${origin}/briefing?city=${encodeURIComponent(city)}`,
          protocol: "x402",
          scheme: "exact",
          network: NETWORK,
          price: IS_MAINNET ? "$0.01 USDC or USDT" : "$0.01 USDC",
          payTo,
          free: `${origin}/weather?city=${encodeURIComponent(city)} answers the same data free, rate limited`,
          note: "Call the endpoint with an x402 client; it answers 402 with payment requirements, then 200 with the briefing after payment.",
        });
      }
      if (paid && typeof name === "string") {
        const meta = body?.params?._meta && typeof body.params._meta === "object" ? body.params._meta : undefined;
        const result = await paid.call(name, args, meta, ctx);
        if (result !== undefined) return reply(result);
      }
      return fail(-32602, `unknown tool: ${name}`);
    }
    default:
      return fail(-32601, `method not found: ${body?.method}`);
  }
}
