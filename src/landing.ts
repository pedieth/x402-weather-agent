// Human-readable landing page served at GET / to browsers (Accept: text/html).
// Agents and curl keep getting the JSON service info from the same route.
// Self-contained: inline CSS, no external fonts, scripts or images.
import { THEME_CSS, THEME_HEAD_SCRIPT, THEME_TOGGLE } from "./theme.js";


const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

// One-click MCP install links. Each carries its own ref tag so /stats/sources
// can count installs that came from the landing page.
export function cursorInstallUrl(base: string): string {
  const config = Buffer.from(JSON.stringify({ url: `${base}/mcp?ref=cursor` })).toString("base64");
  return `https://cursor.com/install-mcp?name=x402-weather&config=${encodeURIComponent(config)}`;
}
export function vscodeInstallUrl(base: string): string {
  return `https://insiders.vscode.dev/redirect/mcp/install?name=x402-weather&config=${encodeURIComponent(JSON.stringify({ type: "http", url: `${base}/mcp?ref=vscode` }))}`;
}

export const PAGE_CSS = `:root{--bg:#0f1115;--card:#171a21;--line:#262b35;--text:#e8eaed;--muted:#9aa3b2;--accent:#35d07f;--accent2:#fcff52;--on-accent:#0b0d10;--pre-bg:#0b0d10;--pre-text:#cfd6e0;--warn-line:#5a4a12;--warn-bg:#1f1a0b;--warn-text:#f3dc8a;--err:#ff8a80;--toggle-bg:#171a21;--toggle-line:#262b35;--toggle-icon:#e8eaed}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{max-width:880px;margin:0 auto;padding:56px 20px 56px}
h1{font-size:34px;line-height:1.2;margin:0 0 12px}
h2{font-size:20px;margin:40px 0 14px}
p{margin:0 0 12px;color:var(--muted)}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.badges{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0 26px}
.badge{border:1px solid var(--line);border-radius:999px;padding:4px 12px;font-size:13px;color:var(--text);background:var(--card)}
.badge b{color:var(--accent)}
.badge .net-base{color:var(--net-base,#4c8dff);font-weight:600}
.badge .net-celo{color:var(--net-celo,#fcff52);font-weight:600}
.cta{display:flex;flex-wrap:wrap;gap:10px}
.btn{display:inline-block;padding:10px 16px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--text);font-weight:600}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:14px}
.proof{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin:28px 0 8px}
.proof .card{padding:16px}
.proof .big{font-size:22px;font-weight:700;color:var(--text);margin:0 0 4px}
.price{font-size:22px;font-weight:700;color:var(--accent);margin:8px 0 6px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px}
.card h3{margin:0 0 6px;font-size:16px}
.card p{margin:0;font-size:14px}
.step{color:var(--accent2);font-size:13px;font-weight:700;letter-spacing:.04em}
table{width:100%;border-collapse:collapse;font-size:14px;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600}
tr:last-child td{border-bottom:0}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
pre{background:var(--pre-bg);border:1px solid var(--line);border-radius:10px;padding:14px;overflow-x:auto;margin:0 0 12px;color:var(--pre-text)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}
footer{margin-top:48px;color:var(--muted);font-size:13px;border-top:1px solid var(--line);padding-top:18px}
${THEME_CSS}`;

const CELOSCAN = "https://celoscan.io";
const PROOF = [
  { label: "Agent buys data", detail: "Paid $0.01 USDT for Chainstack Celo RPC via its session key", tx: "0xcbfc92f3b31a00fd4a280641402ccf48bcc15ebe963b3cf7cf101b2bd133918b" },
  { label: "Agent sells a briefing", detail: "A third-party buyer paid $0.01 USDT for an NYC briefing", tx: "0x9a62bc14293a10b8cd84cfd5623feca76534ebc073031f9f944b12223336aa51" },
  { label: "ERC-8004 identity", detail: "Agent ID 10170 registered on the Celo identity registry", tx: "0x8ea7d2dee86cecae4f861fb7c594e2e78f32e988dc1a04e63bc44573d4fd49d7" },
  { label: "ERC-8021 attribution", detail: "Direct transaction carrying the attribution tag", tx: "0x67cc686eed922428e382e1dcd32a7ef76374f0db062670765b1a0ef9ea59f1a4" },
];

