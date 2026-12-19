// Telegram alerts (free): posts high-signal settlement alerts to a public
// channel and answers a few bot commands. Off unless both TELEGRAM_BOT_TOKEN
// and TELEGRAM_CHANNEL are set; with either unset nothing here runs and the
// service behaves exactly as before.
//
// Channel: every 5 minutes (in-process, unref'd timer, like keep-warm) the
// events of GET /settlement/alerts are computed directly from the settlement
// reports (src/settlement-alerts.ts, no HTTP call to this service) and new
// ones are posted. Important events go out on the tick they are found; minor
// ones wait and go out together in one digest, at most every 30 minutes:
//   important  favourite_ruled_out   one message each
//              day_final             the market's local day is over: final
//                                    observed max and its bracket (one message
//                                    for all markets that ended in one tick)
//   minor      bracket_ruled_out     (brackets of one market grouped together)
//              rounding_edge
//              stale_observations / no_observations   only with more than 3
//                                    hours of the market's local day left
//   never      late_in_day
// A minor alert that no longer holds when its digest goes out (the station
// reported again, the max moved off the rounding edge, the day ended) is
// dropped, not posted. One pending minor alert goes out as a normal alert.
// Dedupe: every alert has a stable key (a ruled-out bracket is one key per
// market and bracket, whatever time it is reported with); a key is posted at
// most once and kept for 48 hours. The sent keys, the pending digest and the
// markets waiting for their day-over post are saved to a small JSON file
// (TELEGRAM_STATE_FILE, default .data/telegram-state.json; "off" keeps them in
// memory), the same way as the MiniPay redeemed list, so a process restart
// does not re-post. Render's free tier keeps that file across a restart but not
// a redeploy, so at boot events older than 15 minutes are still marked seen
// without posting. More than 5 important posts in one tick go out as one
// digest message (with any minor alerts due). At most 20 messages an hour.
// Telegram 429 answers are respected (retry_after).
//
// Bot: long-polling getUpdates (one poller per process). Commands /start,
// /help, /city <name>, /cities; 10 commands a minute per chat. In groups only
// commands are answered.
//
// Telegram errors are logged (never the token) and never thrown to the service.
//
// Env:
//   TELEGRAM_BOT_TOKEN    bot token from @BotFather (secret)
//   TELEGRAM_CHANNEL      channel to post to: @name or numeric chat id; the bot
//                         must be an admin of the channel
//   TELEGRAM_PUBLIC_LINK  optional public link shown on the landing page,
//                         llms.txt and the agent card (default: https://t.me/<name>
//                         for an @name channel)
//   TELEGRAM_STATE_FILE   optional: where sent alert keys are saved (read by
//                         src/seller.ts; default .data/telegram-state.json, "off"
//                         = memory only)
//
// Not financial advice. Not affiliated with Polymarket.
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { alertsFrom, ALERT_TYPES, type SettlementAlert } from "./settlement-alerts.js";
import { SettlementNotFound, type SettlementReport } from "./settlement.js";

export const TELEGRAM_API = "https://api.telegram.org";
export const TELEGRAM_TICK_MS = 5 * 60_000;
export const TELEGRAM_SEEN_TTL_MS = 48 * 3600_000;
export const TELEGRAM_BOOT_SKIP_MS = 15 * 60_000;
// Events older than this on a later tick are not posted (a market whose
// observations arrived late would otherwise post hours-old news).
export const TELEGRAM_MAX_EVENT_AGE_MS = 3 * 3600_000;
export const TELEGRAM_MAX_PER_HOUR = 20;
export const TELEGRAM_GROUP_OVER = 5;
export const TELEGRAM_STALE_MIN_HOURS_LEFT = 3;
export const TELEGRAM_CHAT_LIMIT_PER_MIN = 10;
export const TELEGRAM_MAX_TEXT = 4000; // Telegram's limit is 4096
export const TELEGRAM_POLL_TIMEOUT_S = 25;
// Minor alerts go out in one digest at most this often.
export const TELEGRAM_DIGEST_EVERY_MS = 30 * 60_000;
// Day-over posts: looked up this long after the local day ends (the last
// routine report is in), given up this long after it; at most this many
// lookups per tick.
export const TELEGRAM_FINAL_GRACE_MS = 15 * 60_000;
export const TELEGRAM_FINAL_GIVE_UP_MS = 3 * 3600_000;
export const TELEGRAM_FINALS_PER_TICK = 8;
export const TELEGRAM_MAX_PENDING = 500;
export const TELEGRAM_FOOTER_HOST = "x402-weather-agent.onrender.com";
export const TELEGRAM_FOOTER = `Free data: ${TELEGRAM_FOOTER_HOST} · Not financial advice`;
const SITE = `https://${TELEGRAM_FOOTER_HOST}`;

export interface TelegramConfig {
  token: string;
  channel: string;
  publicLink: string | null;
}

export interface TelegramPublic {
  channel: string;
  link: string | null;
}

// Pure: reads the config from an env object. Undefined = off.
export function telegramConfig(env: Record<string, string | undefined> = process.env): TelegramConfig | undefined {
  const token = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const channel = (env.TELEGRAM_CHANNEL ?? "").trim();
  if (!token || !channel) return undefined;
  if (!/^\d{3,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) return undefined;
  if (!/^(@[A-Za-z][A-Za-z0-9_]{3,31}|-?\d{5,20})$/.test(channel)) return undefined;
  let publicLink: string | null = null;
  const raw = (env.TELEGRAM_PUBLIC_LINK ?? "").trim();
  if (raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === "https:") publicLink = u.toString();
    } catch {}
  }
  if (!publicLink && channel.startsWith("@")) publicLink = `https://t.me/${channel.slice(1)}`;
  return { token, channel, publicLink };
}

// What the public pages may show (never the token). Undefined when off.
export function telegramPublic(env: Record<string, string | undefined> = process.env): TelegramPublic | undefined {
  const c = telegramConfig(env);
  return c ? { channel: c.channel, link: c.publicLink } : undefined;
}

