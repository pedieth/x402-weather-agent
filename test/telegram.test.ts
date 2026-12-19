// Telegram alerts (src/telegram.ts): off when unset, dedupe, boot skip,
// grouping, 429 handling, command parsing, HTML escaping. Mocked fetch; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";

setTestEnv("mainnet");
const S = await import("../src/settlement.js");
const TG = await import("../src/telegram.js");
const { createApp } = await import("../src/app.js");
const { llmsTxt, agentCard } = await import("../src/discovery.js");
const { landingHtml } = await import("../src/landing.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const TOKEN = "123456789:AAtesttokennotreal_abcdefghijklmnop";
const CFG = TG.telegramConfig({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHANNEL: "@WeatherMarketAlerts" })!;

const LADDER: [string, number][] = [["9°C or below", 0.01], ["10°C", 0.04], ["11°C", 0.6], ["12°C", 0.3], ["13°C or higher", 0.05]];
function event(city = "London", slugCity = "london") {
  return {
    slug: `highest-temperature-in-${slugCity}-on-december-19-2026`,
    title: `Highest temperature in ${city} on December 19?`,
    closed: false,
    active: true,
    resolutionSource: "https://aviationweather.gov/api/data/metar?ids=EGLC&format=raw&hours=30",
    description: "This market resolves on London City Airport (EGLC).",
    markets: LADDER.map(([label, p]) => ({ groupItemTitle: label, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(p), String(1 - p)]), active: true, closed: false })),
  };
}
const T = (hhmm: string) => Date.parse(`2026-12-19T${hhmm}:00Z`);
const readings = [
  { at: T("08:00"), tenthsC: 90, fromRemark: true },
  { at: T("10:00"), tenthsC: 104, fromRemark: true },
  { at: T("12:00"), tenthsC: 115, fromRemark: true },
];
function reportAt(now: number, ev = event()) {
  const d = S.describeEvent(ev)!;
  return S.settlementReport(d, S.stationInfo(d)!, { source: "aviationweather.gov METAR for EGLC", readings: readings.filter((r) => r.at <= now), fetchedAt: now }, now);
}

