// The seller's HTTP app, built without starting a server so tests can drive it
// in-process (app.fetch / app.request) with a mock facilitator.
//
// Public routes:
//   GET /                -> free, service info + route list (no payment)
//   GET /health          -> free, liveness probe (no payment, no network calls)
//   GET /briefing?city=  -> x402-paid, $0.01 USDC or USDT on Celo
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import type { FacilitatorClient } from "@x402/core/server";
import { NETWORK, USDC, USDT, USDC_DOMAIN, USDT_DOMAIN, BRIEFING_PRICE, SELLER_PAY_TO, IS_MAINNET } from "./config.js";
import { buildBriefing, CITIES } from "./briefing.js";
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
}

export function createApp({ facilitator, payTo = SELLER_PAY_TO, briefing = buildBriefing }: AppOptions) {
  const server = new x402ResourceServer(facilitator);
  server.register("eip155:*", new ExactEvmScheme());

  const app = new Hono();

  // Free routes are registered before the payment middleware and never touch
  // the facilitator, so they answer instantly (Render health checks, judges, agents).
  app.get("/health", (c) => c.json({ ok: true, service: "x402-weather-agent", network: NETWORK }));
  app.get("/", (c) =>
    c.json({
      service: "x402-weather-agent",
      network: NETWORK,
      price: IS_MAINNET ? "$0.01 USDC or USDT per briefing" : "$0.01 USDC per briefing",
      payTo,
      routes: {
        "GET /": "free - this info",
        "GET /health": "free - liveness",
        "GET /briefing?city=NYC": IS_MAINNET ? "x402 payment required ($0.01 USDC or USDT, scheme exact)" : "x402 payment required ($0.01 USDC, scheme exact)",
      },
      cities: Object.keys(CITIES),
    }),
  );

  // Report the public URL (https behind Render's proxy) as the x402 `resource`.
  // Only the paid GET route is rewritten, so no request body is involved.
  app.use("/briefing", async (c, next) => {
    const url = publicUrl(c.req.raw);
    if ((c.req.method === "GET" || c.req.method === "HEAD") && url !== c.req.url) c.req.raw = new Request(url, { method: c.req.method, headers: c.req.raw.headers });
    await next();
  });

  app.use(paymentMiddleware(buildRoutes(payTo), server));

  app.get("/briefing", async (c) => {
    const city = c.req.query("city") ?? "NYC";
    try {
      return c.json((await briefing(city)) as any);
    } catch (e: any) {
      return c.json({ error: e.message }, 502);
    }
  });

  return app;
}
