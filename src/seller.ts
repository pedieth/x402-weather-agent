// Seller: the agent sells a weather briefing for $0.01 USDC per request over x402.
// GET /briefing?city=NYC -> 402 Payment Required, then 200 + briefing after payment.
// Run: npx tsx src/seller.ts   (needs X402_API_KEY and SELLER_PAY_TO in .env)
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { facilitator } from "./facilitator.js";
import { NETWORK, USDC, USDT, USDC_DOMAIN, USDT_DOMAIN, BRIEFING_PRICE, SELLER_PAY_TO, IS_MAINNET } from "./config.js";
import { buildBriefing } from "./briefing.js";

const server = new x402ResourceServer(facilitator);
server.register("eip155:*", new ExactEvmScheme());

const routes = {
  "GET /briefing": {
    accepts: [
      {
        scheme: "exact",
        network: NETWORK,
        payTo: SELLER_PAY_TO,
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
              payTo: SELLER_PAY_TO,
              price: {
                asset: USDT,
                amount: BRIEFING_PRICE,
                extra: { name: USDT_DOMAIN.name, version: USDT_DOMAIN.version },
              },
            },
          ]
        : []),
    ],
    description: "Daily weather briefing for one city, $0.01 USDC or USDT.",
    mimeType: "application/json",
  },
};

const app = new Hono();
app.use(paymentMiddleware(routes, server));

app.get("/briefing", async (c) => {
  const city = c.req.query("city") ?? "NYC";
  try {
    const briefing = await buildBriefing(city);
    return c.json(briefing);
  } catch (e: any) {
    return c.json({ error: e.message }, 502);
  }
});

app.get("/", (c) => c.json({ service: "x402-weather-agent", network: NETWORK, price: "$0.01 USDC / briefing" }));

const port = Number(process.env.PORT ?? 3000);
console.log(`seller on http://localhost:${port} (network ${NETWORK}, payTo ${SELLER_PAY_TO})`);
serve({ fetch: app.fetch, port });