// Fake Bot API: records sendMessage bodies; `answers` queues non-default replies.
function fakeApi(answers: Array<{ status: number; body: any }> = []) {
  const sent: any[] = [];
  const calls: string[] = [];
  const f = (async (u: any, init: any) => {
    const url = String(u);
    const method = url.split("/").pop()!;
    calls.push(method);
    const body = init?.body ? JSON.parse(init.body) : {};
    const next = answers.shift();
    if (next) return new Response(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json" } });
    if (method === "sendMessage") sent.push(body);
    if (method === "getMe") return Response.json({ ok: true, result: { username: "WeatherAlertsBot" } });
    return Response.json({ ok: true, result: { message_id: sent.length } });
  }) as typeof fetch;
  return { fetch: f, sent, calls };
}

function start(opts: { now: () => number; reports: () => any[]; api: ReturnType<typeof fakeApi>; logs?: string[]; sleeps?: number[]; one?: any }) {
  return TG.startTelegram(CFG, {
    fetch: opts.api.fetch,
    now: opts.now,
    log: (m) => opts.logs?.push(m),
    sleep: async (ms) => void opts.sleeps?.push(ms),
    today: async () => ({ markets: opts.reports() }),
    one: opts.one ?? (async () => {
      throw new S.SettlementNotFound("no");
    }),
    poll: false,
    tick: false,
  })!;
}

test("off when unset: config undefined, startTelegram logs off, public pages unchanged", async () => {
  assert.equal(TG.telegramConfig({}), undefined);
  assert.equal(TG.telegramConfig({ TELEGRAM_BOT_TOKEN: TOKEN }), undefined);
  assert.equal(TG.telegramConfig({ TELEGRAM_CHANNEL: "@WeatherMarketAlerts" }), undefined);
  assert.equal(TG.telegramConfig({ TELEGRAM_BOT_TOKEN: "garbage", TELEGRAM_CHANNEL: "@WeatherMarketAlerts" }), undefined);
  assert.equal(TG.telegramPublic({}), undefined);
  const logs: string[] = [];
  assert.equal(TG.startTelegram(undefined, { log: (m) => logs.push(m) }), undefined);
  assert.deepEqual(logs, ["telegram: off"]);
  // Defaults
  assert.deepEqual(TG.telegramPublic({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHANNEL: "@WeatherMarketAlerts" }), { channel: "@WeatherMarketAlerts", link: "https://t.me/WeatherMarketAlerts" });
  assert.equal(TG.telegramPublic({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHANNEL: "-1001234567890", TELEGRAM_PUBLIC_LINK: "https://t.me/+abc" })!.link, "https://t.me/+abc");

  const o = "https://x402-weather-agent.onrender.com";
  assert.ok(!/telegram/i.test(llmsTxt(o, false)));
  assert.ok(!("alerts" in agentCard(o, "0x0", false)));
  // Off: no alerts button or card; the static footer link to the public channel and bot is always there.
  assert.ok(!/Telegram alerts/.test(landingHtml({ network: "eip155:42220", payTo: "0x0", cities: [], mainnet: true, baseUrl: o })));
  const pub = { channel: "@WeatherMarketAlerts", link: "https://t.me/WeatherMarketAlerts" };
  assert.ok(llmsTxt(o, false, pub).includes("[Telegram alerts](https://t.me/WeatherMarketAlerts)"));
  assert.equal((agentCard(o, "0x0", false, pub) as any).alerts.telegram.url, pub.link);
  assert.ok(landingHtml({ network: "eip155:42220", payTo: "0x0", cities: [], mainnet: true, baseUrl: o, telegram: pub }).includes("Telegram alerts (free)"));

  const mk = (telegram?: any) =>
    createApp({ facilitator: mockFacilitator("eip155:42220").facilitator, briefing: async (city: string) => ({ city }), settlementAll: async () => ({ markets: [] }) as any, telegram });
  const off: any = await (await mk().request("/stats")).json();
  assert.ok(!("telegram" in off));
  assert.ok(!/telegram/i.test(await (await mk().request("/llms.txt")).text()));
  const on: any = await (await mk({ public: pub, stats: () => ({ posts: 3, commands: 2 }) }).request("/stats")).json();
  assert.deepEqual(on.telegram, { posts: 3, commands: 2 });
});

test("boot skip + dedupe: old events marked seen at boot, new ones posted once", async () => {
  let now = T("12:10");
  const api = fakeApi();
  const logs: string[] = [];
  const h = start({ now: () => now, reports: () => [reportAt(now)], api, logs });
  assert.ok(logs.includes("telegram: on (channel @WeatherMarketAlerts)"));
  assert.ok(!logs.join("\n").includes(TOKEN));
  // 12:10: "9°C or below" ruled out at 10:00 (130 min ago) is skipped; at 12:00:
  // 10°C, favourite 11°C, rounding edge are posted.
  assert.equal(await h.tick(), 3);
  const texts = api.sent.map((b) => b.text);
  assert.ok(texts.some((t) => t.includes("🔴 Ruled out: 10°C")));
  assert.ok(texts.some((t) => t.includes("🔴 Favourite ruled out: 11°C")));
  assert.ok(texts.some((t) => t.includes("⚠️ Max is 0.1 °C from a rounding boundary")));
  assert.ok(!texts.some((t) => t.includes("9°C or below")));
  for (const b of api.sent) {
    assert.equal(b.chat_id, "@WeatherMarketAlerts");
    assert.equal(b.parse_mode, "HTML");
    assert.deepEqual(b.link_preview_options, { is_disabled: true });
  }
  now = T("12:15");
  assert.equal(await h.tick(), 0, "same events are not posted twice");
  assert.equal(h.stats().posts, 3);
  assert.equal(h.stats().postedEvents, 3);
});

test("selectItems: brackets of one market grouped; late_in_day skipped; stale only with > 3 h left", () => {
  const r = reportAt(T("12:30"));
  const base = { marketId: r.marketId, city: "London", date: "2026-12-19", url: r.url, unit: "C" as const, observed: null, note: "" };
  const ev = (type: any, bracket?: string, hoursLeft = 11.5, at = "2026-12-19T12:00:00.000Z") => ({ ...base, id: `${type}:${bracket ?? ""}:${at}`, at, type, bracket, hoursLeft });
  const items = TG.selectItems([ev("bracket_ruled_out", "9°C or below"), ev("bracket_ruled_out", "10°C"), ev("late_in_day"), ev("rounding_edge")], [r]);
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, "bracket_ruled_out");
  assert.equal(items[0].events.length, 2);
  assert.ok(TG.formatItem(items[0]).includes("2 brackets ruled out: 10°C, 9°C or below") || TG.formatItem(items[0]).includes("2 brackets ruled out: 9°C or below, 10°C"));
  const lateDay = { ...r, localDay: { ...r.localDay, hoursLeft: 2 } };
  assert.equal(TG.selectItems([ev("stale_observations", undefined, 2)], [lateDay]).length, 0);
  assert.equal(TG.selectItems([ev("no_observations", undefined, 5)], [{ ...r, localDay: { ...r.localDay, hoursLeft: 5 } }]).length, 1);
});

