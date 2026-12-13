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
//   GET /llms.txt        -> free, agent-readable service summary
//   GET /openapi.json    -> free, OpenAPI schema
//   POST /mcp            -> free, MCP JSON-RPC endpoint, free tools only (rate limited)
//   GET /briefing?city=  -> x402-paid, $0.01 USDC or USDT on Celo
//   GET /market-brief?city= -> x402-paid, $0.03 USDC or USDT on Celo: Polymarket
//                           temperature brief for the market's settlement station
//   GET /.well-known/agent-registration.json -> free, ERC-8004 registration file
//   GET /logo.png, /logo.svg -> free, agent image
//   GET /minipay         -> free, Mini App page for the MiniPay wallet
//   POST /minipay/briefing -> one briefing per verified $0.01 USDT/USDC transfer
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import type { FacilitatorClient } from "@x402/core/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { builderCodeResourceServerExtension, declareBuilderCodeExtension } from "@x402/extensions/builder-code";
import { readFileSync } from "node:fs";
import { NETWORK, USDC, USDT, USDC_DOMAIN, USDT_DOMAIN, BRIEFING_PRICE, MARKET_BRIEF_PRICE, BUILDER_CODE, CANONICAL_ORIGIN, SELLER_PAY_TO, IS_MAINNET } from "./config.js";
import { buildBriefing, CITIES, resolveCity } from "./briefing.js";
import { buildMarketBrief } from "./market.js";
import { MARKET_CITIES, resolveMarketCity, SETTLEMENT_STATIONS } from "./stations.js";
import { createPaidMcpTools } from "./mcp-paid.js";
import { registrationFile } from "./registration.js";
import { landingHtml } from "./landing.js";
import { termsHtml } from "./terms.js";
import type { AgentStatus } from "./agent-status.js";
import type { Ledger } from "./ledger.js";
import { publicUrl } from "./public-url.js";
import { miniPayHtml } from "./minipay-page.js";
import { RedeemedStore, verifyMiniPayPayment, viemChainReader, type ChainReader } from "./minipay.js";
import { x402Manifest, agentCard, llmsTxt, openApi, handleMcp } from "./discovery.js";

// One description for the 402 challenge, the bazaar listing and the discovery manifest.
export const BRIEFING_DESCRIPTION = `Two-day weather briefing for one of ${Object.keys(CITIES).length} cities (${Object.keys(CITIES).join(", ")}), chosen with ?city=. Returns the current temperature, today's and tomorrow's high and low, and the chance of rain (US cities) or expected rain in mm. Data from the US National Weather Service and MET Norway.`;

