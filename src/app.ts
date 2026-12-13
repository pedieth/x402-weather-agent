// The seller's HTTP app, built without starting a server so tests can drive it
// in-process (app.fetch / app.request) with a mock facilitator.
//
// Public routes:
//   GET /                -> free, landing page (browsers) or service info JSON (agents)
//   GET /health          -> free, liveness probe (no payment, no network calls)
//   GET /sample          -> free sample briefing for London
//   GET /briefing?city=  -> x402-paid, $0.01 USDC or USDT on Celo
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import type { FacilitatorClient } from "@x402/core/server";
import { NETWORK, USDC, USDT, USDC_DOMAIN, USDT_DOMAIN, BRIEFING_PRICE, SELLER_PAY_TO, IS_MAINNET } from "./config.js";
import { buildBriefing, CITIES, resolveCity } from "./briefing.js";
import { landingHtml } from "./landing.js";
import type { AgentStatus } from "./agent-status.js";
import { publicUrl } from "./public-url.js";

export function buildRoutes(payTo: string = SELLER_PAY_TO) {
  return {
    "GET /briefing": {
      accepts: [
        {
          scheme: "exact",
          network: NETWORK,
          payTo,
          price: {
            asset: USDC,
            amount: BRIEFING_PRICE,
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
                  amount: BRIEFING_PRICE,
                  extra: { name: USDT_DOMAIN.name, version: USDT_DOMAIN.version },
                },
              },
            ]
          : []),
      ],
      description: IS_MAINNET ? "Daily weather briefing for one city, $0.01 USDC or USDT." : "Daily weather briefing for one city, $0.01 USDC.",
      mimeType: "application/json",
    },
  };
}

export interface AppOptions {
  facilitator: FacilitatorClient;
  payTo?: string;
  briefing?: (city: string) => Promise<unknown>;
  // Live agent status (balances, identity, session, last daily job). Optional so
  // tests stay offline; the hosted seller passes getAgentStatus.
  status?: () => Promise<AgentStatus | null>;
}

export function createApp({ facilitator, payTo = SELLER_PAY_TO, briefing = buildBriefing, status }: AppOptions) {
  const server = new x402ResourceServer(facilitator);
  server.register("eip155:*", new ExactEvmScheme());

  const app = new Hono();

  // Free routes are registered before the payment middleware and never touch
  // the facilitator, so they answer instantly (Render health checks, judges, agents).
  app.get("/health", (c) => c.json({ ok: true, service: "x402-weather-agent", network: NETWORK }));
  const info = () => ({
    service: "x402-weather-agent",
    network: NETWORK,
    price: IS_MAINNET ? "$0.01 USDC or USDT per briefing" : "$0.01 USDC per briefing",
    payTo,
    routes: {
      "GET /": "free - this info (HTML in a browser, JSON otherwise)",
      "GET /health": "free - liveness",
      "GET /status": "free - wallet balances, ERC-8004 identity, session limits and the last daily job, read from Celo",
      "GET /sample": "free - sample London briefing, same shape as the paid briefing",
      "GET /briefing?city=NYC": IS_MAINNET ? "x402 payment required ($0.01 USDC or USDT, scheme exact)" : "x402 payment required ($0.01 USDC, scheme exact)",
    },
    cities: Object.keys(CITIES),
    docs: "https://github.com/pedieth/x402-weather-agent",
  });

  // Browsers get a readable page; agents and curl (no text/html in Accept) get JSON.
  // Status never blocks a page for long: a slow RPC just leaves the section out.
  const readStatus = async (): Promise<AgentStatus | null> => {
    if (!status) return null;
    try {
      return await Promise.race([status(), new Promise<null>((r) => setTimeout(() => r(null), 4000))]);
    } catch {
      return null;
    }
  };

  app.get("/status", async (c) => {
    const s = await readStatus();
    return s ? c.json(s) : c.json({ error: "status unavailable" }, 503);
  });

  app.get("/sample", async (c) => {
    try {
      const sample = (await briefing("London")) as Record<string, unknown>;
      return c.json({ ...sample, sample: true, note: IS_MAINNET ? "Free sample briefing for London. Paid briefings cover 16 cities for $0.01 USDC or USDT on Celo via x402." : "Free sample briefing for London. Paid briefings cover 16 cities for $0.01 USDC on Celo Sepolia via x402." });
    } catch (e: any) {
      return c.json({ error: e.message }, 502);
    }
  });

  app.get("/", async (c) => {
    const wantsHtml = (c.req.header("accept") ?? "").includes("text/html") && c.req.query("format") !== "json";
    if (!wantsHtml) return c.json(info());
    const origin = new URL(publicUrl(c.req.raw)).origin;
    return c.html(landingHtml({ network: NETWORK, payTo, cities: Object.keys(CITIES), mainnet: IS_MAINNET, baseUrl: origin, status: await readStatus() }));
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

  // Report the public URL (https behind Render's proxy) as the x402 `resource`.
  // Only the paid GET route is rewritten, so no request body is involved.
  app.use("/briefing", async (c, next) => {
    const url = publicUrl(c.req.raw);
    if ((c.req.method === "GET" || c.req.method === "HEAD") && url !== c.req.url) c.req.raw = new Request(url, { method: c.req.method, headers: c.req.raw.headers });
    await next();
  });

  app.use(paymentMiddleware(buildRoutes(payTo), server));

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
