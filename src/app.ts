// The seller's HTTP app, built without starting a server so tests can drive it
// in-process (app.fetch / app.request) with a mock facilitator.
//
// Public routes:
//   GET /                -> free, landing page (browsers) or service info JSON (agents)
//   GET /health          -> free, liveness probe (no payment, no network calls)
//   GET /terms           -> free, terms of service, support and refunds (HTML)
//   GET /status          -> free, live agent status read from Celo
//   GET /ledger          -> free, x402 sales and purchases read from Celo
//   GET /sample          -> free sample briefing for London (rate limited)
//   GET /.well-known/x402 -> free, x402 discovery manifest for crawlers and indexes
//   GET /.well-known/agent-card.json -> free, A2A-style agent card
//   GET /.well-known/agent.json -> free, Open 402 agent.json v1.4 manifest (src/agent-json.ts)
//   GET /api/manifest -> free, Entangle x402market manifest (src/agent-json.ts)
//   GET /llms.txt        -> free, agent-readable service summary
//   GET /.well-known/mcp/server-card.json (and /.well-known/mcp.json) -> free, MCP server card
//   GET /openapi.json    -> free, OpenAPI schema
//   GET /weather?city=   -> free, two-day weather for any city or lat/lon worldwide (rate limited)
//   GET /settlement?city=&date= -> free, settlement facts for one Polymarket temperature market (rate limited)
//   GET /settlement/today -> free, the same for every market whose local day is today
//   GET /settlement/cities -> free, every city with an active temperature market
//   GET /stats/sources   -> free, per-directory attribution (?ref=<tag> on /mcp and /), no IPs
//   POST /mcp            -> free, MCP JSON-RPC endpoint: free tools plus x402-paid tools (rate limited)
//   GET /briefing?city=  -> x402-paid, $0.01 USDC on Base (BASE_PAYMENTS), or USDC or USDT on Celo
//   GET /market-brief?city= -> x402-paid, $0.03 USDC on Base (BASE_PAYMENTS), or USDC or USDT
//                           on Celo: Polymarket temperature brief for the market's settlement station
//   GET /.well-known/agent-registration.json -> free, ERC-8004 registration file
//   GET /logo.png, /logo.svg -> free, agent image
//   GET /minipay         -> free, Mini App page for the MiniPay wallet
//   POST /minipay/briefing -> one briefing per verified $0.01 USDT/USDC transfer
//   GET /buy             -> free, buy page for any browser wallet (pays the paid routes over x402)
//   GET /cities          -> free, indexable list of cities with a Polymarket temperature market
//   GET /city/<slug>     -> free, indexable page: today's market status, observed max, station, source
//   GET /sitemap.xml, /robots.txt -> free, for search engines
import { openAgentJson, entangleManifest, AGENT_JSON_PATH, ENTANGLE_MANIFEST_PATH } from "./agent-json.js";
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import type { FacilitatorClient } from "@x402/core/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { builderCodeResourceServerExtension, declareBuilderCodeExtension } from "@x402/extensions/builder-code";
import { readFileSync } from "node:fs";
import { NETWORK, USDC, USDT, USDC_DOMAIN, USDT_DOMAIN, BRIEFING_PRICE, MARKET_BRIEF_PRICE, SIGNAL_ALL_PRICE, SIGNAL_MARKET_PRICE, BUILDER_CODE, BASE_BUILDER_CODE, CANONICAL_ORIGIN, SELLER_PAY_TO, IS_MAINNET, BASE_NETWORK, BASE_USDC, BASE_USDC_DOMAIN, BASE_PAY_TO, basePaymentsEnabled } from "./config.js";
import { createBaseFacilitator, routingFacilitator } from "./facilitator.js";
import { arcConfig, arcAccept, createArcFacilitator, arcPublicInfo, type ArcConfig } from "./arc.js";
import { buildBriefing, CITIES, resolveCity, resolvePlace } from "./briefing.js";
import { buildWeather, WeatherInputError } from "./weather.js";
import { settlementFor, settlementToday, settlementCities, SettlementNotFound, SETTLEMENT_DISCLAIMER, type SettlementReport, type CityListing } from "./settlement.js";
import { settlementAlerts, AlertsInputError } from "./settlement-alerts.js";
import { buildMarketBrief } from "./market.js";
import { MARKET_CITIES, resolveMarketCity, SETTLEMENT_STATIONS } from "./stations.js";
import { createPaidMcpTools } from "./mcp-paid.js";
import { newMarketsList, clampDays, type NewMarketsQuery, type NewMarketsResult } from "./new-markets.js";
import { newMarketsHtml, newMarketsRss, ledgerPageHtml } from "./city-pages.js";
import { cityPageHtml, cityNotFoundHtml, citiesIndexHtml, sitemapXml, robotsTxt, citySlugFromMarketId, CITY_SLUG_RE, CITY_PAGE_CACHE_MS, STATIC_CITY_SLUGS } from "./city-pages.js";
import { registrationFile } from "./registration.js";
import { landingHtml } from "./landing.js";
import { termsHtml } from "./terms.js";
import type { AgentStatus } from "./agent-status.js";
import type { Ledger } from "./ledger.js";
import { unavailableLedger, mergeBase } from "./ledger.js";
import { selfAgentConfig, selfVerifierFor, selfAgentPublic, type SelfAgentConfig } from "./self-agent.js";
import { hasSelfHeaders, quotaKey, type SelfVerifier, type SelfVerification } from "./kit.js";
import { publicUrl } from "./public-url.js";
import { readWeverProof, weverProofContentType } from "./wever-proof.js";
import { miniPayHtml } from "./minipay-page.js";
import { buyHtml } from "./buy-page.js";
import { RedeemedStore, verifyMiniPayPayment, viemChainReader, type ChainReader } from "./minipay.js";
import { x402Manifest, agentCard, llmsTxt, openApi, handleMcp, mcpServerCard } from "./discovery.js";
import { buildSignals, parseMarketId, activeMarketKeys, SIGNAL_DISCLAIMER, type SignalReport } from "./signal.js";
import { readScoreboard, yesterdayResult, type ScoreboardRead } from "./scoreboard.js";
import { scoreboardHtml } from "./scoreboard-page.js";
import { readOnchainCommit, verifyDay } from "./commit.js";
import { unknownToolKey, UsageStats } from "./usage.js";
import { directoryLinks, mcpAttributionKeys, REF_TAGS, webAttributionKeys } from "./attribution.js";
import type { TelegramPublic, TelegramStats } from "./telegram.js";
import { miniAppData, miniAppHtml } from "./mini-app.js";
import { createHistoryReader, HistoryNotFound, type HistoryQuery } from "./settlement-archive.js";
import { ALL_MCP_TOOL_NAMES } from "./discovery.js";
import { PAID_MCP_TOOLS, MCP_FREE_DAILY_LIMIT } from "./mcp-paid.js";

// Free routes: requests per minute per client.
export const FREE_PER_MINUTE = 30;

// One description for the 402 challenge, the bazaar listing and the discovery manifest.
export const BRIEFING_DESCRIPTION = `Two-day weather forecast for any city worldwide, chosen with ?city= (e.g. NYC, London, Toronto, Lagos, or "Paris,FR"). Returns current temperature, today's and tomorrow's high and low, and rain chance or expected rain. Data: US National Weather Service and MET Norway. The same data is free and rate limited at /weather.`;

// Bazaar discovery metadata: how to call /briefing and what it returns.
const BRIEFING_DISCOVERY = declareDiscoveryExtension({
  input: { city: "London" },
  inputSchema: {
    properties: { city: { type: "string", description: "Any city name worldwide, case-insensitive; add a country or US state to narrow it (\"Paris,FR\", \"Springfield,IL\")" } },
    required: ["city"],
  },
  output: {
    example: {
      city: "London",
      unit: "C",
      generatedAt: "2026-12-05T12:00:00.000Z",
      currentTemp: 8,
      todayMax: 10,
      todayMin: 5,
      tomorrowMax: 9,
      tomorrowMin: 4,
      precipMmToday: 1.2,
      precipMmTomorrow: 0.4,
      source: "MET Norway (CC BY 4.0)",
      note: "Paid briefing from the x402 weather agent. Data: MET Norway.",
      attribution: "Data from MET Norway, licensed under CC BY 4.0",
    },
  },
});

export const MARKET_BRIEF_DESCRIPTION = `Polymarket highest-temperature brief for one city (?city=), read at the airport station the market settles on: observed high so far today from METAR, forecast high, the brackets with current prices, and which bracket each high falls in. Informational only, not financial advice.`;

// Bazaar discovery metadata for /market-brief.
const MARKET_BRIEF_DISCOVERY = declareDiscoveryExtension({
  input: { city: "NYC" },
  inputSchema: {
    properties: { city: { type: "string", enum: MARKET_CITIES, description: "City name, case-insensitive" } },
    required: ["city"],
  },
  output: {
    example: {
      city: "NYC",
      date: "2026-12-13",
      timezone: "America/New_York",
      unit: "F",
      station: { icao: "KLGA", name: "New York/La Guardia Arpt", lat: 40.77945, lon: -73.88027, source: "market rules" },
      observed: { high: 44, highCelsius: 6.7, highAt: "2026-12-13T07:51:00.000Z", reports: 3, latestReportAt: "2026-12-13T07:51:00.000Z" },
      forecast: { high: 55, low: 40, source: "US National Weather Service" },
      projectedHigh: 55,
      market: {
        eventSlug: "highest-temperature-in-nyc-on-december-13-2026",
        url: "https://polymarket.com/event/highest-temperature-in-nyc-on-december-13-2026",
        brackets: [{ label: "54-55°F", low: 54, high: 55, unit: "F", yesPrice: 0.815, bestBid: 0.81, bestAsk: 0.82, status: "open" }],
      },
      observedBracket: "45°F or below",
      forecastBracket: "54-55°F",
      projectedBracket: "54-55°F",
      warnings: [],
      disclaimer: "Informational only, not financial advice.",
    },
  },
});