// Bazaar discovery metadata: how to call /briefing and what it returns.
const BRIEFING_DISCOVERY = declareDiscoveryExtension({
  input: { city: "London" },
  inputSchema: {
    properties: { city: { type: "string", enum: Object.keys(CITIES), description: "City name, case-insensitive" } },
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

export const MARKET_BRIEF_DESCRIPTION = `Polymarket "Highest temperature in <city>" brief for one of ${MARKET_CITIES.length} cities (${MARKET_CITIES.join(", ")}), chosen with ?city=, for the airport station the market settles on (e.g. NYC = LaGuardia KLGA, London = London City EGLC). Returns the observed high so far today from routine METAR reports (read per the market rules), the forecast high at the station, the day's temperature brackets with current prices from the Polymarket gamma API, and which bracket each high falls in, with timestamps. Informational only, not financial advice.`;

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

// ERC-8021 attribution: the agent's builder code in every 402 response.
const BUILDER_CODE_EXTENSION = { "builder-code": declareBuilderCodeExtension(BUILDER_CODE) };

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

export function buildRoutes(payTo: string = SELLER_PAY_TO) {
  return {
    "GET /briefing": {
      accepts: acceptsFor(payTo, BRIEFING_PRICE),
      description: BRIEFING_DESCRIPTION,
      mimeType: "application/json",
      ...SERVICE_META,
      tags: ["weather", "forecast", "celo", "x402"],
      extensions: { ...BRIEFING_DISCOVERY, ...BUILDER_CODE_EXTENSION },
    },
    "GET /market-brief": {
      accepts: acceptsFor(payTo, MARKET_BRIEF_PRICE),
      description: MARKET_BRIEF_DESCRIPTION,
      mimeType: "application/json",
      ...SERVICE_META,
      tags: ["weather", "polymarket", "metar", "celo", "x402"],
      extensions: { ...MARKET_BRIEF_DISCOVERY, ...BUILDER_CODE_EXTENSION },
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
  payTo?: string;
  briefing?: (city: string) => Promise<unknown>;
  // Polymarket market brief for a city (src/market.ts). Injectable for tests.
  marketBrief?: (city: string) => Promise<unknown>;
  // Live agent status (balances, identity, session, last daily job). Optional so
  // tests stay offline; the hosted seller passes getAgentStatus.
  status?: () => Promise<AgentStatus | null>;
  // x402 sales and purchases read from Celo. Optional for the same reason.
  ledger?: () => Promise<Ledger | null>;
  // Chain reads for MiniPay payment checks. Defaults to viem on Forno; tests
  // pass a fake. `redeemed` and `now` are injectable for the same reason.
  chain?: ChainReader;
  redeemed?: RedeemedStore;
  now?: () => number;
}

export function createApp({ facilitator, payTo = SELLER_PAY_TO, briefing = buildBriefing, marketBrief = (city: string) => buildMarketBrief(city), status, ledger, chain, redeemed = new RedeemedStore(), now = Date.now }: AppOptions) {
  const server = new x402ResourceServer(facilitator);
  server.register("eip155:*", new ExactEvmScheme());
  server.registerExtension(bazaarResourceServerExtension);
  server.registerExtension(builderCodeResourceServerExtension);
  const paidMcp = createPaidMcpTools({ server, payTo, briefing, marketBrief });

  const app = new Hono();

  // Free routes are registered before the payment middleware and never touch
  // the facilitator, so they answer instantly (Render health checks, judges, agents).
  app.get("/terms", (c) => c.html(termsHtml()));
  app.get("/health", (c) => c.json({ ok: true, service: "x402-weather-agent", network: NETWORK }));
  const image = (body: Buffer | null, type: string) => (c: any) =>
    body ? c.body(body, 200, { "content-type": type, "cache-control": "public, max-age=86400" }) : c.json({ error: "not found" }, 404);
  app.get("/logo.png", image(LOGO_PNG, "image/png"));
  app.get("/logo.svg", image(LOGO_SVG, "image/svg+xml"));
  const info = () => ({
    service: "x402-weather-agent",
    network: NETWORK,
    price: IS_MAINNET ? "$0.01 USDC or USDT per briefing" : "$0.01 USDC per briefing",
    prices: {
      "/briefing": IS_MAINNET ? "$0.01 USDC or USDT" : "$0.01 USDC",
      "/market-brief": IS_MAINNET ? "$0.03 USDC or USDT" : "$0.03 USDC",
    },
    payTo,
    routes: {
      "GET /": "free - this info (HTML in a browser, JSON otherwise)",
      "GET /health": "free - liveness",
      "GET /terms": "free - terms of service, support and refunds",
      "GET /status": "free - wallet balances, ERC-8004 identity and reputation, session limits and the last daily job, read from Celo",
      "GET /ledger": "free - x402 sales and purchases with totals, read from Celo",
      "GET /sample": "free - sample London briefing, same shape as the paid briefing",
      "GET /.well-known/x402": "free - x402 discovery manifest (resources and payment requirements)",
      "GET /.well-known/agent-card.json": "free - A2A agent card",
      "GET /.well-known/agent-registration.json": "free - ERC-8004 registration file for agent 10170",
      "GET /llms.txt": "free - agent-readable service summary",
      "GET /openapi.json": "free - OpenAPI schema",
      "POST /mcp": "MCP JSON-RPC endpoint (streamable HTTP): free tools list-cities, sample-briefing, payment-info; x402-paid tools get_weather_briefing ($0.01) and get_market_brief ($0.03)",
      "GET /minipay": "free - Mini App page for the MiniPay wallet (pays with a plain $0.01 USDT or USDC transfer)",
      "POST /minipay/briefing": "body {tx, city} - the briefing for a verified $0.01 USDT or USDC transfer to payTo, one per transaction, within 30 minutes",
      "GET /briefing?city=NYC": IS_MAINNET ? "x402 payment required ($0.01 USDC or USDT, scheme exact)" : "x402 payment required ($0.01 USDC, scheme exact)",
      "GET /market-brief?city=NYC": IS_MAINNET
        ? "x402 payment required ($0.03 USDC or USDT, scheme exact) - Polymarket temperature brief for the market's settlement station"
        : "x402 payment required ($0.03 USDC, scheme exact) - Polymarket temperature brief for the market's settlement station",
    },
    cities: Object.keys(CITIES),
    marketCities: Object.fromEntries(MARKET_CITIES.map((c) => [c, SETTLEMENT_STATIONS[c].icao])),
    docs: "https://github.com/pedieth/x402-weather-agent",
    terms: "/terms",
    dataSources: ["US National Weather Service (public domain)", "MET Norway (CC BY 4.0)", "aviationweather.gov METAR (public domain, /market-brief)", "Polymarket gamma API (market rules and prices, /market-brief)"],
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
    const s = await readStatus();
    return s ? c.json(s) : c.json({ error: "status unavailable" }, 503);
  });

  app.get("/ledger", async (c) => {
    const l = await readLedger();
    return l ? c.json(l) : c.json({ error: "ledger unavailable" }, 503);
  });

  // MiniPay: no typed-data signing there, so no x402. The page pays with a
  // plain transfer and this route checks it onchain. See src/minipay.ts.
  app.get("/minipay", (c) => c.html(miniPayHtml({ payTo, cities: Object.keys(CITIES) })));
  let chainReader = chain;
  app.post("/minipay/briefing", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const tx = typeof body?.tx === "string" ? body.tx.trim() : "";
    const city = resolveCity(typeof body?.city === "string" ? body.city : "");
    if (!city) return c.json({ error: "unknown or missing city", cities: Object.keys(CITIES) }, 400);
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
  const limited = (c: any) => {
    const ip = (c.req.header("x-forwarded-for") ?? "local").split(",").pop()!.trim();
    const now = Date.now();
    if (hits.size > 10000) for (const [k, v] of hits) if (now - v.at > 60000) hits.delete(k);
    const rec = hits.get(ip);
    if (!rec || now - rec.at > 60000) { hits.set(ip, { at: now, n: 1 }); return false; }
    rec.n += 1;
    return rec.n > 60;
  };
  app.use("/sample", async (c, next) => (limited(c) ? c.json({ error: "rate limited, try again in a minute" }, 429) : next()));
  app.use("/mcp", async (c, next) => (limited(c) ? c.json({ error: "rate limited, try again in a minute" }, 429) : next()));

  app.get("/sample", async (c) => {
    try {
      const sample = (await briefing("London")) as Record<string, unknown>;
      return c.json({ ...sample, sample: true, note: IS_MAINNET ? "Free sample briefing for London. Paid briefings cover 16 cities for $0.01 USDC or USDT on Celo via x402." : "Free sample briefing for London. Paid briefings cover 16 cities for $0.01 USDC on Celo Sepolia via x402." });
    } catch (e: any) {
      return c.json({ error: e.message }, 502);
    }
  });

  const originOf = (c: any) => new URL(publicUrl(c.req.raw)).origin;
  // /.well-known/x402 is registered once, after the payment middleware below:
  // it merges the discovery manifest with the exact accepts from the live 402.
  app.get("/.well-known/agent-card.json", (c) => c.json(agentCard(originOf(c), payTo)));
  app.get("/.well-known/agent-registration.json", (c) => c.json(registrationFile(CANONICAL_ORIGIN)));
  app.get("/llms.txt", (c) => c.text(llmsTxt(originOf(c))));
  app.get("/openapi.json", (c) => c.json(openApi(originOf(c))));
  // Streamable HTTP: this server sends no server-initiated messages, so the
  // optional GET stream is declined with 405 as the MCP spec allows.
  app.get("/mcp", (c) => c.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "method not allowed: use POST for MCP JSON-RPC" } }, 405, { allow: "POST" }));
  app.post("/mcp", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > 16384) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "request too large" } }, 413);
    let body: any;
    try { body = await c.req.json(); } catch { return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400); }
    if (body?.method === "notifications/initialized") return c.body(null, 202);
    try {
      return c.json(await handleMcp(body, originOf(c), payTo, briefing, paidMcp));
    } catch (e: any) {
      return c.json({ jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32000, message: e.message } });
    }
  });

  app.get("/", async (c) => {
    const wantsHtml = (c.req.header("accept") ?? "").includes("text/html") && c.req.query("format") !== "json";
    if (!wantsHtml) return c.json(info());
    const origin = new URL(publicUrl(c.req.raw)).origin;
    const [st, led] = await Promise.all([readStatus(), readLedger()]);
    return c.html(landingHtml({ network: NETWORK, payTo, cities: Object.keys(CITIES), mainnet: IS_MAINNET, baseUrl: origin, status: st, ledger: led }));
  });

  // Reject unknown cities BEFORE the payment step, so nobody is asked to pay
  // for a briefing the agent cannot produce. Free, no facilitator call.
  app.use("/briefing", async (c, next) => {
    const requested = c.req.query("city");
    if (requested !== undefined && !resolveCity(requested)) {
      return c.json({ error: `unknown city: ${requested}`, cities: Object.keys(CITIES) }, 400);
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

  // Report the public URL (https behind Render's proxy) as the x402 `resource`.
  // Only the paid GET routes are rewritten, so no request body is involved.
  const usePublicUrl = async (c: any, next: () => Promise<void>) => {
    const url = publicUrl(c.req.raw);
    if ((c.req.method === "GET" || c.req.method === "HEAD") && url !== c.req.url) c.req.raw = new Request(url, { method: c.req.method, headers: c.req.raw.headers });
    await next();
  };
  app.use("/briefing", usePublicUrl);
  app.use("/market-brief", usePublicUrl);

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
      c.res = new Response(JSON.stringify(required), { status: 402, headers });
    } catch {
      // Leave the original response if the header cannot be decoded.
    }
  };
  app.use("/briefing", mirror402);
  app.use("/market-brief", mirror402);

  app.use(paymentMiddleware(buildRoutes(payTo), server));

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
    const routes = buildRoutes(payTo);
    const manifest = x402Manifest(origin, payTo, routes["GET /briefing"].accepts);
    const marketManifest = x402Manifest(origin, payTo, routes["GET /market-brief"].accepts);
    const [briefingAccepts, marketAccepts] = await Promise.all([challengeAccepts("/briefing"), challengeAccepts("/market-brief")]);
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
      ],
      marketCities: MARKET_CITIES,
    });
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
    const city = resolveCity(c.req.query("city") ?? "NYC") ?? "NYC";
    try {
      return c.json((await briefing(city)) as any);
    } catch (e: any) {
      return c.json({ error: e.message }, 502);
    }
  });

  return app;
}