export function escapeHtml(s: unknown): string {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

export type PostKind = "favourite_ruled_out" | "bracket_ruled_out" | "rounding_edge" | "stale_observations" | "no_observations";
export interface AlertItem {
  kind: PostKind;
  marketId: string;
  events: SettlementAlert[]; // one, or several brackets of one market
  report?: SettlementReport;
}

// Which events are posted, grouped into items (brackets of one market together).
export function selectItems(events: SettlementAlert[], reports: SettlementReport[]): AlertItem[] {
  const byMarket = new Map(reports.map((r) => [r.marketId, r]));
  const items: AlertItem[] = [];
  const brackets = new Map<string, AlertItem>();
  // Oldest first, so the channel reads in order.
  for (const e of [...events].sort((a, b) => (a.at === b.at ? a.id.localeCompare(b.id) : a.at < b.at ? -1 : 1))) {
    const report = byMarket.get(e.marketId);
    if (e.type === "late_in_day") continue;
    if (e.type === "stale_observations" || e.type === "no_observations") {
      const left = report?.localDay.hoursLeft ?? e.hoursLeft;
      if (!(left > TELEGRAM_STALE_MIN_HOURS_LEFT)) continue;
    }
    if (e.type === "bracket_ruled_out") {
      const g = brackets.get(e.marketId);
      if (g) {
        g.events.push(e);
        continue;
      }
      const item: AlertItem = { kind: "bracket_ruled_out", marketId: e.marketId, events: [e], report };
      brackets.set(e.marketId, item);
      items.push(item);
      continue;
    }
    items.push({ kind: e.type, marketId: e.marketId, events: [e], report });
  }
  return items;
}

// Important alerts are posted on the tick they are found; minor ones wait for
// the next digest.
export const IMPORTANT_KINDS: ReadonlySet<string> = new Set(["favourite_ruled_out", "day_final"]);
export const isImportant = (kind: string) => IMPORTANT_KINDS.has(kind);

// The dedupe key of an alert. A ruled-out bracket is one alert per market and
// bracket (its time can shift when late reports arrive, and a bracket posted as
// ruled out is never posted again as the favourite); other alerts keep their
// event id, which already includes when they happened.
export function alertKey(e: Pick<SettlementAlert, "id" | "type" | "marketId" | "bracket">): string {
  if (e.type === "bracket_ruled_out" || e.type === "favourite_ruled_out") return `${e.marketId}:ruled_out:${e.bracket ?? ""}`;
  return e.id;
}
export const finalKey = (marketId: string) => `${marketId}:day_final`;

// Does a pending minor alert still hold when its digest goes out? Ruled-out
// brackets always do. The others need the market still in today's list and the
// condition still true.
export function stillRelevant(e: SettlementAlert, report: SettlementReport | undefined): boolean {
  switch (e.type) {
    case "bracket_ruled_out":
    case "favourite_ruled_out":
      return true;
    case "rounding_edge":
      return !!report?.observed && report.risks.some((x) => x.code === "rounding_edge") && report.observed.maxAt === e.observed?.maxAt;
    case "stale_observations":
      return !!report && report.freshness.stale;
    case "no_observations":
      return !!report && !report.observed;
    default:
      return false;
  }
}

const safeUrl = (u: string) => (/^https:\/\/[^\s"<>]+$/.test(u) ? u : null);
const LABEL_W = 12;
const MARKET_LINK = (u: string | null) => (u ? `<a href="${escapeHtml(u)}">View market</a>` : null);
const FOOTER_HTML = `<i>${escapeHtml(TELEGRAM_FOOTER)}</i>`;

// "2026-12-19" -> "Sat 19 Dec"
export function prettyDate(date: string): string {
  const t = Date.parse(`${date}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(t)) return date;
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).formatToParts(t).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month}`;
}

// Common abbreviations for zones without daylight saving that Intl only gives
// as an offset. Zones with daylight saving keep the offset form.
const FIXED_ZONE_ABBR: Record<string, string> = { "Asia/Seoul": "KST", "Asia/Tokyo": "JST", "Asia/Hong_Kong": "HKT", "Asia/Singapore": "SGT", "Asia/Kolkata": "IST", "Asia/Calcutta": "IST", "Europe/Istanbul": "TRT", "America/Argentina/Buenos_Aires": "ART", "America/Buenos_Aires": "ART", "America/Sao_Paulo": "BRT", "Asia/Manila": "PHT", "Asia/Jakarta": "WIB", "Asia/Karachi": "PKT", "Africa/Lagos": "WAT", "Africa/Nairobi": "EAT" };

// ISO time -> "12:05 GMT" in the station's time zone (abbreviation where the
// platform has one, else an offset such as GMT+9).
export function stationTime(isoTime: string | null | undefined, tz: string | null | undefined): string | null {
  const t = isoTime ? Date.parse(isoTime) : NaN;
  if (!Number.isFinite(t)) return null;
  try {
    const fmt = (locale: string) => {
      const parts = new Intl.DateTimeFormat(locale, { timeZone: tz || "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).formatToParts(t);
      const g = (k: string) => parts.find((x) => x.type === k)?.value ?? "";
      return { hm: `${g("hour")}:${g("minute")}`, zone: g("timeZoneName") };
    };
    // en-US names US zones (EST, PST), en-GB European ones (GMT, BST, CET);
    // elsewhere both give an offset such as GMT+9.
    const us = fmt("en-US");
    let zone = /^(GMT|UTC)[+-]/.test(us.zone) ? fmt("en-GB").zone : us.zone;
    if (/^(GMT|UTC)[+-]/.test(zone) && tz && FIXED_ZONE_ABBR[tz]) zone = FIXED_ZONE_ABBR[tz];
    return `${us.hm} ${zone}`.trim();
  } catch {
    return new Date(t).toISOString().slice(11, 16) + " UTC";
  }
}

export const hoursText = (h: number) => {
  const v = Math.max(0, h);
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} h`;
};
// Polymarket YES price as cents: 0.6 -> "60¢".
export const cents = (p: number | null | undefined) => (p === null || p === undefined || !Number.isFinite(p) ? null : p > 0 && p < 0.01 ? "<1¢" : `${Math.round(p * 100)}¢`);

// Facts as an aligned block (monospace, labels padded). Values are escaped.
export function factsBlock(rows: [string, string | null | undefined][]): string {
  const lines = rows.filter((r): r is [string, string] => !!r[1]).map(([k, v]) => `${k.padEnd(LABEL_W)}${v}`);
  return lines.length ? `<pre>${escapeHtml(lines.join("\n"))}</pre>` : "";
}

const tzOf = (r: SettlementReport | undefined) => r?.localDay.timezone ?? r?.settlement.station?.timezone ?? "UTC";

function maxValue(r: SettlementReport | undefined, a: SettlementAlert): string | null {
  const o = r?.observed ?? null;
  const v = o?.maxMarketValue ?? a.observed?.maxMarketValue;
  if (v === undefined || v === null) return null;
  const c = o?.maxCelsius ?? a.observed?.maxCelsius;
  const at = stationTime(o?.maxAt ?? a.observed?.maxAt, tzOf(r));
  // The reading in °C when it differs from the market value (°F markets, tenths).
  const cText = c !== undefined && (a.unit === "F" || c !== v) ? ` (${c.toFixed(1)} °C)` : "";
  return `${v}°${a.unit}${cText}${at ? ` at ${at}` : ""}`;
}

const STATUS_EMOJI: Record<PostKind, string> = { favourite_ruled_out: "🔴", bracket_ruled_out: "🔴", rounding_edge: "⚠️", stale_observations: "⏳", no_observations: "⏳" };

// The one status line for an item (without emoji).
function statusLine(item: AlertItem): string {
  const a = item.events[0];
  switch (item.kind) {
    case "favourite_ruled_out":
      return `Favourite ruled out: ${a.bracket}`;
    case "bracket_ruled_out":
      return item.events.length === 1 ? `Ruled out: ${a.bracket}` : `${item.events.length} brackets ruled out: ${item.events.map((e) => e.bracket).join(", ")}`;
    case "rounding_edge":
      return "Max is 0.1 °C from a rounding boundary";
    case "stale_observations":
      return "Station reports are running late";
    case "no_observations":
      return "No station report yet today";
  }
}

function itemFacts(item: AlertItem): [string, string | null | undefined][] {
  const a = item.events[0];
  const r = item.report;
  const st = r?.settlement.station;
  const rows: [string, string | null | undefined][] = [["Station", st ? st.id : null], ["Max", maxValue(r, a)]];
  if (item.kind === "favourite_ruled_out") {
    const b = r?.brackets.find((x) => x.label === a.bracket);
    rows.push(["YES was", cents(b?.yesPrice)]);
  }
  if (item.kind === "rounding_edge") {
    const down = /now, (-?\d+)°[CF] if/.exec(a.note)?.[1];
    if (down !== undefined) rows.push(["If −0.1 °C", `${down}°${a.unit}`]);
  }
  if (item.kind === "stale_observations" && r?.observed) {
    rows.push(["Last report", `${stationTime(r.observed.lastObservationAt, tzOf(r))} (${r.observed.lastObservationAgeMinutes} min ago)`]);
  }
  rows.push(["Day left", hoursText(r?.localDay.hoursLeft ?? a.hoursLeft)]);
  return rows;
}

export function formatItem(item: AlertItem): string {
  const a = item.events[0];
  return [
    `<b>${escapeHtml(a.city)} · ${escapeHtml(prettyDate(a.date))}</b>`,
    `${STATUS_EMOJI[item.kind]} ${escapeHtml(statusLine(item))}`,
    factsBlock(itemFacts(item)),
    MARKET_LINK(safeUrl(a.url)),
    FOOTER_HTML,
  ]
    .filter(Boolean)
    .join("\n");
}

// More than TELEGRAM_GROUP_OVER items in one tick: one digest message, one
// entry per market.
export function formatDigest(items: AlertItem[]): { text: string; included: number } {
  const markets = new Map<string, AlertItem[]>();
  for (const i of items) markets.set(i.marketId, [...(markets.get(i.marketId) ?? []), i]);
  const alerts = items.reduce((n, i) => n + i.events.length, 0); // brackets grouped in one item count one each
  const head = `<b>Settlement update · ${alerts} alerts in ${markets.size} ${markets.size === 1 ? "market" : "markets"}</b>`;
  const blocks: string[] = [];
  let len = head.length + FOOTER_HTML.length + 160;
  let included = 0;
  let marketsShown = 0;
  for (const group of markets.values()) {
    const a = group[0].events[0];
    const r = group[0].report;
    const statuses = group.map((i, n) => (n === 0 ? statusLine(i) : statusLine(i).charAt(0).toLowerCase() + statusLine(i).slice(1)));
    const v = r?.observed?.maxMarketValue ?? a.observed?.maxMarketValue;
    const at = stationTime(r?.observed?.maxAt ?? a.observed?.maxAt, tzOf(r));
    const facts = [v !== undefined && v !== null ? `Max ${v}°${a.unit}${at ? ` at ${at}` : ""}` : null, `${hoursText(r?.localDay.hoursLeft ?? a.hoursLeft)} left`].filter(Boolean).join(" · ");
    const url = safeUrl(a.url);
    const block = [`• <b>${escapeHtml(a.city)}</b> · ${escapeHtml(prettyDate(a.date))}`, `   ${escapeHtml(statuses.join("; "))}`, `   ${escapeHtml(facts)}${url ? ` · ${MARKET_LINK(url)}` : ""}`].join("\n");
    if (len + block.length + 2 > TELEGRAM_MAX_TEXT) break;
    blocks.push(block);
    len += block.length + 2;
    included += group.length;
    marketsShown++;
  }
  const more = markets.size - marketsShown;
  return { text: [head, "", blocks.join("\n\n"), ...(more > 0 ? ["", `…and ${more} more ${more === 1 ? "market" : "markets"}: <a href="${SITE}/settlement/alerts">all alerts</a>`] : []), "", FOOTER_HTML].join("\n"), included };
}

// Day over: the final observed max of one market and the bracket holding it.
export function formatFinal(r: SettlementReport): string {
  const o = r.observed;
  const unit = r.settlement.unit;
  const at = o ? stationTime(o.maxAt, tzOf(r)) : null;
  const max = o ? `${o.maxMarketValue}°${unit}${unit === "F" || o.maxCelsius !== o.maxMarketValue ? ` (${o.maxCelsius.toFixed(1)} °C)` : ""}${at ? ` at ${at}` : ""}` : null;
  const fav = r.favourite ? `${r.favourite.label}${cents(r.favourite.yesPrice) ? `, ${cents(r.favourite.yesPrice)}` : ""}` : null;
  return [
    `<b>${escapeHtml(r.city)} · ${escapeHtml(prettyDate(r.date))}</b>`,
    `🏁 ${escapeHtml(`Day over${o ? `: final max ${o.maxMarketValue}°${unit}` : ""}`)}`,
    factsBlock([["Station", r.settlement.station?.id ?? null], ["Max", max], ["Bracket", r.observedBracket], ["Favourite", fav]]),
    MARKET_LINK(safeUrl(r.url)),
    FOOTER_HTML,
  ]
    .filter(Boolean)
    .join("\n");
}

// Several markets whose day ended in the same tick: one message.
export function formatFinals(reports: SettlementReport[]): string {
  if (reports.length === 1) return formatFinal(reports[0]);
  const head = `<b>🏁 Day over · ${reports.length} markets</b>`;
  const blocks: string[] = [];
  let len = head.length + FOOTER_HTML.length + 160;
  let shown = 0;
  for (const r of reports) {
    const o = r.observed;
    const facts = [o ? `Final max ${o.maxMarketValue}°${r.settlement.unit}` : "No qualifying report", r.observedBracket ? `bracket ${r.observedBracket}` : null].filter(Boolean).join(" · ");
    const url = safeUrl(r.url);
    const block = [`• <b>${escapeHtml(r.city)}</b> · ${escapeHtml(prettyDate(r.date))}`, `   ${escapeHtml(facts)}${url ? ` · ${MARKET_LINK(url)}` : ""}`].join("\n");
    if (len + block.length + 2 > TELEGRAM_MAX_TEXT) break;
    blocks.push(block);
    len += block.length + 2;
    shown++;
  }
  const more = reports.length - shown;
  return [head, "", blocks.join("\n\n"), ...(more > 0 ? ["", `…and ${more} more`] : []), "", FOOTER_HTML].join("\n");
}

// ---------- saved state ----------

// What is saved between restarts. Public alert data only (no token, no chat ids).
export interface TelegramState {
  seen: Record<string, number>; // alert key -> when posted or dropped (ms)
  pending: SettlementAlert[]; // minor alerts waiting for the next digest
  lastDigestAt: number; // ms, 0 = never
  tracked: Record<string, { end: number; city: string }>; // markets awaiting their day-over post
}

const ALERT_TYPE_SET = new Set<string>(ALERT_TYPES);
// Reads a saved state, dropping anything malformed or older than the TTLs.
// Missing or unreadable file: an empty state (never fatal).
export function loadTelegramState(file: string | undefined, now: number): TelegramState {
  const empty: TelegramState = { seen: {}, pending: [], lastDigestAt: 0, tracked: {} };
  if (!file) return empty;
  let j: any;
  try {
    j = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return empty;
  }
  const out = empty;
  for (const [k, t] of Object.entries(j?.seen ?? {})) if (typeof t === "number" && k.length <= 400 && t >= now - TELEGRAM_SEEN_TTL_MS && t <= now + 60_000) out.seen[k] = t;
  for (const e of Array.isArray(j?.pending) ? j.pending.slice(0, TELEGRAM_MAX_PENDING) : []) {
    if (e && typeof e.id === "string" && typeof e.marketId === "string" && ALERT_TYPE_SET.has(e.type) && Number.isFinite(Date.parse(e.at)) && Date.parse(e.at) >= now - TELEGRAM_MAX_EVENT_AGE_MS) out.pending.push(e);
  }
  if (typeof j?.lastDigestAt === "number" && j.lastDigestAt <= now + 60_000) out.lastDigestAt = j.lastDigestAt;
  for (const [id, v] of Object.entries(j?.tracked ?? {}) as [string, any][]) {
    if (v && typeof v.end === "number" && v.end + TELEGRAM_FINAL_GIVE_UP_MS > now) out.tracked[id] = { end: v.end, city: String(v.city ?? "").slice(0, 80) };
  }
  return out;
}

// Atomic write (temp file + rename); a disk error keeps the state in memory.
export function saveTelegramState(file: string | undefined, state: TelegramState): boolean {
  if (!file) return false;
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

// ---------- commands ----------

export interface ParsedCommand {
  cmd: string;
  arg: string;
}

// "/city@MyBot  New York" -> { cmd: "city", arg: "New York" }. Null for
// non-commands and commands addressed to another bot.
export function parseCommand(text: unknown, botUsername?: string | null): ParsedCommand | null {
  if (typeof text !== "string") return null;
  const m = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  if (m[2] && botUsername && m[2].toLowerCase() !== botUsername.toLowerCase()) return null;
  return { cmd: m[1].toLowerCase(), arg: (m[3] ?? "").trim().replace(/\s+/g, " ").slice(0, 80) };
}

const channelLink = (cfg: Pick<TelegramConfig, "channel" | "publicLink">) => (cfg.publicLink ? `<a href="${escapeHtml(cfg.publicLink)}">${escapeHtml(cfg.channel)}</a>` : escapeHtml(cfg.channel));
const PAID_ROUTES = [
  ["Weather briefing", "$0.01", "/briefing?city=NYC"],
  ["Market brief", "$0.03", "/market-brief?city=NYC"],
  ["Agent vs market, one market", "$0.02", "/signal/weather-markets"],
  ["Agent vs market, all markets", "$0.05", "/signal/weather-markets"],
] as const;

export function helpText(cfg: Pick<TelegramConfig, "channel" | "publicLink">): string {
  return [
    "<b>Weather Market Alerts</b>",
    "Settlement facts for Polymarket highest-temperature markets, read from the station each market settles on.",
    "",
    "<b>Free alerts</b>",
    `${channelLink(cfg)} posts when the observed max rules out a bracket or the favourite, when the max is 0.1 °C from a rounding boundary, and when station reports go missing.`,
    "",
    "<b>Commands</b>",
    "/city &lt;name&gt; – today's summary for one city",
    "/cities – cities with a market today",
    "/help – this message",
    "",
    "<b>Paid routes (x402, per request)</b>",
    ...PAID_ROUTES.map(([name, price, path]) => `<a href="${SITE}${path}">${escapeHtml(name)}</a> – ${price}`),
    "",
    `<a href="${SITE}">${TELEGRAM_FOOTER_HOST}</a> · ${channelLink(cfg)}`,
    "<i>Not financial advice. Not affiliated with Polymarket.</i>",
  ].join("\n");
}

// The pinned channel introduction (npm run telegram:welcome).
export function welcomeText(cfg: Pick<TelegramConfig, "channel" | "publicLink">, botUsername?: string | null): string {
  return [
    "<b>Welcome to Weather Market Alerts</b>",
    "Settlement facts for Polymarket “Highest temperature” markets, read from the weather station each market settles on.",
    "",
    "<b>What this channel posts</b>",
    "• A bracket, or the market's favourite, ruled out by the observed daily max",
    "• A daily max sitting 0.1 °C from a rounding boundary",
    "• Station reports missing while the local day still has hours to run",
    "Each post gives the observed max in the market's unit, the time in station local time, the hours left in the local day and a link to the market.",
    "",
    "<b>Data sources</b>",
    "• Routine METAR reports via aviationweather.gov (Iowa Environmental Mesonet as a fallback); the Hong Kong Observatory for Hong Kong",
    "• Each market's own resolution rules on Polymarket: station, unit and rounding",
    "Observations are provisional; every market resolves on its own rules and source.",
    "",
    "<b>Ask the bot</b>",
    `${botUsername ? `Message @${escapeHtml(botUsername)} with` : "Send the bot"} /city London for today's summary of one market, or /cities for the full list.`,
    "",
    "<b>Free data and paid routes</b>",
    `Free settlement API at <a href="${SITE}">${TELEGRAM_FOOTER_HOST}</a>. Paid per request over x402: weather briefing $0.01, market brief $0.03, agent vs market $0.02 (one market) or $0.05 (all).`,
    "",
    "<i>Not financial advice. Not affiliated with Polymarket.</i>",
  ].join("\n");
}

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const slugOf = (r: SettlementReport) => norm((/highest-temperature-in-(.+)-on-/.exec(r.url) ?? /highest-temperature-in-(.+)-on-/.exec(r.marketId) ?? [])[1] ?? "");

export function findReport(reports: SettlementReport[], name: string): SettlementReport | undefined {
  const q = norm(name);
  if (!q) return undefined;
  return (
    reports.find((r) => norm(r.city) === q || slugOf(r) === q || (r.settlement.station?.id ?? "").toLowerCase() === q) ??
    reports.find((r) => norm(r.city).startsWith(q) || slugOf(r).startsWith(q))
  );
}

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
}

// Up to three city names closest to what was typed.
export function closestCities(names: string[], typed: string, max = 3): string[] {
  const q = norm(typed);
  if (!q) return [];
  const scored = [...new Set(names)].map((n) => {
    const c = norm(n);
    const score = c.includes(q) || q.includes(c) ? 0 : editDistance(q, c.slice(0, Math.max(q.length, Math.min(c.length, q.length + 2)))) / Math.max(q.length, 1);
    return { n, score };
  });
  return scored.filter((s) => s.score <= 0.5).sort((a, b) => a.score - b.score || a.n.localeCompare(b.n)).slice(0, max).map((s) => s.n);
}

export function unknownCityText(typed: string, names: string[]): string {
  const near = closestCities(names, typed);
  return [
    `No market today for “${escapeHtml(typed)}”.`,
    near.length ? `Did you mean ${near.map((n) => `<b>${escapeHtml(n)}</b>`).join(", ")}? Try /city ${escapeHtml(near[0])}.` : "Send /cities for the full list.",
  ].join("\n");
}

export function citySummary(r: SettlementReport): string {
  const st = r.settlement.station;
  const o = r.observed;
  const unit = r.settlement.unit;
  const live = r.brackets.filter((b) => b.status !== "dead");
  const status = r.phase === "day_over" ? "Local day over, awaiting resolution" : r.phase === "not_started" ? "Local day not started yet" : `Local day in progress, ${hoursText(r.localDay.hoursLeft)} left`;
  const maxAt = o ? stationTime(o.maxAt, tzOf(r)) : null;
  const block = factsBlock([
    ["Station", st ? `${st.id}${st.name ? `, ${st.name}` : ""}` : r.settlement.resolutionSource ?? "unknown"],
    ["Max", o ? `${o.maxMarketValue}°${unit}${unit === "F" || o.maxCelsius !== o.maxMarketValue ? ` (${o.maxCelsius.toFixed(1)} °C)` : ""}${maxAt ? ` at ${maxAt}` : ""}` : "no qualifying report yet"],
    ["Favourite", r.favourite ? `${r.favourite.label}, ${cents(r.favourite.yesPrice) ?? "n/a"}${r.favourite.isDead ? " (ruled out)" : ""}` : "none"],
    ["Live", live.length ? live.map((b) => `${b.label}${cents(b.yesPrice) ? ` ${cents(b.yesPrice)}` : ""}`).join(", ") : "none"],
    ["Ruled out", r.deadBrackets.length ? r.deadBrackets.join(", ") : "none"],
  ]);
  return [`<b>${escapeHtml(r.city)} · ${escapeHtml(prettyDate(r.date))}</b>`, escapeHtml(status), block, MARKET_LINK(safeUrl(r.url)), FOOTER_HTML].filter(Boolean).join("\n");
}

export function citiesText(reports: SettlementReport[]): string {
  const names = [...new Set(reports.map((r) => r.city))].sort((a, b) => a.localeCompare(b));
  if (!names.length) return "No market has a local day of today right now. Try again later.";
  const body = escapeHtml(names.join(", "));
  return [`<b>Cities with a market today (${names.length})</b>`, body.length > TELEGRAM_MAX_TEXT - 200 ? body.slice(0, TELEGRAM_MAX_TEXT - 200) + "…" : body, "", "Send /city &lt;name&gt; for a summary."].join("\n");
}

// One Bot API call outside the running service (the welcome script). Throws
// on an error answer; the message never contains the token.
export async function telegramCall(cfg: Pick<TelegramConfig, "token">, method: string, body: Record<string, unknown>, doFetch: typeof fetch = fetch): Promise<any> {
  let res: Response;
  try {
    res = await doFetch(`${TELEGRAM_API}/bot${cfg.token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  } catch (e: any) {
    throw new Error(`${method} failed (${String(e?.message ?? e).split(cfg.token).join("<token>").slice(0, 120)})`);
  }
  const j: any = await res.json().catch(() => null);
  if (!res.ok || !j?.ok) throw new Error(`${method} answered ${res.status}${j?.description ? `: ${String(j.description).slice(0, 120)}` : ""}`);
  return j.result;
}

// ---------- runtime ----------

export interface TelegramStats {
  channel: string;
  posts: number;
  postedEvents: number;
  postFailures: number;
  rateLimited: number;
  commands: number;
  commandsRateLimited: number;
  lastPostAt: string | null;
  startedAt: string;
  digests: number; // digest messages of minor alerts
  finals: number; // day-over posts (markets)
  pendingMinor: number; // minor alerts waiting for the next digest
}

export interface TelegramDeps {
  fetch?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  // Today's settlement reports (the cached /settlement/today ones).
  today?: () => Promise<{ markets: SettlementReport[] }>;
  // One city's report when it is not in today's list (aliases, station ids).
  one?: (city: string) => Promise<{ report: SettlementReport }>;
  // A market's report after its local day ended (default: settlementFor by
  // market id), for the day-over post.
  final?: (marketId: string) => Promise<SettlementReport>;
  // Where sent keys, the pending digest and tracked markets are saved
  // (undefined = memory only).
  stateFile?: string;
  digestEveryMs?: number; // default TELEGRAM_DIGEST_EVERY_MS
  poll?: boolean; // default true; tests turn the long-poller off
  tick?: boolean; // default true; tests drive ticks by hand
}

export interface TelegramHandle {
  readonly config: TelegramConfig;
  tick(): Promise<number>; // posts made this tick
  handleUpdate(u: any): Promise<void>;
  pollOnce(): Promise<void>;
  stats(): TelegramStats;
  stop(): void;
}

let pollerActive = false;

export function startTelegram(config: TelegramConfig | undefined = telegramConfig(), deps: TelegramDeps = {}): TelegramHandle | undefined {
  const log = deps.log ?? ((m: string) => console.log(m));
  if (!config) {
    log("telegram: off");
    return undefined;
  }
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((res) => (setTimeout(res, ms) as any)?.unref?.()));
  const setI = deps.setInterval ?? setInterval;
  const clearI = deps.clearInterval ?? clearInterval;
  const today =
    deps.today ??
    (async () => {
      const { settlementToday } = await import("./settlement.js");
      return settlementToday();
    });
  const one =
    deps.one ??
    (async (city: string) => {
      const { settlementFor } = await import("./settlement.js");
      return settlementFor({ city });
    });
  const finalReport =
    deps.final ??
    (async (marketId: string) => {
      const { settlementFor } = await import("./settlement.js");
      return (await settlementFor({ market: marketId })).report;
    });
  const digestEvery = deps.digestEveryMs ?? TELEGRAM_DIGEST_EVERY_MS;
  const stateFile = deps.stateFile;

  const saved = loadTelegramState(stateFile, now());
  const seen = new Map<string, number>(Object.entries(saved.seen)); // alert key -> when posted or dropped
  const pending = new Map<string, SettlementAlert>(saved.pending.map((e) => [alertKey(e), e])); // minor alerts for the next digest
  let lastDigestAt = saved.lastDigestAt;
  const tracked = new Map<string, { end: number; city: string }>(Object.entries(saved.tracked)); // markets awaiting the day-over post
  let dirty = false;
  let saveFailed = false;
  const persist = () => {
    if (!stateFile || !dirty) return;
    dirty = false;
    const ok = saveTelegramState(stateFile, { seen: Object.fromEntries(seen), pending: [...pending.values()], lastDigestAt, tracked: Object.fromEntries(tracked) });
    if (!ok && !saveFailed) log("telegram: could not save alert state; keeping it in memory");
    saveFailed = !ok;
  };
  const sent: number[] = []; // send times, last hour
  const chatHits = new Map<number | string, number[]>();
  let booted = false;
  let ticking = false;
  let stopped = false;
  let pausedUntil = 0;
  let offset = 0;
  let botUsername: string | null = null;
  let failing = false;
  let conflict = false; // getUpdates answered 409 (another poller)
  const st: TelegramStats = { channel: config.channel, posts: 0, postedEvents: 0, postFailures: 0, rateLimited: 0, commands: 0, commandsRateLimited: 0, lastPostAt: null, startedAt: new Date(now()).toISOString(), digests: 0, finals: 0, pendingMinor: 0 };

  const logErr = (what: string, e: any) => {
    // Never log the token: messages from fetch can carry the request URL.
    const msg = String(e?.message ?? e).split(config.token).join("<token>").slice(0, 160);
    if (!failing) log(`telegram: ${what} failed (${msg})`);
    failing = true;
  };

  // One API call. Returns the parsed body, or throws; a 429 sets pausedUntil
  // and throws a RateLimited error with retryAfterMs.
  class RateLimited extends Error {
    retryAfterMs: number;
    constructor(retryAfterMs: number) {
      super(`rate limited for ${Math.round(retryAfterMs / 1000)} s`);
      this.retryAfterMs = retryAfterMs;
    }
  }
  const api = async (method: string, body: Record<string, unknown>, timeoutMs = 20_000): Promise<any> => {
    const res = await doFetch(`${TELEGRAM_API}/bot${config.token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    let j: any = null;
    try {
      j = await res.json();
    } catch {}
    if (res.status === 429 || j?.error_code === 429) {
      const ra = Number(j?.parameters?.retry_after ?? res.headers?.get?.("retry-after") ?? 30);
      const ms = Math.min(3600, Math.max(1, Number.isFinite(ra) ? ra : 30)) * 1000;
      pausedUntil = Math.max(pausedUntil, now() + ms);
      st.rateLimited++;
      throw new RateLimited(ms);
    }
    if (!res.ok || !j?.ok) throw new Error(`${method} answered ${res.status}${j?.description ? `: ${String(j.description).slice(0, 100)}` : ""}`);
    if (failing) log("telegram: API answering again");
    failing = false;
    return j.result;
  };

  // Send with one wait-and-retry on a short 429.
  const send = async (chatId: number | string, text: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = pausedUntil - now();
      if (wait > 0) {
        if (wait > 30_000) return false;
        await sleep(wait);
      }
      try {
        await api("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
        return true;
      } catch (e: any) {
        if (e instanceof RateLimited && attempt === 0 && e.retryAfterMs <= 30_000) continue;
        logErr("sendMessage", e);
        return false;
      }
    }
    return false;
  };

  const underCap = () => {
    const t = now();
    while (sent.length && sent[0] <= t - 3600_000) sent.shift();
    return sent.length < TELEGRAM_MAX_PER_HOUR;
  };

  const prune = () => {
    const t = now();
    for (const [id, at] of seen) if (at < t - TELEGRAM_SEEN_TTL_MS) {
      seen.delete(id);
      dirty = true;
    }
    for (const [chat, hits] of chatHits) if (!hits.length || hits[hits.length - 1] < t - 60_000) chatHits.delete(chat);
  };

  const markSeen = (key: string, at: number) => {
    seen.set(key, at);
    dirty = true;
  };

  // Markets whose local day ended: their final report (lookups bounded per tick).
  const collectFinals = async (t: number): Promise<SettlementReport[]> => {
    const out: SettlementReport[] = [];
    let lookups = 0;
    for (const [id, tr] of [...tracked]) {
      if (seen.has(finalKey(id))) {
        tracked.delete(id);
        dirty = true;
        continue;
      }
      if (t < tr.end + TELEGRAM_FINAL_GRACE_MS) continue;
      if (t > tr.end + TELEGRAM_FINAL_GIVE_UP_MS) {
        tracked.delete(id);
        dirty = true;
        continue;
      }
      if (lookups++ >= TELEGRAM_FINALS_PER_TICK) break;
      try {
        const r = await finalReport(id);
        if (r.phase !== "day_over") continue; // not over by its own clock yet: next tick
        if (r.observed) out.push(r);
        else {
          markSeen(finalKey(id), t); // nothing to report for this day
          tracked.delete(id);
        }
      } catch (e: any) {
        if (e instanceof SettlementNotFound) {
          tracked.delete(id);
          dirty = true;
        } else logErr("day-over lookup", e);
      }
    }
    return out;
  };

  const tick = async (): Promise<number> => {
    if (ticking || stopped) return 0;
    ticking = true;
    let posts = 0;
    try {
      prune();
      const t = now();
      const { markets } = await today();
      const byMarket = new Map(markets.map((r) => [r.marketId, r]));
      // Remember today's markets for their day-over post.
      for (const r of markets) {
        const end = Date.parse(r.localDay.end);
        if (!Number.isFinite(end) || seen.has(finalKey(r.marketId))) continue;
        const prev = tracked.get(r.marketId);
        if (!prev || prev.end !== end) {
          tracked.set(r.marketId, { end, city: r.city });
          dirty = true;
        }
      }
      const events = alertsFrom(markets, t - TELEGRAM_MAX_EVENT_AGE_MS, t).filter((e) => !seen.has(alertKey(e)) && !pending.has(alertKey(e)));
      if (!booted) {
        booted = true;
        for (const e of events) if (Date.parse(e.at) < t - TELEGRAM_BOOT_SKIP_MS) markSeen(alertKey(e), t);
      }
      const fresh = events.filter((e) => !seen.has(alertKey(e)));
      // Events never posted (late_in_day, stale with little day left) are marked seen.
      const items = selectItems(fresh, markets);
      const posted = new Set(items.flatMap((i) => i.events.map((e) => alertKey(e))));
      for (const e of fresh) if (!posted.has(alertKey(e))) markSeen(alertKey(e), t);
      const important = items.filter((i) => isImportant(i.kind));
      // Minor alerts join the pending digest.
      for (const i of items) if (!isImportant(i.kind)) for (const e of i.events) {
        if (pending.size >= TELEGRAM_MAX_PENDING) break;
        pending.set(alertKey(e), e);
        dirty = true;
      }
      const finals = await collectFinals(t);
      // The digest is due when the window since the last one has passed.
      let minor: AlertItem[] = [];
      if (pending.size && t - lastDigestAt >= digestEvery) {
        const keep: SettlementAlert[] = [];
        for (const [k, e] of pending) {
          if (Date.parse(e.at) >= t - TELEGRAM_MAX_EVENT_AGE_MS && stillRelevant(e, byMarket.get(e.marketId))) keep.push(e);
          else {
            pending.delete(k);
            markSeen(k, t); // no longer true: dropped, never posted
          }
        }
        minor = selectItems(keep, markets);
        // Pending alerts selectItems leaves out (stale with too little day left) are dropped.
        const inDigest = new Set(minor.flatMap((i) => i.events.map((e) => alertKey(e))));
        for (const e of keep) if (!inDigest.has(alertKey(e))) {
          pending.delete(alertKey(e));
          markSeen(alertKey(e), t);
        }
      }
      type Batch = { text: string; items: AlertItem[]; digest: boolean; finals?: SettlementReport[] };
      const batches: Batch[] = [];
      if (important.length > TELEGRAM_GROUP_OVER) {
        // Many important alerts in one tick: one digest, with the minor ones due.
        const all = [...important, ...minor];
        batches.push({ text: formatDigest(all).text, items: all, digest: minor.length > 0 }); // the "…and N more" tail links to the full list
      } else for (const i of important) batches.push({ text: formatItem(i), items: [i], digest: false });
      if (finals.length) batches.push({ text: formatFinals(finals), items: [], digest: false, finals });
      if (minor.length && important.length <= TELEGRAM_GROUP_OVER) batches.push({ text: minor.length === 1 ? formatItem(minor[0]) : formatDigest(minor).text, items: minor, digest: true });
      for (const b of batches) {
        if (!underCap()) {
          log(`telegram: hourly cap of ${TELEGRAM_MAX_PER_HOUR} messages reached; holding the rest`);
          break;
        }
        const ok = await send(config.channel, b.text);
        if (!ok) {
          st.postFailures++;
          break; // try again next tick
        }
        sent.push(now());
        posts++;
        st.posts++;
        st.lastPostAt = new Date(now()).toISOString();
        for (const i of b.items) for (const e of i.events) {
          markSeen(alertKey(e), now());
          pending.delete(alertKey(e));
          st.postedEvents++;
        }
        for (const r of b.finals ?? []) {
          markSeen(finalKey(r.marketId), now());
          tracked.delete(r.marketId);
          st.finals++;
        }
        if (b.digest) {
          lastDigestAt = now();
          st.digests++;
          dirty = true;
        }
      }
    } catch (e: any) {
      logErr("alerts tick", e);
    } finally {
      persist();
      ticking = false;
    }
    return posts;
  };

  const chatAllowed = (chat: number | string) => {
    const t = now();
    const hits = (chatHits.get(chat) ?? []).filter((x) => x > t - 60_000);
    if (hits.length >= TELEGRAM_CHAT_LIMIT_PER_MIN) {
      chatHits.set(chat, hits);
      return false;
    }
    hits.push(t);
    chatHits.set(chat, hits);
    return true;
  };

  const answer = async (cmd: ParsedCommand): Promise<string | null> => {
    switch (cmd.cmd) {
      case "start":
      case "help":
        return helpText(config);
      case "cities":
        return citiesText((await today()).markets);
      case "city": {
        if (!cmd.arg) return "Send /city followed by a city name, for example /city London. /cities lists every city with a market today.";
        const t = await today();
        let r = findReport(t.markets, cmd.arg);
        if (!r) {
          try {
            r = (await one(cmd.arg)).report;
          } catch (e) {
            if (!(e instanceof SettlementNotFound)) throw e;
          }
        }
        return r ? citySummary(r) : unknownCityText(cmd.arg, t.markets.map((x) => x.city));
      }
      default:
        return null;
    }
  };

  const handleUpdate = async (u: any): Promise<void> => {
    try {
      const m = u?.message;
      if (!m || typeof m.text !== "string" || m.from?.is_bot) return;
      const chatId = m.chat?.id;
      if (chatId === undefined || chatId === null) return;
      const isPrivate = m.chat?.type === "private";
      const cmd = parseCommand(m.text, botUsername);
      if (!cmd) {
        if (!isPrivate) return; // groups: commands only
        if (!chatAllowed(chatId)) return;
        await send(chatId, helpText(config));
        return;
      }
      if (!chatAllowed(chatId)) {
        st.commandsRateLimited++;
        return;
      }
      let text: string | null;
      try {
        text = await answer(cmd);
      } catch (e: any) {
        text = "Settlement data is unavailable right now. Please try again in a few minutes.";
        logErr(`/${cmd.cmd}`, e);
      }
      if (text === null) {
        if (!isPrivate) return;
        text = "Unknown command. Send /help to see what the bot can do.";
      }
      st.commands++;
      await send(chatId, text);
    } catch (e: any) {
      logErr("update", e);
    }
  };

  const pollOnce = async (): Promise<void> => {
    if (now() < pausedUntil) {
      await sleep(Math.min(60_000, pausedUntil - now()));
      return;
    }
    if (botUsername === null) {
      try {
        botUsername = String((await api("getMe", {}))?.username ?? "") || null;
      } catch {}
    }
    try {
      const updates: any[] = await api("getUpdates", { offset, timeout: TELEGRAM_POLL_TIMEOUT_S, allowed_updates: ["message"] }, (TELEGRAM_POLL_TIMEOUT_S + 15) * 1000);
      conflict = false;
      for (const u of Array.isArray(updates) ? updates : []) {
        if (Number.isInteger(u?.update_id) && u.update_id >= offset) offset = u.update_id + 1;
        await handleUpdate(u);
      }
    } catch (e: any) {
      if (!(e instanceof RateLimited)) {
        if (/answered 409/.test(String(e?.message))) {
          // Telegram allows one getUpdates poller per bot. During a deploy the
          // old and new instance overlap for a few seconds and the old one gets
          // 409; that is not a failure, so it is said plainly, once per streak.
          if (!conflict) log("telegram: another instance is polling the bot (normal for a moment during a deploy); waiting 60 s");
          conflict = true;
          await sleep(60_000);
        } else {
          logErr("getUpdates", e);
          await sleep(5_000);
        }
      }
    }
  };

  let timer: any;
  if (deps.tick !== false) {
    timer = setI(() => void tick(), TELEGRAM_TICK_MS);
    timer?.unref?.();
    // First tick shortly after boot (marks old events seen).
    const first: any = setTimeout(() => void tick(), 20_000);
    first?.unref?.();
  }
  if (deps.poll !== false && !pollerActive) {
    pollerActive = true;
    void (async () => {
      while (!stopped) {
        try {
          await pollOnce();
        } catch (e: any) {
          logErr("poll", e);
          await sleep(5_000);
        }
      }
      pollerActive = false;
    })();
  }
  log(`telegram: on (channel ${config.channel})`);
  return {
    config,
    tick,
    handleUpdate,
    pollOnce,
    stats: () => ({ ...st, pendingMinor: pending.size }),
    stop: () => {
      stopped = true;
      if (timer) clearI(timer);
    },
  };
}
