// Telegram Mini App (GET /app, GET /app/data): renders, no secrets, escaping,
// compact data from the settlement reports. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";

setTestEnv("mainnet");
const S = await import("../src/settlement.js");
const MA = await import("../src/mini-app.js");
const { createApp } = await import("../src/app.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  throw new Error(`unexpected network call in test: ${String(u)}`);
}) as typeof fetch;
process.on("exit", () => (globalThis.fetch = realFetch));

const LADDER: [string, number][] = [["9°C or below", 0.01], ["10°C", 0.04], ["11°C", 0.6], ["12°C", 0.3], ["13°C or higher", 0.05]];
const ev = {
  slug: "highest-temperature-in-london-on-december-19-2026",
  title: "Highest temperature in London on December 19?",
  closed: false,
  active: true,
  resolutionSource: "https://aviationweather.gov/api/data/metar?ids=EGLC&format=raw&hours=30",
  description: "This market resolves on London City Airport (EGLC).",
  markets: LADDER.map(([label, p]) => ({ groupItemTitle: label, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(p), String(1 - p)]), active: true, closed: false })),
};
const T = (hhmm: string) => Date.parse(`2026-12-19T${hhmm}:00Z`);
const NOW = T("12:30");
const d = S.describeEvent(ev)!;
const report = S.settlementReport(d, S.stationInfo(d)!, { source: "fixture", readings: [{ at: T("10:00"), tenthsC: 104, fromRemark: true }, { at: T("12:00"), tenthsC: 115, fromRemark: true }], fetchedAt: NOW }, NOW);

function app(markets: any[] = [report]) {
  return createApp({ facilitator: mockFacilitator("eip155:42220").facilitator, briefing: async (city: string) => ({ city }), settlementAll: async () => ({ markets }) as any, now: () => NOW });
}

test("GET /app renders the Mini App: Telegram script on this page only, theme, refresh, footer, no secrets", async () => {
  const res = await app().request("/app");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  const html = await res.text();
  assert.ok(html.includes(`<script async src="${MA.TELEGRAM_WEB_APP_JS}"`));
  assert.ok(html.includes("w.ready();w.expand()"));
  assert.ok(html.includes("themeParams"));
  assert.ok(html.includes('fetch') || html.includes('"/app/data"'));
  assert.ok(html.includes(`},${MA.MINI_APP_REFRESH_MS});`));
  assert.ok(html.includes('id="q"') && html.includes('id="refresh"'));
  assert.ok(html.includes("Not financial advice. Not affiliated with Polymarket."));
  assert.ok(html.includes("$0.03") && html.includes("$0.05") && html.includes("$0.02") && html.includes("$0.01"));
  assert.ok(html.includes('name="viewport"'));
  for (const secret of ["test-key-not-real", "X402_API_KEY", "TELEGRAM_BOT_TOKEN", "PRIVATE_KEY", "api.telegram.org/bot"]) assert.ok(!html.includes(secret), secret);
  // The Telegram script is not loaded on other pages.
  const landing = await (await app().request("/", { headers: { accept: "text/html" } })).text();
  assert.ok(!landing.includes("telegram-web-app.js"));
});

test("GET /app/data: compact markets from the settlement reports", async () => {
  const res = await app().request("/app/data");
  assert.equal(res.status, 200);
  const j: any = await res.json();
  assert.equal(j.count, 1);
  const m = j.markets[0];
  assert.equal(m.city, "London");
  assert.equal(m.station.id, "EGLC");
  assert.deepEqual(m.observed, { max: 12, maxCelsius: 11.5, at: "12:00 GMT", lastReportMinutes: 30 });
  assert.equal(m.favourite.label, "11°C");
  assert.equal(m.favourite.ruledOut, true);
  assert.deepEqual(m.brackets.filter((b: any) => b.status === "dead").map((b: any) => b.label), ["9°C or below", "10°C", "11°C"]);
  assert.ok(m.risks.some((r: any) => r.code === "rounding_edge" && r.label === "Rounding edge"));
  assert.ok(m.url.startsWith("https://polymarket.com/event/"));
  assert.ok(j.disclaimer);
  const bad = createApp({ facilitator: mockFacilitator("eip155:42220").facilitator, briefing: async (city: string) => ({ city }), settlementAll: async () => { throw new Error("upstream down"); } });
  assert.equal((await bad.request("/app/data")).status, 502);
});

