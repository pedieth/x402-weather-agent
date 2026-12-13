// Seller: the agent sells a weather briefing for $0.01 per request over x402 (USDC, or USDT on mainnet).
// GET /briefing?city=NYC -> 402 Payment Required, then 200 + briefing after payment.
// GET / and GET /health are free and answer without payment.
// Run: npx tsx src/seller.ts   (needs X402_API_KEY and SELLER_PAY_TO in .env)
import { serve } from "@hono/node-server";
import { facilitator } from "./facilitator.js";
import { NETWORK, SELLER_PAY_TO } from "./config.js";
import { createApp } from "./app.js";
import { getAgentStatus } from "./agent-status.js";
import { startDailyJob } from "./agent-job.js";
import { startCommitJob } from "./commit.js";
import { getLedger } from "./ledger.js";

const app = createApp({ facilitator, status: getAgentStatus, ledger: () => getLedger() });

// Hosts like Render inject PORT and route to 0.0.0.0; bind there explicitly.
const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.BIND_HOST ?? "0.0.0.0";
serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`seller on http://${hostname}:${info.port} (network ${NETWORK}, payTo ${SELLER_PAY_TO})`);
});

// Warm the status and ledger caches so the first page view after a cold start has them.
getAgentStatus().catch(() => {});
getLedger().catch(() => {});

// The agent's own daily job (one x402 purchase a day). Off unless a session is configured.
startDailyJob();

// Daily on-chain snapshot commit. Off unless COMMIT_ONCHAIN=true.
startCommitJob();