export const SIGNAL_ALL_DESCRIPTION = `Agent vs market for every active Polymarket highest-temperature market (local today and the next two days): the agent's probability for each outcome from the settlement station forecast, the market's implied probability, and the difference. The agent's probabilities are experimental; a free public scoreboard compares them with the market at /scoreboard. Not a trading signal. Not financial advice. Not affiliated with Polymarket.`;
export const SIGNAL_MARKET_DESCRIPTION = `Agent vs market for one Polymarket highest-temperature market, by event slug: the agent's probability for each outcome, the market's implied probability, and the difference. The agent's probabilities are experimental; a free public scoreboard compares them with the market at /scoreboard. Not a trading signal. Not financial advice. Not affiliated with Polymarket.`;

const SIGNAL_OUTCOME_EXAMPLE = { label: "62-63°F", low: 62, high: 63, agentProbability: 0.2743, marketProbability: 0.5419, yesPrice: 0.55, bestBid: 0.53, bestAsk: 0.57, model_minus_market: -0.2676, edge: -0.2676, blendedProbability: 0.5103 };
const SIGNAL_MARKET_EXAMPLE = {
  marketId: "highest-temperature-in-nyc-on-december-14-2026",
  city: "NYC",
  date: "2026-12-14",
  unit: "F",
  url: "https://polymarket.com/event/highest-temperature-in-nyc-on-december-14-2026",
  closesAt: "2026-12-15T05:00:00.000Z",
  leadHours: 33.4,
  observedHigh: null,
  forecast: { high: 61.6, sources: { "MET Norway": 61.2, NWS: 62 }, sigma: 2.88, lead: 1, unit: "F" },
  outcomes: [SIGNAL_OUTCOME_EXAMPLE],
  largest_difference: { label: "60-61°F", model_minus_market: 0.2429, agentProbability: 0.302, marketProbability: 0.0591 },
  warnings: [],
};
const SIGNAL_ALL_DISCOVERY = declareDiscoveryExtension({
  output: { example: { generatedAt: "2026-12-13T19:30:00.000Z", model: "station-blend-gauss-v2", markets: [SIGNAL_MARKET_EXAMPLE], skipped: [], disclaimer: "Not financial advice. Not affiliated with Polymarket." } },
});
const SIGNAL_MARKET_DISCOVERY = declareDiscoveryExtension({
  pathParams: { marketId: "highest-temperature-in-nyc-on-december-14-2026" },
  pathParamsSchema: { properties: { marketId: { type: "string", description: "Polymarket event slug of a highest-temperature market" } }, required: ["marketId"] },
  output: { example: { generatedAt: "2026-12-13T19:30:00.000Z", model: "station-blend-gauss-v2", market: SIGNAL_MARKET_EXAMPLE, disclaimer: "Not financial advice. Not affiliated with Polymarket." } },
} as any);

// ERC-8021 attribution: the agent's builder code in every 402 response.
const BUILDER_CODE_EXTENSION = { "builder-code": declareBuilderCodeExtension(BUILDER_CODE) };

// When the 402 lists Base, the app code is the agent's Base Builder Code so
// CDP's Base settlement attributes the sale to it (CDP copies the payer's
// echoed `a` into the ERC-8021 schema 2 suffix). The Celo enrollment code
// stays declared as a service code. The Celo facilitator appends no suffix,
// so Celo settlements are unaffected either way. Celo-only 402s are unchanged.
export function builderCodeExtension(basePayments: boolean, baseCode: string | null | undefined = BASE_BUILDER_CODE) {
  if (!basePayments || !baseCode) return BUILDER_CODE_EXTENSION;
  return { "builder-code": declareBuilderCodeExtension(baseCode, BUILDER_CODE) };
}

// Service metadata the bazaar catalogs show next to a resource.
const SERVICE_META = {
  serviceName: "x402 Weather Agent",
  iconUrl: `${CANONICAL_ORIGIN}/logo.png`,
};

function acceptsFor(payTo: string, amount: string) {
  return [
    {
      scheme: "exact",
      network: NETWORK,
      payTo,
      price: {
        asset: USDC,
        amount,
        extra: { name: USDC_DOMAIN.name, version: USDC_DOMAIN.version },
      },
    },
    // USDT option on mainnet only (no USDT on Sepolia; the agent holds USDT).
    ...(IS_MAINNET
      ? [
          {
            scheme: "exact",
            network: NETWORK,
            payTo,
            price: {
              asset: USDT,
              amount,
              extra: { name: USDT_DOMAIN.name, version: USDT_DOMAIN.version },
            },
          },
        ]
      : []),
  ];
}

// Paid route accepts (/briefing, /market-brief, /signal): Base USDC first
// (primary), then the Celo options, when BASE_PAYMENTS is on. Flag off:
// exactly the Celo accepts as before. payTo on Base is pinned in config,
// never taken from the request.
// Arc (src/arc.ts, off unless ARC_PAYMENTS is set) is added last, so the
// existing options keep their order and the default stays Base.
function acceptsWithBase(payTo: string, amount: string, basePayments: boolean, arc?: ArcConfig | null) {
  const celo = [...acceptsFor(payTo, amount), ...(arc ? [arcAccept(arc, amount)] : [])];
  if (!basePayments) return celo;
  return [
    {
      scheme: "exact",
      network: BASE_NETWORK,
      payTo: BASE_PAY_TO,
      price: { asset: BASE_USDC, amount, extra: { name: BASE_USDC_DOMAIN.name, version: BASE_USDC_DOMAIN.version } },
    },
    ...celo,
  ];
}

export function buildRoutes(payTo: string = SELLER_PAY_TO, basePayments: boolean = basePaymentsEnabled(), arc?: ArcConfig | null) {
  const BUILDER_CODE_EXTENSION = builderCodeExtension(basePayments);
  const arcTags = arc ? ["arc", "usdc"] : [];
  return {
    "GET /briefing": {
      accepts: acceptsWithBase(payTo, BRIEFING_PRICE, basePayments, arc),
      description: BRIEFING_DESCRIPTION,
      mimeType: "application/json",
      ...SERVICE_META,
      tags: (basePayments ? ["weather", "forecast", "base", "celo", "x402"] : ["weather", "forecast", "celo", "x402"]).concat(arcTags),
      extensions: { ...BRIEFING_DISCOVERY, ...BUILDER_CODE_EXTENSION },
    },
    "GET /market-brief": {
      accepts: acceptsWithBase(payTo, MARKET_BRIEF_PRICE, basePayments, arc),
      description: MARKET_BRIEF_DESCRIPTION,
      mimeType: "application/json",
      ...SERVICE_META,
      tags: (basePayments ? ["weather", "polymarket", "metar", "base", "celo", "x402"] : ["weather", "polymarket", "metar", "celo", "x402"]).concat(arcTags),
      extensions: { ...MARKET_BRIEF_DISCOVERY, ...BUILDER_CODE_EXTENSION },
    },
    // Order matters: the first matching pattern sets the price, so the fixed
    // path comes before the per-market pattern.
    "GET /signal/weather-markets": {
      accepts: acceptsWithBase(payTo, SIGNAL_ALL_PRICE, basePayments, arc),
      description: SIGNAL_ALL_DESCRIPTION,
      mimeType: "application/json",
      ...SERVICE_META,
      tags: (basePayments ? ["weather", "polymarket", "probability", "base", "celo", "x402"] : ["weather", "polymarket", "probability", "celo", "x402"]).concat(arcTags),
      extensions: { ...SIGNAL_ALL_DISCOVERY, ...BUILDER_CODE_EXTENSION },
    },
    "GET /signal/:marketId": {
      accepts: acceptsWithBase(payTo, SIGNAL_MARKET_PRICE, basePayments, arc),
      description: SIGNAL_MARKET_DESCRIPTION,
      mimeType: "application/json",
      ...SERVICE_META,
      tags: (basePayments ? ["weather", "polymarket", "probability", "base", "celo", "x402"] : ["weather", "polymarket", "probability", "celo", "x402"]).concat(arcTags),
      extensions: { ...SIGNAL_MARKET_DISCOVERY, ...BUILDER_CODE_EXTENSION },
    },
  };
}

// Agent image, read once at startup. Missing files just leave the routes 404.
const readAsset = (name: string) => {
  try {
    return readFileSync(new URL(`../assets/${name}`, import.meta.url));
  } catch {
    return null;
  }
};
const LOGO_PNG = readAsset("logo.png");
const LOGO_SVG = readAsset("logo.svg");

export interface AppOptions {
  facilitator: FacilitatorClient;
  // Base payments on the paid routes (BASE_PAYMENTS flag). baseFacilitator is the
  // CDP client; injectable for tests. Base is listed only when the flag is
  // on AND a Base facilitator exists, so it is never advertised unsettleable.
  basePayments?: boolean;
  baseFacilitator?: FacilitatorClient | null;
  payTo?: string;
  briefing?: (city: string) => Promise<unknown>;
  // Polymarket market brief for a city (src/market.ts). Injectable for tests.
  marketBrief?: (city: string) => Promise<unknown>;
  // Weather Agent vs Market signals (src/signal.ts): all active markets, or one
  // market when `only` is given. Injectable for tests.
  signals?: (only?: { city: string; date: string }) => Promise<SignalReport>;
  // Scoreboard read from the data branch (src/scoreboard.ts). Injectable for tests.
  scoreboard?: () => Promise<ScoreboardRead>;
  // Live agent status (balances, identity, session, last daily job). Optional so
  // tests stay offline; the hosted seller passes getAgentStatus.
  status?: () => Promise<AgentStatus | null>;
  // x402 sales and purchases read from Celo. Optional for the same reason.
  ledger?: () => Promise<Ledger | null>;
  // Optional Self Agent ID verification of calling agents (src/self-agent.ts).
  // Default: from the environment (on unless SELF_AGENT_VERIFY=off). A verified
  // agent gets a higher free MCP quota and rate limit; nobody is blocked.
  selfAgent?: { verifier: SelfVerifier | null; config: SelfAgentConfig };
  // Chain reads for MiniPay payment checks. Defaults to viem on Forno; tests
  // pass a fake. `redeemed` and `now` are injectable for the same reason.
  chain?: ChainReader;
  // On-chain commit reads for /scoreboard + /verify. Injectable for tests;
  // commitEnabled defaults to the COMMIT_ONCHAIN env flag. With it off,
  // /scoreboard makes no RPC reads at all.
  commitEnabled?: boolean;
  readCommit?: (day: string) => Promise<{ hash: string; tx: string | null; celoscan: string | null } | null>;
  verify?: (day: string) => Promise<Record<string, unknown>>;
  redeemed?: RedeemedStore;
  now?: () => number;
  // Free routes (src/weather.ts, src/settlement.ts). Injectable for tests.
  weather?: typeof buildWeather;
  settlement?: typeof settlementFor;
  settlementAll?: () => ReturnType<typeof settlementToday>;
  settlementCityList?: () => ReturnType<typeof settlementCities>;
  // Settlement archive reader (src/settlement-archive.ts). Injectable for tests.
  settlementHistory?: (q: HistoryQuery) => Promise<unknown>;
  // Fresh weather markets (src/new-markets.ts): /markets/new, its feeds and the
  // get_new_markets MCP tool. Injectable for tests; the default never throws.
  newMarkets?: (q: NewMarketsQuery) => Promise<NewMarketsResult>;
  // Free-route usage counter behind /stats (src/usage.ts). The hosted seller
  // passes one that reads the saved totals; the default counts in memory.
  usage?: UsageStats;
  // Telegram alerts (src/telegram.ts). Absent when TELEGRAM_BOT_TOKEN or
  // TELEGRAM_CHANNEL is unset: then /stats, llms.txt, the landing page and the
  // agent card are exactly as without it.
  telegram?: { public?: TelegramPublic; stats?: () => TelegramStats };
  // Free calls per client per UTC day on get_weather_briefing and
  // get_market_brief over MCP (src/mcp-paid.ts). Default MCP_FREE_DAILY_LIMIT
  // (env, default 50); 0 keeps them paid only. HTTP x402 routes are unaffected.
  mcpFreeDailyLimit?: number;
  // Arc USDC payments (src/arc.ts, Circle grant M1). Off unless ARC_PAYMENTS
  // is set; arcFacilitator is injectable for tests.
  arc?: ArcConfig | null;
  arcFacilitator?: FacilitatorClient | null;
}