test("client renderer escapes every value and drops unsafe links", () => {
  const R = new Function(`${MA.MINI_APP_RENDER_JS}; return { esc, card, cents };`)();
  assert.equal(R.esc(`<img src=x onerror="a">'&`), "&lt;img src=x onerror=&quot;a&quot;&gt;&#39;&amp;");
  const data = MA.miniAppData([report], NOW).markets[0];
  const evil = { ...data, city: "<script>alert(1)</script>", url: 'javascript:alert(1)', station: { id: '"><b>', name: "<i>x</i>" }, brackets: [{ label: "<u>9</u>", price: 0.5, status: "alive" }], risks: [{ code: "x", label: "<s>r</s>", level: "warn", note: '" onmouseover="x' }] };
  const html: string = R.card(evil);
  assert.ok(!html.includes("<script>") && html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("javascript:"));
  assert.ok(!html.includes("<u>") && !html.includes("<i>x") && !html.includes("<s>r"));
  assert.ok(!/title="" onmouseover/.test(html));
  const ok: string = R.card(data);
  assert.ok(ok.includes(`href="${data.url}"`) && ok.includes("View market") && ok.includes('href="#paid"'));
  assert.ok(ok.includes("12°C") && ok.includes("11.5 °C") && ok.includes("12:00 GMT"));
  assert.equal(R.cents(0.004), "<1¢");
});

test("GET /app: Paid data links scroll to #paid in JS (Telegram webview ignores the hash), developer footer opens externally", async () => {
  const html = await (await app().request("/app")).text();
  assert.ok(html.includes('<section class="paid" id="paid">'));
  assert.ok(html.includes(`closest('a[href="#paid"]')`) && html.includes('getElementById("paid")') && html.includes("scrollIntoView("));
  const dev = 'Developer: <a class="ext" href="https://github.com/pedieth" target="_blank" rel="noopener">pedieth</a>';
  assert.ok(html.includes(dev));
  assert.ok(html.indexOf(dev) > html.indexOf("Not financial advice. Not affiliated with Polymarket."));
});

test("/ and /minipay link the Telegram alerts channel and bot in a new tab", async () => {
  const { landingHtml } = await import("../src/landing.js");
  const { miniPayHtml } = await import("../src/minipay-page.js");
  const pages = [
    landingHtml({ network: "eip155:42220", payTo: "0x0000000000000000000000000000000000000001", cities: ["NYC"], mainnet: true, baseUrl: "https://example.org" }),
    miniPayHtml({ payTo: "0x0000000000000000000000000000000000000001", cities: ["NYC"] }),
  ];
  for (const h of pages) {
    assert.ok(h.includes('<a href="https://t.me/WeatherMarketAlerts" target="_blank" rel="noopener">Alerts channel</a>'));
    assert.ok(h.includes('<a href="https://t.me/WeatherMarketAlertsBot" target="_blank" rel="noopener">Bot (/city, /cities)</a>'));
  }
});

test("GET /app: Paid data says where to buy; briefing row has a Buy with MiniPay button that opens outside Telegram", async () => {
  const html = await (await app().request("/app")).text();
  const paid = html.slice(html.indexOf('<section class="paid" id="paid">'), html.indexOf("</section>", html.indexOf('id="paid"')));
  // Nothing removed: all four rows, prices and the Details link stay.
  for (const s of ["<code>/market-brief?city=NYC</code></span><b>$0.03</b>", "<code>/signal/&lt;market&gt;</code></span><b>$0.02</b>", "<code>/signal/weather-markets</code></span><b>$0.05</b>", "Weather briefing <code>/briefing?city=NYC</code>", "<b>$0.01</b>", 'rel="noopener">Details</a>']) assert.ok(paid.includes(s), s);
  // The button sits on the briefing row and goes to the existing /minipay page, with class ext so tg.openLink opens it.
  const row = paid.slice(paid.indexOf("Weather briefing"), paid.indexOf("</li>", paid.indexOf("Weather briefing")));
  assert.ok(row.includes('<a class="ext buy-btn" href="/minipay" target="_blank" rel="noopener">Buy with MiniPay</a>'));
  assert.equal(paid.split("Buy with MiniPay").length - 1, 1, "only the briefing row gets a buy button");
  assert.ok(html.includes('closest("a.ext")') && html.includes("tg.openLink(a.href)"));
  assert.ok(paid.includes("People: buy the briefing in the MiniPay wallet. Agents: pay per request with x402 (Base or Celo)."));
  assert.ok(html.includes(".paid .buy-btn{") && html.includes("var(--accent)"));
  // Earlier fixes stay: #paid scroll handler and developer footer.
  assert.ok(html.includes(`closest('a[href="#paid"]')`) && html.includes('getElementById("paid")'));
  assert.ok(html.includes('Developer: <a class="ext" href="https://github.com/pedieth" target="_blank" rel="noopener">pedieth</a>'));
  // /minipay itself still serves (it is the page the button opens).
  assert.equal((await app().request("/minipay")).status, 200);
});