export function landingHtml(opts: { network: string; payTo: string; cities: string[]; mainnet: boolean; baseUrl: string; status?: unknown; ledger?: unknown; basePayments?: boolean; telegram?: { channel: string; link: string | null } }) {
  const { network, payTo, cities, mainnet, baseUrl, basePayments, telegram } = opts;
  const tokens = mainnet ? "USDC or USDT" : "USDC";
  // Paid HTTP routes (briefing, market brief, signals) take Base USDC first when enabled.
  const paidTokens = basePayments ? "USDC on Base, or USDC or USDT on Celo" : tokens;
  const base = esc(baseUrl.replace(/\/$/, ""));
  return `<!doctype html>
<html lang="en">
<head>
<meta name="google-site-verification" content="_fHkjTyURUE0ifSrxsEf47SzsmmY7i9q3vsnS13s_io" />
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>x402 Weather Agent</title>
<meta name="description" content="Free Polymarket temperature settlement checker and any-city weather for agents, plus paid briefings over x402 on Base and Celo.">
${THEME_HEAD_SCRIPT}
<style>
${PAGE_CSS}</style>
</head>
<body>
${THEME_TOGGLE}
<main>
<h1>x402 Weather Agent</h1>
<p>Weather and Polymarket temperature-market data for agents. Settlement facts for every market and weather for any city are free; briefings, market briefs and agent vs market probabilities are paid per request over x402, no account and no API key.</p>
<div class="badges">
<span class="badge"><b>Live</b> on ${basePayments ? '<span class="net-base">Base</span> and <span class="net-celo">Celo</span>' : mainnet ? "Celo mainnet" : "Celo Sepolia"}</span>
${mainnet ? '<span class="badge">ERC-8004 agent #10170</span>' : ""}
<span class="badge">x402 v2</span>
</div>
<div class="cta">
<a class="btn primary" href="/settlement/today">Settlement checker (free)</a>
<a class="btn" href="/weather?city=Lagos">Any-city weather (free)</a>
<a class="btn" href="/scoreboard">Scoreboard</a>
${telegram?.link ? `<a class="btn" href="${esc(telegram.link)}" rel="noopener">Telegram alerts (free)</a>\n` : ""}<a class="btn" href="/minipay">Pay from MiniPay</a>
<a class="btn" href="/buy">Buy with any wallet</a>
<a class="btn" href="/ledger">Public ledger</a>
<a class="btn" href="https://youtu.be/f6z5Hmz5UhY" rel="noopener">Demo video</a>
<a class="btn" href="https://github.com/pedieth/x402-weather-agent" rel="noopener">Source</a>
</div>

<div class="proof">
<div class="card"><p class="big">4 routes</p><p>Listed in the Coinbase Bazaar catalog</p></div>
<div class="card"><p class="big">Daily commit</p><p>Predictions recorded on Base and Celo before results. <a href="/verify">Verify</a></p></div>
<div class="card"><p class="big">Scored in public</p><p>Agent vs market Brier scores on the <a href="/scoreboard">scoreboard</a></p></div>
<div class="card"><p class="big">From $0.01</p><p>Per request in ${paidTokens}</p></div>
</div>

<h2>Free</h2>
<div class="grid">
<div class="card"><h3>Settlement checker</h3><div class="price">Free</div><p>For every Polymarket highest-temperature market (about 50 cities): the station and rules it settles on, the observed max so far in the station's local day, brackets already ruled out, hours left, the favourite, data freshness and settlement risks.</p><p style="margin-top:10px"><code>GET /settlement/today</code><br><code>GET /settlement?city=London</code></p><p style="margin-top:10px"><a href="/cities">Browse all city pages</a> · <a href="/markets/new">New markets this week</a></p></div>
${telegram ? `<div class="card"><h3>Telegram alerts</h3><div class="price">Free</div><p>A channel that posts when the observed max rules out a bracket or the favourite, when the max sits 0.1 °C from a rounding boundary, and when station reports go missing. The bot answers /city and /cities.</p><p style="margin-top:10px">${telegram.link ? `<a href="${esc(telegram.link)}" rel="noopener">${esc(telegram.channel)}</a>` : esc(telegram.channel)}</p></div>\n` : ""}<div class="card"><h3>Any-city weather</h3><div class="price">Free</div><p>Two-day forecast for any city name or lat/lon worldwide. MET Norway, with NWS first for US places. 30 requests a minute.</p><p style="margin-top:10px"><code>GET /weather?city=Lagos</code></p></div>
</div>

<h2>Paid</h2>
<div class="grid">
<div class="card"><h3>Weather briefing</h3><div class="price">$0.01 ${paidTokens}</div><p>The same two-day forecast for any city, as a paid x402 route without the free rate limit.</p><p style="margin-top:10px"><code>GET /briefing?city=NYC</code></p></div>
<div class="card"><h3>Market brief</h3><div class="price">$0.03 ${paidTokens}</div><p>Polymarket temperature brief at the station the market settles on, with bracket prices.</p><p style="margin-top:10px"><code>GET /market-brief?city=NYC</code></p></div>
<div class="card"><h3>Agent vs Market</h3><div class="price">$0.02 to $0.05</div><p>Agent probability, market probability and their difference for one market or every active market.</p><p style="margin-top:10px"><code>GET /signal/weather-markets</code></p></div>
</div>
<p style="margin-top:12px">Agent vs market probabilities are an experiment; a public <a href="/scoreboard">scoreboard</a> compares the agent with the market. Not financial advice. Not affiliated with Polymarket.</p>

<h2>For agents</h2>
<div class="card">
<p><code>POST /mcp</code> for MCP clients. <code>get_weather_briefing</code> and <code>get_market_brief</code> are free via MCP up to a daily limit per client; the paid HTTP x402 routes above are unchanged. Discovery at <a href="/.well-known/x402"><code>/.well-known/x402</code></a>, <a href="/openapi.json"><code>/openapi.json</code></a> and <a href="/llms.txt"><code>/llms.txt</code></a>. Briefings take any city; examples: ${cities.map((c) => esc(c)).join(", ")}.</p>
<p style="margin-top:12px"><b>Connect in one step</b> (no key, no wallet for the free tools):</p>
<div class="cta" style="margin-top:8px">
<a class="btn" href="${esc(cursorInstallUrl(baseUrl.replace(/\/$/, "")))}" rel="noopener">Add to Cursor</a>
<a class="btn" href="${esc(vscodeInstallUrl(baseUrl.replace(/\/$/, "")))}" rel="noopener">Add to VS Code</a>
<a class="btn" href="/.well-known/mcp/server-card.json">MCP server card</a>
</div>
<pre style="margin-top:12px">claude mcp add --transport http x402-weather ${base}/mcp?ref=landing</pre>
<pre style="margin-top:12px">curl -s "${base}/settlement?city=London"
curl -s "${base}/weather?city=Lagos"
curl -si "${base}/briefing?city=NYC" | grep -i payment-required</pre>
</div>


<footer>
<p>Data: Polymarket gamma API, aviationweather.gov METAR, Hong Kong Observatory, US National Weather Service, MET Norway (CC BY 4.0), GeoNames (CC BY 4.0). Payments to <span class="mono">${esc(payTo)}</span> on ${basePayments ? "Base and Celo" : `<code>${esc(network)}</code>`}. Built by <a href="https://github.com/pedieth" rel="noopener">pedi</a>. <a href="/terms">Terms and support</a>.</p>
<p style="margin-top:8px">Telegram: <a href="https://t.me/WeatherMarketAlerts" target="_blank" rel="noopener">Alerts channel</a> · <a href="https://t.me/WeatherMarketAlertsBot" target="_blank" rel="noopener">Bot (/city, /cities)</a> · Listed on <a href="https://glama.ai/mcp/connectors/io.github.pedieth/x402-weather-agent" target="_blank" rel="noopener">Glama</a></p>
</footer>
</main>
</body>
</html>`;
}