// /.well-known/glama.json for the Glama connector claim, from GLAMA_CLAIM_TOKEN.
// Only well-formed tokens are served; anything else means the route is off.
export function glamaConnectorClaim(raw: string | undefined): { $schema: string; claim: string | string[] } | null {
  const tokens = String(raw ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => /^glama_claim_[A-Za-z0-9_-]{32}$/.test(t))
    .slice(0, 20);
  if (!tokens.length) return null;
  return { $schema: "https://glama.ai/mcp/schemas/connector.json", claim: tokens.length === 1 ? tokens[0] : [...new Set(tokens)] };
}

// Public ownership tokens (Glama connector claim, Agent Tools host claim),
// committed as defaults; the env vars override them.
// Public claim token by design (not a secret), so the secret scanner is told to skip it.
export const DEFAULT_GLAMA_CLAIM_TOKEN = "glama_claim_fqb97xI8s6hyG_9pgd5g6Pq7K9ido-qo"; // gitleaks:allow
export const DEFAULT_AGENT_TOOLS_VERIFY = "atc_rsX-8ugEfyfoqF4W6DK9dJjznSVAfZYM";
export function glamaConnectorClaimOrDefault(raw: string | undefined) {
  return glamaConnectorClaim(raw) ?? glamaConnectorClaim(DEFAULT_GLAMA_CLAIM_TOKEN)!;
}
export function agentToolsVerifyToken(raw: string | undefined): string {
  const tok = String(raw ?? "").trim();
  return /^[A-Za-z0-9._:-]{8,200}$/.test(tok) ? tok : DEFAULT_AGENT_TOOLS_VERIFY;
}

// MCP calls are counted per tool name; only names the server knows become keys.
const KNOWN_MCP_TOOLS = new Set<string>([...ALL_MCP_TOOL_NAMES, ...PAID_MCP_TOOLS.map((t) => t.name)]);
export function mcpUsageKey(body: any): string {
  const method = body?.method;
  if (method === "tools/call") {
    const name = body?.params?.name;
    return typeof name === "string" && KNOWN_MCP_TOOLS.has(name) ? `mcp:${name}` : "mcp:unknown_tool";
  }
  if (method === "initialize" || method === "tools/list") return `mcp:${method}`;
  return "mcp:other";
}
const SETTLEMENT_KEYS: Record<string, string> = { "/settlement": "settlement", "/settlement/today": "settlement/today", "/settlement/cities": "settlement/cities", "/settlement/history": "settlement/history", "/settlement/alerts": "settlement/alerts" };
export const settlementUsageKey = (path: string) => SETTLEMENT_KEYS[path.replace(/\/+$/, "")] ?? "settlement/other";

