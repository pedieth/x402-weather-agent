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
import { getLedger, startLedgerRefresh } from "./ledger.js";
import { RedeemedStore, REDEEM_WINDOW_MS, MAX_REDEEMED } from "./minipay.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { settlementToday } from "./settlement.js";
import { startKeepWarm } from "./keep-warm.js";
import { startTelegram, telegramPublic } from "./telegram.js";
import { UsageStats, httpUsageLoader } from "./usage.js";
import { RAW_BASE } from "./scoreboard.js";

// MiniPay used-payment list, kept on local disk so a process restart cannot
// re-open a redeemed payment (see RedeemedStore). Default: a private .data/
// directory in the service's working directory (not the shared temp dir).
// MINIPAY_REDEEMED_FILE=off keeps it in memory only.
const redeemedFile = process.env.MINIPAY_REDEEMED_FILE ?? (() => {
  const dir = join(process.cwd(), ".data");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {}
  return join(dir, "minipay-redeemed.json");
})();
const redeemed = new RedeemedStore(REDEEM_WINDOW_MS, MAX_REDEEMED, () => Date.now(), redeemedFile === "off" ? undefined : redeemedFile);

// Free-route usage (/stats): counted in memory, totals saved by the scheduled
// scoreboard job to the public scoreboard-data branch and read back here.
const usage = new UsageStats({ load: httpUsageLoader(`${RAW_BASE}/stats/usage.json`), fileUrl: "https://github.com/pedieth/x402-weather-agent/blob/scoreboard-data/scoreboard/stats/usage.json" });
usage.loadPersisted();

// Telegram alerts channel + bot (src/telegram.ts). Off unless TELEGRAM_BOT_TOKEN
// and TELEGRAM_CHANNEL are set; logs "telegram: on (channel X)" or "telegram: off".
// Sent alert keys, the pending digest and markets awaiting their day-over post
// are saved next to the MiniPay list (.data/, same pattern) so a process
// restart does not re-post. TELEGRAM_STATE_FILE=off keeps them in memory only.
const telegramStateFile = process.env.TELEGRAM_STATE_FILE ?? (() => {
  const dir = join(process.cwd(), ".data");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {}
  return join(dir, "telegram-state.json");
})();
const tg = startTelegram(undefined, { stateFile: telegramStateFile === "off" ? undefined : telegramStateFile });
const telegram = tg ? { public: telegramPublic(), stats: () => tg.stats() } : undefined;

const app = createApp({ facilitator, status: getAgentStatus, ledger: () => getLedger(), redeemed, usage, telegram });

// Hosts like Render inject PORT and route to 0.0.0.0; bind there explicitly.
const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.BIND_HOST ?? "0.0.0.0";
serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`seller on http://${hostname}:${info.port} (network ${NETWORK}, payTo ${SELLER_PAY_TO})`);
});

// Warm the status and ledger caches so the first page view after a cold start has them.
getAgentStatus().catch(() => {});
getLedger().catch(() => {});
// Keep the public ledger current between page views (read-only RPC calls; LEDGER_REFRESH=off disables).
startLedgerRefresh();
// And the settlement checker's market list, so the first /settlement call is fast.
settlementToday().catch(() => {});

// The agent's own daily job (one x402 purchase a day). Off unless a session is configured.
startDailyJob();

// Daily on-chain snapshot commit. Off unless COMMIT_ONCHAIN=true.
startCommitJob();

// Self-ping so the Render free instance does not sleep (src/keep-warm.ts).
// Runs only where RENDER_EXTERNAL_URL (or KEEP_WARM_URL) is set; KEEP_WARM=off disables it.
startKeepWarm();
