// One-time helper: posts the channel introduction and pins it.
// Run by hand: npm run telegram:welcome  (needs TELEGRAM_BOT_TOKEN and
// TELEGRAM_CHANNEL; the bot must be a channel admin allowed to pin). Not run
// by the service. Never prints the token.
import "./config.js"; // loads .env
import { telegramCall, telegramConfig, welcomeText } from "./telegram.js";

const cfg = telegramConfig();
if (!cfg) {
  console.error("telegram:welcome: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL first");
  process.exit(1);
}
try {
  const me = await telegramCall(cfg, "getMe", {}).catch(() => null);
  const msg = await telegramCall(cfg, "sendMessage", { chat_id: cfg.channel, text: welcomeText(cfg, me?.username ?? null), parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  await telegramCall(cfg, "pinChatMessage", { chat_id: cfg.channel, message_id: msg.message_id, disable_notification: true });
  console.log(`telegram:welcome: posted and pinned message ${msg.message_id} in ${cfg.channel}`);
} catch (e: any) {
  console.error(`telegram:welcome: ${String(e?.message ?? e).split(cfg.token).join("<token>")}`);
  process.exit(1);
}