export function createApp({ facilitator, basePayments = basePaymentsEnabled(), baseFacilitator, payTo = SELLER_PAY_TO, briefing = buildBriefing, marketBrief = (city: string) => buildMarketBrief(city), signals = (only?: { city: string; date: string }) => buildSignals({}, only), scoreboard = () => readScoreboard(), status, ledger, chain, commitEnabled = process.env.COMMIT_ONCHAIN === "true", readCommit = readOnchainCommit, verify = verifyDay, redeemed = new RedeemedStore(), now = Date.now, weather = (q) => buildWeather(q), settlement = (q) => settlementFor(q), settlementAll = () => settlementToday(), settlementCityList = () => settlementCities(), settlementHistory = createHistoryReader(), newMarkets = (q: NewMarketsQuery) => newMarketsList(q), usage = new UsageStats(), telegram, mcpFreeDailyLimit: mcpFreeDaily = MCP_FREE_DAILY_LIMIT, arc = arcConfig(), arcFacilitator, selfAgent }: AppOptions) {
  const selfCfg = selfAgent?.config ?? selfAgentConfig(process.env, mcpFreeDaily);
  const selfVerifier = selfAgent ? selfAgent.verifier : selfVerifierFor(selfCfg);
  const selfInfo = selfAgentPublic({ ...selfCfg, enabled: !!selfVerifier }, mcpFreeDaily);
  // Self Agent ID results for the request being served (keyed by the raw Request).
  const selfResults = new WeakMap<Request, SelfVerification>();
  const baseFac = basePayments ? (baseFacilitator ?? createBaseFacilitator()) : null;
  const baseOn = !!(basePayments && baseFac);
  const arcFac = arc ? (arcFacilitator ?? createArcFacilitator(arc)) : null;
  const arcOn = !!(arc && arcFac);
  const arcNets = arcOn ? [arc!.network] : [];
  const server = new x402ResourceServer(baseOn ? routingFacilitator(facilitator, baseFac!) : facilitator);
  server.register("eip155:*", new ExactEvmScheme());
  server.registerExtension(bazaarResourceServerExtension);
  server.registerExtension(builderCodeResourceServerExtension);
  const paidMcp = createPaidMcpTools({ server, payTo, briefing, marketBrief, freeDailyLimit: mcpFreeDaily, now });

  const app = new Hono();

  // Free routes are registered before the payment middleware and never touch
  // the facilitator, so they answer instantly (Render health checks, judges, agents).
  app.get("/terms", (c) => c.html(termsHtml()));
  // Same network fields as GET /: `network` is the primary payment network
  // (Base when Base payments are on), `networks` lists every one accepted.
  app.get("/health", (c) => c.json({ ok: true, service: "x402-weather-agent", network: baseOn ? BASE_NETWORK : NETWORK, networks: [...(baseOn ? [BASE_NETWORK, NETWORK] : [NETWORK]), ...arcNets], arc: arcPublicInfo(arcOn ? arc! : undefined) }));
  const image = (body: Buffer | null, type: string) => (c: any) =>
    body ? c.body(body, 200, { "content-type": type, "cache-control": "public, max-age=86400" }) : c.json({ error: "not found" }, 404);
  app.get("/logo.png", image(LOGO_PNG, "image/png"));
  app.get("/logo.svg", image(LOGO_SVG, "image/svg+xml"));
  // Root favicon for browsers and x402 indexers (x402scan): the agent logo.
  // The bytes are PNG, so the content type says so (browsers accept a PNG
  // favicon at /favicon.ico).
  app.get("/favicon.ico", image(LOGO_PNG, "image/png"));
  const info = () => ({
    service: "x402-weather-agent",
    network: baseOn ? BASE_NETWORK : NETWORK,
    networks: [...(baseOn ? [BASE_NETWORK, NETWORK] : [NETWORK]), ...arcNets],
    arc: arcPublicInfo(arcOn ? arc! : undefined),
    price: baseOn ? "$0.01 USDC on Base, or USDC or USDT on Celo, per briefing" : IS_MAINNET ? "$0.01 USDC or USDT per briefing" : "$0.01 USDC per briefing",
    prices: {
      "/briefing": baseOn ? "$0.01 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.01 USDC or USDT" : "$0.01 USDC",
      "/market-brief": baseOn ? "$0.03 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.03 USDC or USDT" : "$0.03 USDC",
      "/signal/weather-markets": baseOn ? "$0.05 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.05 USDC or USDT" : "$0.05 USDC",
      "/signal/:marketId": baseOn ? "$0.02 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.02 USDC or USDT" : "$0.02 USDC",
    },
    payTo,
    routes: {
      "GET /": "free - this info (HTML in a browser, JSON otherwise)",
      "GET /settlement/today": "free - settlement facts for every Polymarket highest-temperature market whose local day is today: station and rules, observed max so far, ruled-out brackets, hours left, favourite, freshness, risks (rate limited)",
      "GET /settlement?city=London&date=YYYY-MM-DD": "free - the same for one market (city, station id, or ?market=<event slug>; date defaults to the station's local today)",
      "GET /settlement/cities": "free - every city with an active Polymarket highest-temperature market",
      "GET /settlement/alerts?since=<ISO time>": "free - settlement alerts since a time (default the last hour): brackets newly ruled out (and the favourite), a max 0.1 °C from a rounding boundary, stale or missing reports, under an hour of the local day left; stateless, poll with since = the previous until (rate limited)",
      "GET /settlement/history?city=London&date=YYYY-MM-DD": "free - archive of resolved markets, recorded once a day: the bracket Polymarket resolved and the station's max for that local day, and whether they agree (?date for a whole day, ?city for one city, both for one market, neither for the index)",
      "GET /cities": "free - indexable page listing every city with a Polymarket highest-temperature market, with today's observed max and favourite",
      "GET /city/<slug>": "free - indexable page for one city (e.g. /city/london): today's market status, observed max so far, settlement station and source, links to the Polymarket event, the Mini App and the MCP install snippet",
      "GET /markets/new": "free - indexable page of Polymarket highest-temperature markets opened in the last 7 days, newest first, with links to the city pages and Polymarket",
      "GET /markets/new.rss": "free - RSS 2.0 feed of the same new markets",
      "GET /markets/new.json": "free - JSON of the same new markets (?days=1..14, ?city=)",
      "GET /sitemap.xml": "free - sitemap with the city pages",
      "GET /app": "free - mobile page (Telegram Mini App) with today's markets: station, observed max, hours left, favourite, live and ruled-out brackets, risks",
      "GET /stats": "free - request counts per free route and MCP tool, 429s and distinct clients per day (no IPs stored)",
      "GET /stats/sources": "free - per-directory attribution: MCP initialize and tool calls by ?ref= tag, landing visits by ref, User-Agent family, MCP client name and Referer directory (no IPs stored)",
      "GET /weather?city=Lagos": "free - two-day weather for any city or ?lat=&lon= worldwide (rate limited, 30 a minute)",
      "GET /health": "free - liveness",
      "GET /terms": "free - terms of service, support and refunds",
      "GET /status": "free - wallet balances, ERC-8004 identity and reputation, session limits and the last daily job, read from Celo",
      "GET /ledger": "free - x402 sales and purchases with totals, read from Celo",
      "GET /sample": "free - sample London briefing, same shape as the paid briefing",
      "GET /.well-known/x402": "free - x402 discovery manifest (resources and payment requirements)",
      "GET /.well-known/agent-card.json": "free - A2A agent card",
      "GET /.well-known/agent.json": "free - Open 402 agent.json capability manifest (spec v1.4: intents, prices, x402 networks)",
      "GET /api/manifest": "free - x402market manifest (tools, paths, prices)",
      "GET /.well-known/agent-registration.json": "free - ERC-8004 registration file for agent 10170",
      "GET /llms.txt": "free - agent-readable service summary",
      "GET /.well-known/mcp/server-card.json": "free - MCP server card (endpoint, transport, tools), also at /.well-known/mcp.json",
      "GET /openapi.json": "free - OpenAPI schema",
      "POST /mcp": "MCP JSON-RPC endpoint (streamable HTTP): free tools get_settlement_status, get_settlement_alerts, get_settlement_history, list_temperature_markets, get_new_markets, get_weather, list_cities, sample_briefing, payment_info (also under their original names list-cities, sample-briefing, payment-info); x402-paid tools get_weather_briefing ($0.01) and get_market_brief ($0.03)" + (mcpFreeDaily > 0 ? `, free via MCP for up to ${mcpFreeDaily} calls a day per client (then x402); the HTTP x402 routes are unchanged` : ""),
      "GET /minipay": "free - Mini App page for the MiniPay wallet (pays with a plain $0.01 USDT or USDC transfer)",
      "GET /buy": "free - buy page for MetaMask, Coinbase Wallet or any browser wallet: pays /briefing, /market-brief or /signal/weather-markets over x402 (signed EIP-3009 authorization, no gas)",
      "POST /minipay/briefing": "body {tx, city} - the briefing for a verified $0.01 USDT or USDC transfer to payTo, one per transaction, within 30 minutes",
      "GET /briefing?city=NYC": `x402 payment required (${baseOn ? "$0.01 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.01 USDC or USDT" : "$0.01 USDC"}, scheme exact)`,
      "GET /market-brief?city=NYC": `x402 payment required (${baseOn ? "$0.03 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.03 USDC or USDT" : "$0.03 USDC"}, scheme exact) - Polymarket temperature brief for the market's settlement station`,
      "GET /signal/weather-markets": `x402 payment required (${baseOn ? "$0.05 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.05 USDC or USDT" : "$0.05 USDC"}, scheme exact) - agent vs market: agent probability, market implied probability and their difference for every active Polymarket temperature market (experimental; a free public scoreboard compares agent and market at /scoreboard)`,
      "GET /signal/:marketId": `x402 payment required (${baseOn ? "$0.02 USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "$0.02 USDC or USDT" : "$0.02 USDC"}, scheme exact) - the same for one market, by Polymarket event slug (e.g. /signal/highest-temperature-in-nyc-on-december-14-2026)`,
      "GET /scoreboard": "free - Weather Agent vs Market scoreboard: resolved markets, agent vs market probability at snapshot time, Brier scores and running totals (HTML in a browser, JSON otherwise)",
      "GET /verify?day=YYYY-MM-DD": "free - recompute the day's snapshot hash (RFC 8785 canonical JSON, keccak256) and compare it with the on-chain PredictionCommit on Base and Celo",
      "GET /scoreboard/yesterday": "free - yesterday's (UTC) resolved markets and scores, JSON",
    },
    disclaimer: SIGNAL_DISCLAIMER,
    cities: Object.keys(CITIES),
    marketCities: Object.fromEntries(MARKET_CITIES.map((c) => [c, SETTLEMENT_STATIONS[c].icao])),
    docs: "https://github.com/pedieth/x402-weather-agent",
    terms: "/terms",
    anyCity: "Briefings and /weather take any city name worldwide (GeoNames places with 5,000+ people) or lat/lon; the cities list holds examples.",
    dataSources: ["Polymarket gamma API (settlement rules, prices)", "aviationweather.gov METAR (public domain), IEM archive as fallback", "Hong Kong Observatory open data (/settlement, Hong Kong)", "GeoNames (CC BY 4.0, place names)", "US National Weather Service (public domain)", "MET Norway (CC BY 4.0)", "aviationweather.gov METAR (public domain, /market-brief)", "Polymarket gamma API (market rules and prices, /market-brief, /signal)", "MET Norway and NWS forecast highs at the settlement station (/signal, /scoreboard)"],
  });

  // Browsers get a readable page; agents and curl (no text/html in Accept) get JSON.
  // Status never blocks a page for long: a slow RPC just leaves the section out.
  const withDeadline = async <T>(source: (() => Promise<T | null>) | undefined): Promise<T | null> => {
    if (!source) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([source(), new Promise<null>((r) => (timer = setTimeout(() => r(null), 4000)))]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const readStatus = () => withDeadline(status);
  const readLedger = () => withDeadline(ledger);

  app.get("/status", async (c) => {
    const [s, l] = await Promise.all([readStatus(), readLedger().catch(() => null)]);
    // Who paid, from the ledger (src/demand.ts): independent sales apart from
    // self-tests, the agent's own scheduled purchases and agent-funded payers.
    const demand = l?.demand ? { windowDays: l.demand.windowDays, independent: l.demand.independent, counts: l.demand.counts, byNetwork: l.demand.byNetwork, note: l.demand.note } : undefined;
    return s ? c.json({ ...s, ...(demand ? { demand } : {}), ...(selfInfo ? { selfAgentId: selfInfo } : {}) }) : c.json({ error: "status unavailable" }, 503);
  });

  // Always 200 (v1.4.1): when nothing could be read, the last good copies (or
  // "unavailable" rows) for both networks, marked stale with an asOf note.
  // JSON by default; an HTML page when the request asks for text/html.
  app.get("/ledger", async (c) => {
    let l: Ledger | null = null;
    try {
      l = await readLedger();
    } catch {
      l = null;
    }
    if (!l) {
      try {
        l = unavailableLedger();
      } catch {
        l = mergeBase(null, null);
      }
    }
    const wantsHtml = (c.req.header("accept") ?? "").includes("text/html") && c.req.query("format") !== "json";
    if (wantsHtml) {
      try {
        return c.html(ledgerPageHtml({ ledger: l, links: pageLinks(), generatedAt: new Date(now()).toISOString() }));
      } catch {
        // fall through to JSON
      }
    }
    return c.json(l);
  });

  // MiniPay: no typed-data signing there, so no x402. The page pays with a
  // plain transfer and this route checks it onchain. See src/minipay.ts.
  app.get("/minipay", (c) => c.html(miniPayHtml({ payTo, cities: Object.keys(CITIES) })));
  // Any browser wallet: the page pays the existing x402 routes (same
  // middleware, same facilitator verification). See src/buy-page.ts.
  app.get("/buy", (c) => c.html(buyHtml({ cities: Object.keys(CITIES), marketCities: MARKET_CITIES, basePayments: baseOn })));
  let chainReader = chain;
  app.post("/minipay/briefing", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const tx = typeof body?.tx === "string" ? body.tx.trim() : "";
    const requestedCity = typeof body?.city === "string" ? body.city : "";
    // Any city worldwide: a fixed-list city keeps its canonical name.
    const city = resolveCity(requestedCity) ?? (resolvePlace(requestedCity) ? requestedCity.trim() : undefined);
    if (!city) return c.json({ error: "unknown or missing city", hint: "any city name worldwide, optionally with a country (\"Paris, FR\")", examples: Object.keys(CITIES) }, 400);
    if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) return c.json({ error: "tx must be a 0x-prefixed 32-byte transaction hash" }, 400);
    if (!redeemed.claim(tx)) return c.json({ error: "this payment was already used for a briefing" }, 409);
    chainReader ??= viemChainReader();
    let result;
    try {
      result = await verifyMiniPayPayment(tx, { payTo: payTo as `0x${string}`, chain: chainReader, now });
    } catch {
      result = { ok: false as const, status: 503 as const, error: "could not verify the payment right now" };
    }
    if (!result.ok) {
      redeemed.release(tx);
      return c.json({ error: result.error }, result.status);
    }
    try {
      const out = await briefing(city);
      c.header("x-payment-tx", tx);
      return c.json(out as any);
    } catch (e: any) {
      // Free the payment so the same transaction can be retried.
      redeemed.release(tx);
      return c.json({ error: e.message, retry: "the payment is still valid, send the same tx again" }, 502);
    }
  });

  // Light in-memory rate limit on free routes that can trigger upstream
  // calls, so the sample and MCP tools cannot be used to hammer free APIs.
  const hits = new Map<string, { at: number; n: number }>();
  const limited = (c: any, key?: string, max = 60) => {
    const ip = key ?? (c.req.header("x-forwarded-for") ?? "local").split(",").pop()!.trim();
    const now = Date.now();
    if (hits.size > 10000) for (const [k, v] of hits) if (now - v.at > 60000) hits.delete(k);
    const rec = hits.get(ip);
    if (!rec || now - rec.at > 60000) { hits.set(ip, { at: now, n: 1 }); return false; }
    rec.n += 1;
    return rec.n > max;
  };
  // Client address as the rate limiters see it; usage only keeps a salted hash.
  const clientOf = (c: any) => (c.req.header("x-forwarded-for") ?? "local").split(",").pop()!.trim();
  // MCP caller: a Self-verified agent is counted per human with the higher
  // free quota; everyone else per client address with the default quota.
  const mcpCallContext = (c: any) => {
    const sv = selfResults.get(c.req.raw);
    return sv?.verified ? { client: quotaKey(sv, clientOf(c)), freeLimit: selfCfg.verifiedFreeDailyLimit } : { client: clientOf(c) };
  };
  app.use("/sample", async (c, next) => {
    if (limited(c)) {
      usage.record("429:sample", clientOf(c));
      return c.json({ error: "rate limited, try again in a minute" }, 429);
    }
    usage.record("sample", clientOf(c));
    return next();
  });
  // Self Agent ID (optional): a POST /mcp signed with x-self-agent-* headers is
  // verified against the Self registry before the rate limit, so a verified
  // agent is limited per human at the higher rate. Unsigned requests skip this.
  app.use("/mcp", async (c, next) => {
    if (selfVerifier && c.req.method === "POST" && hasSelfHeaders((n) => c.req.header(n)) && Number(c.req.header("content-length") ?? 0) <= 16384) {
      try {
        const url = new URL(c.req.url);
        const body = await c.req.text(); // cached by Hono; the route reads it again
        const v = await selfVerifier.verify({ method: "POST", pathWithQuery: url.pathname + url.search, body, header: (n) => c.req.header(n) });
        selfResults.set(c.req.raw, v);
        c.header("x-self-agent", v.verified ? `verified; agentId=${v.agentId}` : `unverified; ${v.reason.slice(0, 120)}`);
      } catch {
        // verification never breaks an MCP call
      }
    }
    return next();
  });
  app.use("/mcp", async (c, next) => {
    const sv = selfResults.get(c.req.raw);
    if (sv?.verified ? limited(c, quotaKey(sv, ""), selfCfg.verifiedRatePerMinute) : limited(c)) {
      usage.record("429:mcp", clientOf(c));
      return c.json({ error: "rate limited, try again in a minute" }, 429);
    }
    return next();
  });
  app.use("/stats", async (c, next) => (limited(c) ? c.json({ error: "rate limited, try again in a minute" }, 429) : next()));
  app.get("/stats", async (c) => {
    const [s, l]: [any, Ledger | null] = await Promise.all([usage.stats(), readLedger()]);
    // v1.5.0: paid x402 sales and purchases from the public on-chain ledger
    // next to the request counts, so one call answers "is anyone paying".
    const sales = l
      ? {
          sales: l.totals.sales,
          purchases: l.totals.purchases,
          earnedUsd: l.totals.earned,
          spentUsd: l.totals.spent,
          byNetwork: Object.fromEntries(Object.entries(l.byNetwork ?? {}).map(([k, v]: [string, any]) => [k, { sales: v.sales, purchases: v.purchases, earnedUsd: v.earned, spentUsd: v.spent, stale: !!v.stale }])),
          stale: l.stale,
          ...(l.asOf ? { asOf: l.asOf } : {}),
          source: "on-chain x402 settlements (EIP-3009), see /ledger",
          ...(l.demand ? { independent: l.demand.independent, demand: l.demand.counts } : {}),
        }
      : null;
    const body = { ...s, ...(ledger ? { ledger: sales } : {}), ...(telegram?.stats ? { telegram: telegram.stats() } : {}) };
    return c.json(body as any, 200, { "cache-control": "public, max-age=60" });
  });
  // Per-directory attribution only (src/attribution.ts): which listing sends
  // MCP handshakes, tool calls and visitors. Read-only, no IPs.
  app.use("/stats/sources", async (c, next) => (limited(c) ? c.json({ error: "rate limited, try again in a minute" }, 429) : next()));
  app.get("/stats/sources", async (c) => {
    const s: any = await usage.stats();
    return c.json(
      {
        service: "x402-weather-agent",
        generatedAt: s.generatedAt,
        since: s.since,
        totals: s.totals.attribution,
        days: s.days.map((d: any) => ({ date: d.date, ...d.attribution })),
        links: directoryLinks(CANONICAL_ORIGIN),
        howTo: "Give each directory its own link: MCP clients use /mcp?ref=<tag>, people use /?ref=<tag>. Known tags: " + REF_TAGS.join(", ") + ". Anything else counts as _other; no ref counts as direct. Listings imported from the MCP Registry use the plain /mcp URL, so they show as direct; userAgents, clients and referers help tell them apart.",
        privacy: s.privacy,
      },
      200,
      { "cache-control": "public, max-age=60" },
    );
  });

  app.get("/sample", async (c) => {
    try {
      const sample = (await briefing("London")) as Record<string, unknown>;
      return c.json({ ...sample, sample: true, note: baseOn ? "Free sample briefing for London. Paid briefings cover any city for $0.01 USDC on Base, or USDC or USDT on Celo, via x402." : IS_MAINNET ? "Free sample briefing for London. Paid briefings cover any city for $0.01 USDC or USDT on Celo via x402." : "Free sample briefing for London. Paid briefings cover any city for $0.01 USDC on Celo Sepolia via x402." });
    } catch (e: any) {
      return c.json({ error: e.message }, 502);
    }
  });

  // Free, adoption-first routes: any-city weather and the settlement checker.
  // No payment; their own per-client limit (30 a minute) and cached upstream
  // reads keep the public sources safe.
  const freeHits = new Map<string, { at: number; n: number }>();
  const freeLimited = (c: any) => {
    const ip = (c.req.header("x-forwarded-for") ?? "local").split(",").pop()!.trim();
    const t = Date.now();
    if (freeHits.size > 10000) for (const [k, v] of freeHits) if (t - v.at > 60000) freeHits.delete(k);
    const rec = freeHits.get(ip);
    if (!rec || t - rec.at > 60000) { freeHits.set(ip, { at: t, n: 1 }); return false; }
    rec.n += 1;
    return rec.n > FREE_PER_MINUTE;
  };
  const tooMany = (c: any) => c.json({ error: "rate limited: free routes allow 30 requests a minute per client; try again in a minute", paid: "GET /briefing is the paid x402 route with no rate limit" }, 429, { "retry-after": "60" });
  app.use("/weather", async (c, next) => {
    if (freeLimited(c)) {
      usage.record("429:weather", clientOf(c));
      return tooMany(c);
    }
    usage.record("weather", clientOf(c));
    return next();
  });
  // "/settlement/*" also matches "/settlement" itself in Hono.
  app.use("/settlement/*", async (c, next) => {
    if (freeLimited(c)) {
      usage.record("429:settlement", clientOf(c));
      return tooMany(c);
    }
    usage.record(settlementUsageKey(c.req.path), clientOf(c));
    return next();
  });

  app.get("/weather", async (c) => {
    try {
      const out = await weather({ city: c.req.query("city") ?? c.req.query("q"), lat: c.req.query("lat"), lon: c.req.query("lon"), unit: c.req.query("unit") });
      return c.json(out as any, 200, { "cache-control": "public, max-age=300" });
    } catch (e: any) {
      if (e instanceof WeatherInputError) return c.json({ error: e.message, ...e.hint }, 400);
      return c.json({ error: `forecast unavailable right now (${String(e?.message ?? e).slice(0, 150)})` }, 502);
    }
  });

  app.get("/settlement/today", async (c) => {
    try {
      return c.json((await settlementAll()) as any, 200, { "cache-control": "public, max-age=60" });
    } catch (e: any) {
      return c.json({ error: `settlement data unavailable right now (${String(e?.message ?? e).slice(0, 150)})`, disclaimer: SETTLEMENT_DISCLAIMER }, 502);
    }
  });
  // Free settlement alerts: events since ?since= (ISO; default the last
  // hour), derived statelessly from the cached /settlement/today reports.
  app.get("/settlement/alerts", async (c) => {
    try {
      return c.json((await settlementAlerts({ since: c.req.query("since") }, settlementAll as () => Promise<{ markets: SettlementReport[] }>, now())) as any, 200, { "cache-control": "public, max-age=60" });
    } catch (e: any) {
      if (e instanceof AlertsInputError) return c.json({ error: e.message, disclaimer: SETTLEMENT_DISCLAIMER }, 400);
      return c.json({ error: `settlement data unavailable right now (${String(e?.message ?? e).slice(0, 150)})`, disclaimer: SETTLEMENT_DISCLAIMER }, 502);
    }
  });
  // Telegram Mini App (src/mini-app.ts): the page, and its one compact JSON
  // fetch from the cached /settlement/today reports (free, same limit).
  app.get("/app", (c) => c.html(miniAppHtml(), 200, { "cache-control": "public, max-age=300" }));
  app.get("/app/data", async (c) => {
    if (freeLimited(c)) {
      usage.record("429:app", clientOf(c));
      return tooMany(c);
    }
    usage.record("app/data", clientOf(c));
    try {
      const t = await (settlementAll as () => Promise<{ markets: SettlementReport[] }>)();
      return c.json(miniAppData(t.markets, now()) as any, 200, { "cache-control": "public, max-age=30" });
    } catch (e: any) {
      return c.json({ error: `settlement data unavailable right now (${String(e?.message ?? e).slice(0, 150)})`, disclaimer: SETTLEMENT_DISCLAIMER }, 502);
    }
  });
  // SEO city pages (src/city-pages.ts): /cities, /city/<slug>, sitemap.xml
  // and robots.txt, server-rendered from the cached settlement readers. Each
  // rendered page is kept for a few minutes, so crawlers cost almost nothing.
  const pageCache = new Map<string, { at: number; status: number; body: string; partial?: boolean }>();
  const cachedPage = async (key: string, make: () => Promise<{ status: number; body: string; partial?: boolean }>) => {
    const t = now();
    const hit = pageCache.get(key);
    if (hit && t - hit.at < CITY_PAGE_CACHE_MS) return hit;
    const made = await make();
    const entry = { at: t, ...made };
    // Only good pages are cached long; a degraded one is retried next time.
    if ((made.status === 200 || made.status === 404) && !made.partial) {
      if (pageCache.size > 500) pageCache.clear();
      pageCache.set(key, entry);
    }
    return entry;
  };
  const pageLinks = () => ({ origin: CANONICAL_ORIGIN.replace(/\/$/, ""), telegram: telegram?.public });
  const pageDeadline = async <T>(p: () => Promise<T>, ms = 15000): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([p(), new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)))]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const readCityPageData = async () => {
    const [list, today] = await Promise.all([pageDeadline(() => (settlementCityList as () => Promise<{ cities: CityListing[] }>)()), pageDeadline(() => (settlementAll as () => Promise<{ markets: SettlementReport[] }>)())]);
    return { cities: list?.cities ?? null, markets: today?.markets ?? null };
  };
  const pageHeaders = { "cache-control": "public, max-age=300, s-maxage=300" };
  const partialHeaders = { "cache-control": "public, max-age=30" };
  const seoLimited = async (c: any, next: any) => {
    if (limited(c)) {
      usage.record("429:citypage", clientOf(c));
      return c.text("rate limited, try again in a minute", 429, { "retry-after": "60" });
    }
    return next();
  };
  app.use("/cities", seoLimited);
  app.use("/city/*", seoLimited);
  app.get("/cities", async (c) => {
    const page = await cachedPage("/cities", async () => {
      const { cities, markets } = await readCityPageData();
      const list = (cities ?? []).filter((x) => CITY_SLUG_RE.test(x.slug)).map((x) => ({ slug: x.slug, city: x.city, station: x.station, unit: x.unit }));
      const fallback = cities ? [] : STATIC_CITY_SLUGS.map((slug) => {
        const [name, st] = Object.entries(SETTLEMENT_STATIONS).find(([, v]) => v.polymarketSlug === slug)!;
        return { slug, city: name, station: st.icao, unit: "n/a" };
      });
      return { status: 200, partial: !cities || !markets, body: citiesIndexHtml({ cities: cities ? list : fallback, reports: markets ?? [], links: pageLinks(), generatedAt: new Date(now()).toISOString(), unavailable: !cities || !markets }) };
    });
    return c.html(page.body, page.status as any, page.partial ? partialHeaders : pageHeaders);
  });
  app.get("/city/:slug", async (c) => {
    const slug = String(c.req.param("slug") ?? "").toLowerCase();
    if (!CITY_SLUG_RE.test(slug)) return c.html(cityNotFoundHtml(slug.slice(0, 60), pageLinks(), new Date(now()).toISOString()), 404);
    if (slug !== c.req.param("slug")) return c.redirect(`/city/${slug}`, 301);
    const page = await cachedPage(`/city/${slug}`, async () => {
      const { cities, markets } = await readCityPageData();
      const listing = cities?.find((x) => x.slug === slug) ?? null;
      const report = markets?.find((r) => citySlugFromMarketId(r.marketId) === slug) ?? null;
      const generatedAt = new Date(now()).toISOString();
      if (!listing && !report) {
        // Upstream down: keep known cities up (degraded, not cached); unknown -> 404.
        if (!cities && STATIC_CITY_SLUGS.includes(slug)) {
          const [name, st] = Object.entries(SETTLEMENT_STATIONS).find(([, v]) => v.polymarketSlug === slug)!;
          const fallback: CityListing = { city: name, slug, station: st.icao, type: "metar", unit: "C", timezone: null, dates: [], stale: false };
          return { status: 503, body: cityPageHtml({ slug, listing: fallback, report: null, links: pageLinks(), generatedAt, unavailable: true }) };
        }
        if (!cities) return { status: 503, body: cityNotFoundHtml(slug, pageLinks(), generatedAt) };
        return { status: 404, body: cityNotFoundHtml(slug, pageLinks(), generatedAt) };
      }
      return { status: 200, partial: !markets, body: cityPageHtml({ slug, listing, report, links: pageLinks(), generatedAt, unavailable: !markets }) };
    });
    usage.record("citypage", clientOf(c));
    return c.html(page.body, page.status as any, page.status === 503 ? { "retry-after": "120", "cache-control": "no-store" } : page.partial ? partialHeaders : pageHeaders);
  });
  app.get("/sitemap.xml", async (c) => {
    const page = await cachedPage("/sitemap.xml", async () => {
      const { cities } = await readCityPageData();
      const slugs = [...new Set([...(cities ?? []).map((x) => x.slug).filter((x) => CITY_SLUG_RE.test(x)), ...(cities ? [] : STATIC_CITY_SLUGS)])].sort();
      return { status: 200, partial: !cities, body: sitemapXml(pageLinks().origin, slugs, new Date(now()).toISOString()) };
    });
    return c.body(page.body, 200, { "content-type": "application/xml; charset=utf-8", ...(page.partial ? partialHeaders : pageHeaders) });
  });
  // Fresh weather markets (src/new-markets.ts). Always 200: when Polymarket
  // cannot be read the list is empty and the page says so (not cached long).
  const readNewMarkets = async (q: NewMarketsQuery): Promise<NewMarketsResult> => {
    const t = now();
    const days = clampDays(q.days);
    const empty: NewMarketsResult = { generatedAt: new Date(t).toISOString(), windowDays: days, since: new Date(t - days * 86400_000).toISOString(), count: 0, markets: [], unavailable: true, disclaimer: "Experimental. Not financial advice. Not affiliated with Polymarket." };
    const got = await pageDeadline(() => newMarkets(q));
    return got && Array.isArray(got.markets) ? got : empty;
  };
  app.use("/markets/new", seoLimited);
  app.use("/markets/new.rss", seoLimited);
  app.use("/markets/new.json", seoLimited);
  app.get("/markets/new", async (c) => {
    const page = await cachedPage("/markets/new", async () => {
      const data = await readNewMarkets({});
      return { status: 200, partial: !!data.unavailable, body: newMarketsHtml({ data, links: pageLinks() }) };
    });
    usage.record("markets/new", clientOf(c));
    return c.html(page.body, 200, page.partial ? partialHeaders : pageHeaders);
  });
  app.get("/markets/new.rss", async (c) => {
    const page = await cachedPage("/markets/new.rss", async () => {
      const data = await readNewMarkets({});
      return { status: 200, partial: !!data.unavailable, body: newMarketsRss({ data, links: pageLinks() }) };
    });
    usage.record("markets/new.rss", clientOf(c));
    return c.body(page.body, 200, { "content-type": "application/rss+xml; charset=utf-8", ...(page.partial ? partialHeaders : pageHeaders) });
  });
  app.get("/markets/new.json", async (c) => {
    const days = c.req.query("days");
    const city = c.req.query("city")?.trim().slice(0, 60) || undefined;
    const data = await readNewMarkets({ days: days === undefined ? undefined : clampDays(days), city });
    usage.record("markets/new.json", clientOf(c));
    return c.json(data as any, 200, data.unavailable ? partialHeaders : { "cache-control": "public, max-age=300" });
  });
  app.get("/robots.txt", (c) => c.text(robotsTxt(pageLinks().origin), 200, { "cache-control": "public, max-age=86400" }));

  app.get("/settlement/cities", async (c) => {
    try {
      return c.json((await settlementCityList()) as any, 200, { "cache-control": "public, max-age=300" });
    } catch (e: any) {
      return c.json({ error: `market list unavailable right now (${String(e?.message ?? e).slice(0, 150)})`, disclaimer: SETTLEMENT_DISCLAIMER }, 502);
    }
  });
  app.get("/settlement/history", async (c) => {
    const city = c.req.query("city")?.trim() || undefined;
    const date = c.req.query("date")?.trim() || undefined;
    if (date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)))) return c.json({ error: "date must be YYYY-MM-DD", disclaimer: SETTLEMENT_DISCLAIMER }, 400);
    if (city !== undefined && city.length > 80) return c.json({ error: "city is too long", disclaimer: SETTLEMENT_DISCLAIMER }, 400);
    try {
      return c.json((await settlementHistory({ city, date })) as any, 200, { "cache-control": "public, max-age=600" });
    } catch (e: any) {
      if (e instanceof HistoryNotFound) return c.json({ error: e.message, index: "/settlement/history", disclaimer: SETTLEMENT_DISCLAIMER }, 404);
      return c.json({ error: `settlement archive unavailable right now (${String(e?.message ?? e).slice(0, 150)})`, disclaimer: SETTLEMENT_DISCLAIMER }, 502);
    }
  });
  app.get("/settlement", async (c) => {
    const city = c.req.query("city");
    const date = c.req.query("date");
    const market = c.req.query("market");
    if (!city && !market) return c.json({ error: "give ?city=<name> (optionally &date=YYYY-MM-DD, default the station's local today) or ?market=<event slug>", examples: ["/settlement?city=London", "/settlement?city=NYC&date=2026-12-15", "/settlement/today", "/settlement/cities"], disclaimer: SETTLEMENT_DISCLAIMER }, 400);
    if (date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)))) return c.json({ error: "date must be YYYY-MM-DD", disclaimer: SETTLEMENT_DISCLAIMER }, 400);
    try {
      return c.json((await settlement({ city, date, market })) as any, 200, { "cache-control": "public, max-age=60" });
    } catch (e: any) {
      if (e instanceof SettlementNotFound) return c.json({ error: e.message, cities: "/settlement/cities", disclaimer: SETTLEMENT_DISCLAIMER }, 404);
      return c.json({ error: `settlement data unavailable right now (${String(e?.message ?? e).slice(0, 150)})`, disclaimer: SETTLEMENT_DISCLAIMER }, 502);
    }
  });

  const originOf = (c: any) => new URL(publicUrl(c.req.raw)).origin;
  // /.well-known/x402 is registered once, after the payment middleware below:
  // it merges the discovery manifest with the exact accepts from the live 402.
  app.get("/.well-known/agent-card.json", (c) => c.json(agentCard(originOf(c), payTo, baseOn, telegram?.public)));
  app.get("/.well-known/agent-registration.json", (c) => c.json(registrationFile(CANONICAL_ORIGIN)));
  // Agent Tools (agent-tools.cloud) whole-host claim: the public token from
  // its claim flow as plain text. AGENT_TOOLS_VERIFY overrides the default.
  // Google Search Console ownership file (public verification token).
  app.get("/google2a305e2bb39756e5.html", (c) => c.text("google-site-verification: google2a305e2bb39756e5.html", 200, { "content-type": "text/html; charset=utf-8" }));
  app.get("/.well-known/agent-tools-verify.txt", (c) => c.text(agentToolsVerifyToken(process.env.AGENT_TOOLS_VERIFY), 200, { "cache-control": "no-store" }));
  // Glama connector ownership (https://glama.ai/mcp/schemas/connector.json),
  // at the host root and under /mcp. GLAMA_CLAIM_TOKEN (comma-separated for
  // several) overrides the default token. The token is public by design and
  // holds no personal information.
  const glama = (c: any) => c.json(glamaConnectorClaimOrDefault(process.env.GLAMA_CLAIM_TOKEN), 200, { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
  app.get("/.well-known/glama.json", glama);
  app.get("/mcp/.well-known/glama.json", glama);
  // Open 402 agent.json: origin is always the canonical host (the spec wants the
  // crawled domain), whatever host the request came in on.
  app.get(AGENT_JSON_PATH, (c) => c.json(openAgentJson(payTo, baseOn), 200, { "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" }));
  app.get(ENTANGLE_MANIFEST_PATH, (c) => c.json(entangleManifest(baseOn), 200, { "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" }));
  app.get("/.well-known/wever-router.json", (c) => {
    const proof = readWeverProof();
    if (!proof) return c.text("not found", 404);
    return c.body(proof, 200, { "content-type": weverProofContentType(proof), "cache-control": "no-store" });
  });
  app.get("/llms.txt", (c) => c.text(llmsTxt(originOf(c), baseOn, telegram?.public, mcpFreeDaily)));
  app.get("/openapi.json", (c) => c.json(openApi(originOf(c), baseOn)));
  const serverCard = (c: any) => c.json(mcpServerCard(originOf(c), paidMcp.tools, mcpFreeDaily), 200, { "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" });
  app.get("/.well-known/mcp/server-card.json", serverCard);
  app.get("/.well-known/mcp.json", serverCard);
  // Streamable HTTP: this server sends no server-initiated messages, so the
  // optional GET stream is declined with 405 as the MCP spec allows.
  app.get("/mcp", (c) => c.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "method not allowed: use POST for MCP JSON-RPC" } }, 405, { allow: "POST" }));
  app.post("/mcp", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > 16384) {
      usage.record("mcp:other", clientOf(c));
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "request too large" } }, 413);
    }
    let body: any;
    try { body = await c.req.json(); } catch {
      usage.record("mcp:other", clientOf(c));
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    }
    if (body?.method === "notifications/initialized") return c.body(null, 202);
    const mcpKey = mcpUsageKey(body);
    usage.record(mcpKey, clientOf(c));
    // Per-directory attribution: ref tag, User-Agent family, client name and
    // Referer directory as bucket names only (src/attribution.ts).
    try {
      const attr = mcpAttributionKeys({ method: body?.method, ref: c.req.query("ref"), ua: c.req.header("user-agent"), referer: c.req.header("referer"), clientName: body?.method === "initialize" ? body?.params?.clientInfo?.name : undefined, selfHost: new URL(CANONICAL_ORIGIN).host });
      for (const k of attr) usage.record(k);
      if (body?.method === "initialize" && c.req.query("ref") !== undefined) console.log(`mcp initialize ${attr.join(" ")}`);
    } catch {
      // attribution never breaks an MCP call
    }
    // Which tool names clients try that this server does not have (sanitized
    // and capped in src/usage.ts), so /stats shows what to add.
    if (mcpKey === "mcp:unknown_tool") usage.record(unknownToolKey(body?.params?.name));
    try {
      return c.json(await handleMcp(body, originOf(c), payTo, briefing, paidMcp, { weather, settlement, settlementAll, settlementCityList, settlementHistory, newMarkets: readNewMarkets, now }, mcpCallContext(c)));
    } catch (e: any) {
      return c.json({ jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32000, message: e.message } });
    }
  });

  // Weather Agent vs Market scoreboard (free). Reads the data branch with a
  // short cache; never blocks on it for long and never fails the page.
  const readBoard = async (): Promise<ScoreboardRead | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([scoreboard(), new Promise<null>((r) => (timer = setTimeout(() => r(null), 8000)))]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  app.get("/scoreboard", async (c) => {
    const read = await readBoard();
    if (read && commitEnabled) {
      // Attach each snapshot day's on-chain commit (hash + Celoscan tx).
      // Only when COMMIT_ONCHAIN is on: with the flag off this makes zero
      // RPC reads. Best effort with a short timeout, timer always cleared;
      // the page never waits long on the RPC.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(read.scoreboard.snapshots.slice(0, 31).map(async (s) => {
            const commit = await readCommit(s.day);
            if (commit) { s.commitHash = commit.hash; s.commitTx = commit.tx; s.celoscan = commit.celoscan; }
          })),
          new Promise((r) => (timer = setTimeout(r, 4000))),
        ]);
      } catch { /* commits are decoration; the scoreboard still serves */ }
      finally { clearTimeout(timer); }
    }
    if (!read) return c.json({ error: "scoreboard unavailable right now", disclaimer: SIGNAL_DISCLAIMER }, 503);
    const wantsHtml = (c.req.header("accept") ?? "").includes("text/html") && c.req.query("format") !== "json";
    if (wantsHtml) return c.html(scoreboardHtml(read, now(), { all: IS_MAINNET ? "$0.05 USDC or USDT" : "$0.05 USDC", one: IS_MAINNET ? "$0.02 USDC or USDT" : "$0.02 USDC" }));
    return c.json({ ...read.scoreboard, modelNote: "model is the model live when this board was built; each resolved row's model is the model that made its snapshot, and byModel scores each model separately.", yesterday: yesterdayResult(read.scoreboard, now()), source: read.source, fetchedAt: read.fetchedAt, stale: read.stale, ...(read.note ? { note: read.note } : {}), disclaimer: SIGNAL_DISCLAIMER });
  });
  app.get("/scoreboard/yesterday", async (c) => {
    const read = await readBoard();
    if (!read) return c.json({ error: "scoreboard unavailable right now", disclaimer: SIGNAL_DISCLAIMER }, 503);
    return c.json({ ...yesterdayResult(read.scoreboard, now()), model: read.scoreboard.model, stale: read.stale, disclaimer: SIGNAL_DISCLAIMER });
  });

  app.get("/verify", async (c) => {
    const day = c.req.query("day") ?? new Date(now()).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return c.json({ error: "day must be YYYY-MM-DD" }, 400);
    return c.json({ ...(await verify(day)), disclaimer: SIGNAL_DISCLAIMER });
  });

  app.get("/", async (c) => {
    const wantsHtml = (c.req.header("accept") ?? "").includes("text/html") && c.req.query("format") !== "json";
    if (!wantsHtml) return c.json(info());
    // Landing visits by directory (?ref=<tag>) and Referer directory; bucket names only.
    try {
      for (const k of webAttributionKeys({ ref: c.req.query("ref"), referer: c.req.header("referer"), selfHost: new URL(CANONICAL_ORIGIN).host })) usage.record(k);
    } catch {
      // never breaks the page
    }
    const origin = new URL(publicUrl(c.req.raw)).origin;
    const [st, led] = await Promise.all([readStatus(), readLedger()]);
    return c.html(landingHtml({ network: NETWORK, payTo, cities: Object.keys(CITIES), mainnet: IS_MAINNET, baseUrl: origin, status: st, ledger: led, basePayments: baseOn, telegram: telegram?.public }));
  });

  // Reject unknown cities BEFORE the payment step, so nobody is asked to pay
  // for a briefing the agent cannot produce. Free, no facilitator call.
  app.use("/briefing", async (c, next) => {
    const requested = c.req.query("city");
    if (requested !== undefined && !resolveCity(requested) && !resolvePlace(requested)) {
      return c.json({ error: `unknown city: ${requested.slice(0, 80)}`, hint: "any city name worldwide (GeoNames places with 5,000+ people), optionally with a country or US state, e.g. \"Paris,FR\" or \"Springfield,IL\"", examples: Object.keys(CITIES) }, 400);
    }
    await next();
  });

  // Same for /market-brief: only cities with a Polymarket temperature market.
  app.use("/market-brief", async (c, next) => {
    const requested = c.req.query("city");
    if (requested !== undefined && !resolveMarketCity(requested)) {
      return c.json({ error: `no Polymarket temperature market for: ${requested}`, cities: MARKET_CITIES }, 400);
    }
    await next();
  });

  // /signal/*: only the all-markets path or a market id the engine covers now
  // (a known city, local today to two days ahead). Free 400 otherwise, so
  // nobody is asked to pay for a market the agent cannot price.
  app.use("/signal/*", async (c, next) => {
    const rest = c.req.path.slice("/signal/".length);
    if (rest === "weather-markets") return next();
    const parsed = parseMarketId(rest);
    const active = parsed ? activeMarketKeys(now()).some((k) => k.marketId === rest) : false;
    if (!parsed || !active) {
      return c.json(
        {
          error: parsed ? `market ${rest} is not active (the agent covers each city's local today and the next two days)` : `not a Polymarket highest-temperature market id: ${rest.slice(0, 120)}`,
          example: "/signal/highest-temperature-in-nyc-on-december-14-2026",
          active: activeMarketKeys(now()).map((k) => k.marketId),
          disclaimer: SIGNAL_DISCLAIMER,
        },
        400,
      );
    }
    await next();
  });
  app.get("/signal", (c) => c.json({ error: "use /signal/weather-markets or /signal/<marketId>", disclaimer: SIGNAL_DISCLAIMER }, 404));

  // Report the public URL (https behind Render's proxy) as the x402 `resource`.
  // Only the paid GET routes are rewritten, so no request body is involved.
  const usePublicUrl = async (c: any, next: () => Promise<void>) => {
    const url = publicUrl(c.req.raw);
    if ((c.req.method === "GET" || c.req.method === "HEAD") && url !== c.req.url) c.req.raw = new Request(url, { method: c.req.method, headers: c.req.raw.headers });
    await next();
  };
  app.use("/briefing", usePublicUrl);
  app.use("/market-brief", usePublicUrl);
  app.use("/signal/*", usePublicUrl);

  // x402 v2 carries the payment requirements in the PAYMENT-REQUIRED header and
  // the middleware's JSON body is just {"error":"Payment required"}. Mirror the
  // full requirements (resource, accepts, bazaar and builder-code extensions)
  // into the JSON body too, for crawlers and indexes that only read the body.
  // The header is unchanged and the body keeps its "error" field, so clients
  // see a superset of what they saw before. Browser paywall pages (HTML) are
  // left alone.
  const mirror402 = async (c: any, next: () => Promise<void>) => {
    await next();
    const res: Response | undefined = c.res;
    if (res?.status !== 402) return;
    const header = res.headers.get("payment-required");
    if (!header || !(res.headers.get("content-type") ?? "").includes("application/json")) return;
    try {
      const required = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      // Point buyers at the free preview and the docs before they pay (RFC 8288).
      const o = new URL(c.req.url).origin;
      headers.set("link", `<${o}/sample>; rel="example", <${o}/llms.txt>; rel="describedby"; type="text/plain", <${o}/.well-known/x402>; rel="service-desc"`);
      c.res = new Response(JSON.stringify(required), { status: 402, headers });
    } catch {
      // Leave the original response if the header cannot be decoded.
    }
  };
  app.use("/briefing", mirror402);
  app.use("/market-brief", mirror402);
  app.use("/signal/*", mirror402);

  // Paid paths that list Base USDC first when Base payments are on.
  const BASE_PAID_PATHS = /^\/(briefing|market-brief|signal)(\/|$)/;
  if (arcOn) {
    // Arc on (src/arc.ts): each optional network (Base, Arc) is listed only
    // while its facilitator answers getSupported with its kind, checked per
    // network and cached 60s, so one facilitator being down never blocks the
    // others. Celo is always listed. One middleware per combination, built
    // lazily (building one initializes its routes against getSupported).
    const PAID_PATHS = BASE_PAID_PATHS;
    const checks = new Map<string, { at: number; ok: boolean }>();
    const kindUp = async (fac: FacilitatorClient, network: string) => {
      const hit = checks.get(network);
      if (hit && Date.now() - hit.at < 60_000) return hit.ok;
      let ok = false;
      try {
        const supported: any = await fac.getSupported();
        ok = (supported.kinds ?? []).some((k: any) => k.scheme === "exact" && k.network === network);
      } catch { ok = false; }
      checks.set(network, { at: Date.now(), ok });
      return ok;
    };
    const variants = new Map<string, ReturnType<typeof paymentMiddleware>>();
    const variant = (useBase: boolean, useArc: boolean) => {
      const key = `${useBase ? "b" : ""}${useArc ? "a" : ""}`;
      let mw = variants.get(key);
      if (!mw) {
        const fac = useBase || useArc ? routingFacilitator(facilitator, useBase ? baseFac : null, useArc ? [{ network: arc!.network, client: arcFac! }] : []) : facilitator;
        const srv = new x402ResourceServer(fac);
        srv.register("eip155:*", new ExactEvmScheme());
        srv.registerExtension(bazaarResourceServerExtension);
        srv.registerExtension(builderCodeResourceServerExtension);
        mw = paymentMiddleware(buildRoutes(payTo, useBase, useArc ? arc : null), srv);
        variants.set(key, mw);
      }
      return mw;
    };
    app.use(async (c, next) => {
      const paid = PAID_PATHS.test(c.req.path);
      const [useBase, useArc] = paid ? await Promise.all([baseOn ? kindUp(baseFac!, BASE_NETWORK) : false, kindUp(arcFac!, arc!.network)]) : [false, false];
      return variant(useBase, useArc)(c, next);
    });
  } else if (!baseOn) {
    app.use(paymentMiddleware(buildRoutes(payTo, false), server));
  } else {
    // Base is advertised only while CDP actually answers getSupported
    // with the Base kind. If CDP is down, the paid routes fall back to
    // Celo-only accepts instead of failing route initialization (which
    // would take Celo payments down too). Cached 60s.
    const celoServer = new x402ResourceServer(facilitator);
    celoServer.register("eip155:*", new ExactEvmScheme());
    celoServer.registerExtension(bazaarResourceServerExtension);
    celoServer.registerExtension(builderCodeResourceServerExtension);
    let withBase: ReturnType<typeof paymentMiddleware> | null = null; // lazy: constructing it initializes routes against getSupported
    const celoOnly = paymentMiddleware(buildRoutes(payTo, false), celoServer);
    let baseCheck: { at: number; ok: boolean } | null = null;
    const baseAvailable = async () => {
      if (baseCheck && Date.now() - baseCheck.at < 60_000) return baseCheck.ok;
      let ok = false;
      try {
        const supported: any = await baseFac!.getSupported();
        ok = (supported.kinds ?? []).some((k: any) => k.scheme === "exact" && k.network === BASE_NETWORK);
      } catch { ok = false; }
      baseCheck = { at: Date.now(), ok };
      return ok;
    };
    app.use(async (c, next) => {
      const useBase = BASE_PAID_PATHS.test(c.req.path) && (await baseAvailable());
      if (useBase && !withBase) withBase = paymentMiddleware(buildRoutes(payTo, true), server);
      return (useBase ? withBase! : celoOnly)(c, next);
    });
  }

  // x402 discovery manifest. The accepts are read from the 402 challenge that
  // /briefing itself returns (same middleware, same config), so the manifest
  // can never drift from what a buyer is actually asked to pay. Free: it only
  // probes the paid route without a payment header, nothing is verified or settled.
  app.get("/.well-known/x402", async (c) => {
    const origin = new URL(publicUrl(c.req.raw)).origin;
    // Probe each paid route for its live 402 challenge (no payment header:
    // nothing is verified or settled).
    const challengeAccepts = async (path: string): Promise<unknown[] | null> => {
      const probe = new Request(`${origin}${path}`, { headers: { accept: "application/json" } });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const challenge = await Promise.race([
        Promise.resolve(app.fetch(probe)),
        new Promise<null>((r) => (timer = setTimeout(() => r(null), 8000))),
      ])
        .catch(() => null)
        .finally(() => clearTimeout(timer));
      const header = challenge?.status === 402 ? challenge.headers.get("payment-required") : null;
      if (!header) return null;
      try {
        return JSON.parse(Buffer.from(header, "base64").toString("utf8")).accepts;
      } catch {
        return null;
      }
    };
    // Discovery-manifest fields (name, free resources, cities, payTo, network,
    // docs) from src/discovery.ts. When a probe succeeds, that resource entry
    // is pinned to the exact accepts from the live 402 challenge; if a probe
    // cannot produce a challenge, the manifest falls back to the accepts built
    // from the same route config instead of failing.
    const routes = buildRoutes(payTo, baseOn);
    const manifest = x402Manifest(origin, payTo, routes["GET /briefing"].accepts, baseOn);
    const marketManifest = x402Manifest(origin, payTo, routes["GET /market-brief"].accepts, baseOn);
    const signalAllManifest = x402Manifest(origin, payTo, routes["GET /signal/weather-markets"].accepts, baseOn);
    const signalOneManifest = x402Manifest(origin, payTo, routes["GET /signal/:marketId"].accepts, baseOn);
    const sampleId = activeMarketKeys(now()).find((k) => k.city === "NYC" && k.lead === 1)?.marketId;
    const [briefingAccepts, marketAccepts, signalAllAccepts, signalOneAccepts] = await Promise.all([
      challengeAccepts("/briefing"),
      challengeAccepts("/market-brief"),
      challengeAccepts("/signal/weather-markets"),
      sampleId ? challengeAccepts(`/signal/${sampleId}`) : Promise.resolve(null),
    ]);
    return c.json({
      ...manifest,
      x402Version: 2,
      resources: [
        {
          ...manifest.resources[0],
          resource: `${origin}/briefing`,
          method: "GET",
          description: BRIEFING_DESCRIPTION,
          mimeType: "application/json",
          accepts: briefingAccepts ?? manifest.resources[0].accepts,
        },
        {
          ...marketManifest.resources[0],
          resource: `${origin}/market-brief`,
          method: "GET",
          description: MARKET_BRIEF_DESCRIPTION,
          mimeType: "application/json",
          accepts: marketAccepts ?? marketManifest.resources[0].accepts,
        },
        {
          ...signalAllManifest.resources[0],
          resource: `${origin}/signal/weather-markets`,
          method: "GET",
          description: SIGNAL_ALL_DESCRIPTION,
          mimeType: "application/json",
          accepts: signalAllAccepts ?? signalAllManifest.resources[0].accepts,
        },
        {
          ...signalOneManifest.resources[0],
          resource: `${origin}/signal/{marketId}`,
          method: "GET",
          description: SIGNAL_MARKET_DESCRIPTION,
          mimeType: "application/json",
          accepts: signalOneAccepts ?? signalOneManifest.resources[0].accepts,
        },
      ],
      marketCities: MARKET_CITIES,
    });
  });

  // Upstream failures answer 502, and a market the engine cannot price right
  // now answers 404; the payment is not settled for either.
  app.get("/signal/weather-markets", async (c) => {
    try {
      return c.json((await signals()) as any);
    } catch (e: any) {
      return c.json({ error: String(e?.message ?? e).slice(0, 300), disclaimer: SIGNAL_DISCLAIMER }, 502);
    }
  });
  app.get("/signal/:marketId", async (c) => {
    const id = c.req.param("marketId");
    const parsed = parseMarketId(id)!;
    try {
      const report = await signals(parsed);
      const market = report.markets.find((m) => m.marketId === id);
      if (!market) {
        const reason = report.skipped.find((s) => s.marketId === id)?.reason ?? "market not available";
        return c.json({ error: `cannot price ${id}: ${reason}`, disclaimer: SIGNAL_DISCLAIMER }, 404);
      }
      const { markets: _m, skipped: _s, ...rest } = report;
      return c.json({ ...rest, market });
    } catch (e: any) {
      return c.json({ error: String(e?.message ?? e).slice(0, 300), disclaimer: SIGNAL_DISCLAIMER }, 502);
    }
  });

  app.get("/market-brief", async (c) => {
    const city = resolveMarketCity(c.req.query("city") ?? "NYC") ?? "NYC";
    try {
      return c.json((await marketBrief(city)) as any);
    } catch (e: any) {
      // 502: the payment is not settled when the brief cannot be built.
      return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
    }
  });

  app.get("/briefing", async (c) => {
    const requested = c.req.query("city") ?? "NYC";
    const city = resolveCity(requested) ?? requested.trim();
    try {
      return c.json((await briefing(city)) as any);
    } catch (e: any) {
      return c.json({ error: e.message }, 502);
    }
  });

  return app;
}