test("more than 5 items in a tick go out as one digest message", async () => {
  const now = T("12:10");
  const cities = ["London", "Paris", "Madrid", "Milan", "Munich", "Seoul"].map((c) => reportAt(now, event(c, c.toLowerCase())));
  const api = fakeApi();
  const h = start({ now: () => now, reports: () => cities, api });
  assert.equal(await h.tick(), 1);
  assert.equal(api.sent.length, 1);
  const t = api.sent[0].text as string;
  assert.ok(t.startsWith("<b>Settlement update · 18 alerts in 6 markets</b>"), t.slice(0, 80));
  assert.ok(t.includes("View market"));
  assert.ok(t.length <= 4096);
  assert.equal(h.stats().postedEvents, 18);
});

test("429: a short retry_after is waited out and retried; a long one pauses posting", async () => {
  let now = T("12:10");
  const sleeps: number[] = [];
  const api = fakeApi([{ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests: retry after 2", parameters: { retry_after: 2 } } }]);
  const h = start({ now: () => now, reports: () => [reportAt(now)], api, sleeps });
  assert.equal(await h.tick(), 3);
  assert.ok(sleeps.some((ms) => ms === 2000 || ms === 0), String(sleeps));
  assert.equal(h.stats().rateLimited, 1);

  const api2 = fakeApi([{ status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 120 } } }]);
  const h2 = start({ now: () => now, reports: () => [reportAt(now)], api: api2, sleeps });
  assert.equal(await h2.tick(), 0);
  assert.equal(h2.stats().postFailures, 1);
  now = T("12:11"); // still paused: no call at all
  const before = api2.calls.length;
  assert.equal(await h2.tick(), 0);
  assert.equal(api2.calls.length, before);
  now = T("12:13"); // pause over: the held events go out
  assert.equal(await h2.tick(), 3);
});

test("hourly cap: at most 20 messages an hour", async () => {
  let now = T("12:10");
  let n = 0;
  // Each tick a new rounding-edge-like event: vary the report's max time.
  const api = fakeApi();
  const h = start({
    now: () => now,
    reports: () => {
      const r = reportAt(now);
      return [{ ...r, brackets: [], favourite: null, observed: { ...r.observed!, maxAt: new Date(now - 60_000).toISOString() } }];
    },
    api,
  });
  for (let i = 0; i < 30; i++) {
    now += 60_000;
    n += await h.tick();
  }
  assert.equal(n, 20);
});

test("parseCommand", () => {
  assert.deepEqual(TG.parseCommand("/city  New   York"), { cmd: "city", arg: "New York" });
  assert.deepEqual(TG.parseCommand("/CITY@WeatherAlertsBot London", "weatheralertsbot"), { cmd: "city", arg: "London" });
  assert.equal(TG.parseCommand("/city@OtherBot London", "WeatherAlertsBot"), null);
  assert.deepEqual(TG.parseCommand("/start"), { cmd: "start", arg: "" });
  assert.equal(TG.parseCommand("hello"), null);
  assert.equal(TG.parseCommand(undefined), null);
  assert.equal(TG.parseCommand("/city " + "x".repeat(200))!.arg.length, 80);
});

test("HTML escaping in alerts and command answers", () => {
  assert.equal(TG.escapeHtml(`<b>"A&B"</b>`), "&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;");
  const r = reportAt(T("12:30"));
  const evil = { ...r, city: "<script>&x" };
  const txt = TG.citySummary(evil);
  assert.ok(txt.includes("&lt;script&gt;&amp;x"));
  assert.ok(!txt.includes("<script>"));
  assert.ok(TG.unknownCityText("<img>", ["London"]).includes("&lt;img&gt;"));
  const item = TG.selectItems([{ id: "x", at: "2026-12-19T12:00:00.000Z", type: "rounding_edge", marketId: r.marketId, city: "A<B", date: "2026-12-19", url: 'https://polymarket.com/event/x"onmouseover=1', unit: "C", observed: null, hoursLeft: 5, note: "" } as any], [])[0];
  const t = TG.formatItem(item);
  assert.ok(t.includes("A&lt;B"));
  assert.ok(!t.includes("onmouseover"), "unsafe url dropped");
});

test("formatting: title, one status emoji, aligned facts, station local time with zone, italic footer", () => {
  const r = reportAt(T("12:30"));
  const s = TG.citySummary(r);
  assert.ok(s.startsWith("<b>London · Sat 19 Dec</b>"));
  assert.ok(s.includes("<pre>Station     EGLC"));
  assert.ok(/Max         12°C \(11\.5 °C\) at 12:00 GMT/.test(s), s);
  assert.ok(s.includes(`<a href="${r.url}">View market</a>`));
  assert.ok(s.endsWith("<i>Free data: x402-weather-agent.onrender.com · Not financial advice</i>"));
  assert.equal(TG.stationTime("2026-12-19T17:05:00Z", "America/New_York"), "12:05 EST");
  assert.equal(TG.cents(0.6), "60¢");
  assert.equal(TG.cents(0.004), "<1¢");
  assert.equal(TG.hoursText(11.53), "12 h");
  assert.equal(TG.hoursText(2.04), "2 h");
  assert.equal(TG.prettyDate("2026-12-19"), "Sat 19 Dec");
  const help = TG.helpText(CFG);
  assert.ok(help.includes("$0.01") && help.includes("$0.03") && help.includes("$0.05") && help.includes("$0.02"));
  assert.ok(help.includes('<a href="https://t.me/WeatherMarketAlerts">@WeatherMarketAlerts</a>'));
  const w = TG.welcomeText(CFG, "WeatherAlertsBot");
  assert.ok(w.split("\n").some((l) => l.startsWith("• Routine METAR reports via aviationweather")));
  assert.ok(w.includes("Not financial advice. Not affiliated with Polymarket."));
  // No all-caps words (station ids and METAR aside).
  for (const t of [s, help, w]) assert.deepEqual(t.split(/[^A-Za-z]+/).filter((x) => x.length >= 5 && x === x.toUpperCase() && x !== "METAR"), [], "no all caps");
});

test("closest city suggestions", () => {
  const names = ["London", "Los Angeles", "Lagos", "Paris", "Seoul", "Toronto"];
  assert.equal(TG.closestCities(names, "Londn")[0], "London");
  assert.equal(TG.closestCities(names, "seol")[0], "Seoul");
  assert.deepEqual(TG.closestCities(names, "zzzzzz"), []);
  assert.ok(TG.unknownCityText("Londn", names).includes("Did you mean <b>London</b>"));
  assert.ok(TG.unknownCityText("zzzz", names).includes("/cities"));
});

test("commands: /city, unknown city, /cities, /help; groups only commands; 10 a minute per chat", async () => {
  const now = T("12:30");
  const api = fakeApi();
  const h = start({ now: () => now, reports: () => [reportAt(now)], api });
  const msg = (text: string, type = "private", chat = 1) => ({ update_id: 1, message: { text, chat: { id: chat, type }, from: { id: 9, is_bot: false } } });
  await h.handleUpdate(msg("/city london"));
  assert.ok(api.sent.at(-1).text.startsWith("<b>London · Sat 19 Dec</b>"));
  assert.equal(api.sent.at(-1).chat_id, 1);
  await h.handleUpdate(msg("/city Londn"));
  // "Londn" prefix-matches nothing, but is suggested.
  assert.ok(/Did you mean <b>London<\/b>|London · Sat/.test(api.sent.at(-1).text));
  await h.handleUpdate(msg("/city Atlantis"));
  assert.ok(api.sent.at(-1).text.includes("No market today for “Atlantis”"));
  await h.handleUpdate(msg("/cities"));
  assert.ok(api.sent.at(-1).text.includes("Cities with a market today (1)"));
  await h.handleUpdate(msg("/help"));
  assert.ok(api.sent.at(-1).text.startsWith("<b>Weather Market Alerts</b>"));
  const count = api.sent.length;
  await h.handleUpdate(msg("hello all", "group", 2));
  await h.handleUpdate(msg("/nope", "group", 2));
  assert.equal(api.sent.length, count, "groups: plain text and unknown commands ignored");
  for (let i = 0; i < 15; i++) await h.handleUpdate(msg("/help", "private", 3));
  assert.equal(api.sent.filter((b) => b.chat_id === 3).length, 10);
  assert.ok(h.stats().commandsRateLimited >= 5);
});

test("pollOnce: offset advances, Telegram errors never throw, token never logged", async () => {
  const logs: string[] = [];
  let offsets: number[] = [];
  const f = (async (u: any, init: any) => {
    const method = String(u).split("/").pop();
    if (method === "getMe") return Response.json({ ok: true, result: { username: "WeatherAlertsBot" } });
    if (method === "getUpdates") {
      offsets.push(JSON.parse(init.body).offset);
      if (offsets.length === 1) return Response.json({ ok: true, result: [{ update_id: 41, message: { text: "/help", chat: { id: 5, type: "private" } } }, { update_id: 42 }] });
      throw new Error(`connect ECONNREFUSED ${String(u)}`);
    }
    return Response.json({ ok: true, result: {} });
  }) as typeof fetch;
  const h = TG.startTelegram(CFG, { fetch: f, now: () => T("12:30"), log: (m) => logs.push(m), sleep: async () => {}, today: async () => ({ markets: [] }), poll: false, tick: false })!;
  await h.pollOnce();
  await h.pollOnce();
  assert.deepEqual(offsets, [0, 43]);
  assert.ok(logs.some((l) => l.startsWith("telegram: getUpdates failed")));
  assert.ok(!logs.join("\n").includes(TOKEN));
});
