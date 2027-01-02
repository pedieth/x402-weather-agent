// Minimal agent: sells one paid endpoint and buys one, on Celo over x402.
//   sell:  npx tsx examples/quote-agent.ts sell   (PAY_TO, X402_API_KEY; CHAIN=sepolia|mainnet)
//   buy:   npx tsx examples/quote-agent.ts buy <url>  (WALLET, AGENT_SESSION_PRIVATE_KEY, AGENT_SESSION_EXPIRY)
// Sepolia by default. The buyer pays from a capped Altana session key, never an owner key.
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { signerFromPrivateKey } from "@altananetwork/sdk";
import type { Address } from "viem";
import {
  CELO_NETWORKS, celoAccepts, usd, discoveryFiles, checkJsonShape, payX402, DailyBudget,
  loadSession, sessionPermissions, type AgentSpec, type SpendCap,
} from "../src/index.js";

const net = CELO_NETWORKS[process.env.CHAIN === "mainnet" ? "mainnet" : "sepolia"];
const PRICE = usd("0.001");

async function sell() {
  const payTo = process.env.PAY_TO!;
  const origin = process.env.ORIGIN ?? "http://localhost:3000";
  const accepts = celoAccepts({ chain: net.chain, payTo, amount: PRICE });
  const spec: AgentSpec = {
    name: "Quote Agent", version: "0.1.0", origin,
    description: "Sells a random quote for $0.001 over x402 on Celo.",
    paid: [{ method: "GET", path: "/quote", summary: "A random quote", priceUsd: "0.001", accepts }],
    free: [{ path: "/health", summary: "Health check" }],
  };
  const facilitator = new HTTPFacilitatorClient({
    url: net.facilitatorUrl,
    createAuthHeaders: async () => {
      const h = { "X-API-Key": process.env.X402_API_KEY ?? "" };
      return { verify: h, settle: h, supported: h };
    },
  });
  const server = new x402ResourceServer(facilitator);
  server.register("eip155:*", new ExactEvmScheme());

  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true }));
  for (const [path, f] of Object.entries(discoveryFiles(spec))) app.get(path, (c) => c.body(f.body, 200, { "content-type": f.contentType }));
  app.use(paymentMiddleware({ "GET /quote": { accepts, description: "A random quote", mimeType: "application/json" } } as any, server));
  const quotes = ["Simplicity is prerequisite for reliability.", "Make it work, make it right, make it fast."];
  app.get("/quote", (c) => c.json({ quote: quotes[Math.floor(Math.random() * quotes.length)], generatedAt: new Date().toISOString() }));
  serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, (i) => console.log(`selling /quote on :${i.port} (${net.network})`));
}

async function buy(url: string) {
  // The caps must match the on-chain grant made by the owner.
  const caps: SpendCap[] = [{ token: net.usdc.address, symbol: "USDC", decimals: 6, perDay: usd("0.10") }];
  const session = loadSession({
    privateKey: process.env.AGENT_SESSION_PRIVATE_KEY,
    expiry: process.env.AGENT_SESSION_EXPIRY,
    walletAddress: process.env.WALLET as Address,
    permissions: sessionPermissions({ caps }),
    signerFromPrivateKey: signerFromPrivateKey as any,
  });
  if (!session) throw new Error("set WALLET, AGENT_SESSION_PRIVATE_KEY and AGENT_SESSION_EXPIRY");
  const r = await payX402({
    session, url,
    assets: [net.usdc.address],
    maxAmount: usd("0.01"), // refuse anything pricier, before signing
    budget: new DailyBudget({ [net.usdc.address.toLowerCase()]: usd("0.05") }),
    check: (body) => checkJsonShape(body, { required: ["quote"], timestampField: "generatedAt" }),
  });
  console.log({ tx: r.tx, paid: r.amount.toString(), delivery: r.delivery, body: r.body });
}

const [mode, arg] = process.argv.slice(2);
if (mode === "sell") await sell();
else if (mode === "buy") await buy(arg ?? "http://localhost:3000/quote");
else console.log("usage: quote-agent.ts sell | buy <url>");
