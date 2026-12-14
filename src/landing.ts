// Human-readable landing page served at GET / to browsers (Accept: text/html).
// Agents and curl keep getting the JSON service info from the same route.
// Self-contained: inline CSS, no external fonts, scripts or images.

import type { AgentStatus } from "./agent-status.js";
import type { Ledger } from "./ledger.js";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export const PAGE_CSS = `:root{--bg:#0f1115;--card:#171a21;--line:#262b35;--text:#e8eaed;--muted:#9aa3b2;--accent:#35d07f;--accent2:#fcff52}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{max-width:920px;margin:0 auto;padding:48px 20px 64px}
h1{font-size:34px;line-height:1.2;margin:0 0 12px}
h2{font-size:20px;margin:40px 0 14px}
p{margin:0 0 12px;color:var(--muted)}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.badges{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0 26px}
.badge{border:1px solid var(--line);border-radius:999px;padding:4px 12px;font-size:13px;color:var(--text);background:var(--card)}
.badge b{color:var(--accent)}
.cta{display:flex;flex-wrap:wrap;gap:10px}
.btn{display:inline-block;padding:10px 16px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--text);font-weight:600}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#0b0d10}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px}
.card h3{margin:0 0 6px;font-size:16px}
.card p{margin:0;font-size:14px}
.step{color:var(--accent2);font-size:13px;font-weight:700;letter-spacing:.04em}
table{width:100%;border-collapse:collapse;font-size:14px;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600}
tr:last-child td{border-bottom:0}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
pre{background:#0b0d10;border:1px solid var(--line);border-radius:10px;padding:14px;overflow-x:auto;margin:0 0 12px;color:#cfd6e0}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}
footer{margin-top:48px;color:var(--muted);font-size:13px;border-top:1px solid var(--line);padding-top:18px}
`;

const CELOSCAN = "https://celoscan.io";
const PROOF = [
  { label: "Agent buys data", detail: "Paid $0.01 USDT for Chainstack Celo RPC via its session key", tx: "0xcbfc92f3b31a00fd4a280641402ccf48bcc15ebe963b3cf7cf101b2bd133918b" },
  { label: "Agent sells a briefing", detail: "A third-party buyer paid $0.01 USDT for an NYC briefing", tx: "0x9a62bc14293a10b8cd84cfd5623feca76534ebc073031f9f944b12223336aa51" },
  { label: "ERC-8004 identity", detail: "Agent ID 10170 registered on the Celo identity registry", tx: "0x8ea7d2dee86cecae4f861fb7c594e2e78f32e988dc1a04e63bc44573d4fd49d7" },
  { label: "ERC-8021 attribution", detail: "Direct transaction carrying the attribution tag", tx: "0x67cc686eed922428e382e1dcd32a7ef76374f0db062670765b1a0ef9ea59f1a4" },
];

function statusSection(st: AgentStatus | null | undefined, mainnet: boolean) {
  if (!st) return "";
  const rows: string[] = [];
  if (st.balances) rows.push(`<tr><td>Wallet balance</td><td>${esc(st.balances.CELO)} CELO, ${esc(st.balances.USDT)} USDT, ${esc(st.balances.USDC)} USDC</td></tr>`);
  if (st.identity)
    rows.push(
      `<tr><td>ERC-8004 identity</td><td>Agent #${esc(st.identity.agentId)}, owned by the agent wallet: ${st.identity.ownedByWallet ? "yes" : "no"}${st.identity.endpoint ? `<br><span class="mono">${esc(st.identity.endpoint)}</span>` : ""}</td></tr>`,
    );
  if (st.reputation) {
    const r = st.reputation;
    const summary = r.feedback > 0 ? `${r.feedback} feedback from ${r.clients} client${r.clients === 1 ? "" : "s"}, average ${esc(Number(r.average).toFixed(2))}` : "No feedback yet";
    const link = mainnet ? ` <a href="${CELOSCAN}/address/${esc(r.registry)}" rel="noopener">Reputation Registry</a>` : "";
    rows.push(`<tr><td>ERC-8004 reputation</td><td>${summary}.${link}</td></tr>`);
  }
  if (st.session) {
    const exp = new Date(st.session.expiry * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
    rows.push(`<tr><td>Session key</td><td>${st.session.expired ? "Expired" : "Active"} until ${esc(exp)}. Spend caps per day: ${st.session.caps.map((c) => `${esc(c.perDay)} ${esc(c.asset)}`).join(", ")}. Enforced onchain by the account.${st.session.warning ? `<br><strong>${esc(st.session.warning)}</strong>` : ""}</td></tr>`);
  }
  const j = st.lastJob;
  if (j) {
    const link = j.tx && mainnet ? ` <a href="${CELOSCAN}/tx/${esc(j.tx)}" rel="noopener">${esc(j.tx.slice(0, 10))}...</a>` : "";
    const text =
      j.status === "failed"
        ? `Last run ${esc(j.date)} did not complete; next retry ${esc(j.nextRetryAt ?? "later today")}.`
        : j.status === "skipped"
          ? `${esc(j.date)}: skipped, ${esc(j.reason ?? "session not usable")}.`
        : `${esc(j.date)}: paid ${esc(j.amount ?? "")} to ${esc(j.seller ?? "")}${j.block ? ` for block ${j.block}` : ""}${j.cities ? `, built ${j.cities} city briefings` : ""}.${j.delivery ? ` Delivery check: ${deliveryText(j.delivery)}.` : ""}${link}`;
    rows.push(`<tr><td>Daily job</td><td>${text}</td></tr>`);
  }
  const d = st.deliveries;
  if (d) {
    const text = d.checked || d.unchecked
      ? `${d.ok} of ${d.checked + d.unchecked} purchase${d.checked + d.unchecked === 1 ? "" : "s"} delivered what was paid for${d.failed ? `, ${d.failed} failed the check` : ""}${d.unchecked ? `, ${d.unchecked} could not be checked` : ""}, since the last restart.`
      : "No purchases checked since the last restart.";
    rows.push(`<tr><td>Delivery checks</td><td>${text} Each purchase's answer is checked for the expected format and fresh data before it is used.</td></tr>`);
  }
  if (!rows.length) return "";
  return `<h2>Live agent status</h2>
<p>Read from Celo when this page loads. Also available as JSON at <code>/status</code>.</p>
<table>${rows.join("")}</table>`;
}

function deliveryText(d: { status: string; reason?: string }) {
  if (d.status === "ok") return "ok";
  if (d.status === "failed") return `failed${d.reason ? ` (${esc(d.reason)})` : ""}`;
  return "not checked";
}

const usd = (v: string) => (v.startsWith("-") ? `-$${v.slice(1)}` : `$${v}`);
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

function ledgerSection(l: Ledger | null | undefined, mainnet: boolean) {
  if (!l) return "";
  const t = l.totals;
  const rows = l.entries
    .map((e) => {
      const who = e.label ? esc(e.label) : `<span class="mono">${esc(short(e.counterparty))}</span>`;
      const tx = mainnet ? `<a href="${CELOSCAN}/tx/${esc(e.tx)}" rel="noopener">${esc(short(e.tx))}</a>` : `<span class="mono">${esc(short(e.tx))}</span>`;
      const sign = e.kind === "sale" ? "+" : "-";
      const what = e.kind === "purchase" ? `Bought data from ${who}${e.delivery && e.delivery.status !== "unchecked" ? `<br>Delivery: ${deliveryText(e.delivery)}` : ""}` : e.via === "minipay" ? `Sold a briefing by MiniPay transfer from <span class="mono">${esc(short(e.counterparty))}</span>` : `Sold a briefing to ${who}`;
      return `<tr><td>${esc(e.at.slice(0, 10))}</td><td>${what}</td><td>${sign}${esc(e.amount)} ${esc(e.token)}</td><td>${tx}</td></tr>`;
    })
    .join("");
  return `<h2>Ledger</h2>
<p>Every payment the agent has received or made over x402 or MiniPay, read from Celo token transfers. Earned <b>${esc(usd(t.earned))}</b> from ${t.sales} sale${t.sales === 1 ? "" : "s"}, spent <b>${esc(usd(t.spent))}</b> on ${t.purchases} purchase${t.purchases === 1 ? "" : "s"}, net <b>${esc(usd(t.net))}</b>. ${esc(l.note)} JSON at <code>/ledger</code>.</p>
${rows ? `<table><tr><th>Date (UTC)</th><th>What</th><th>Amount</th><th>Transaction</th></tr>${rows}</table>` : "<p>No x402 payments yet.</p>"}`;
}

export function landingHtml(opts: { network: string; payTo: string; cities: string[]; mainnet: boolean; baseUrl: string; status?: AgentStatus | null; ledger?: Ledger | null; basePayments?: boolean }) {
  const { network, payTo, cities, mainnet, baseUrl, status, ledger, basePayments } = opts;
  const signalTokens = basePayments ? "USDC on Base, or USDC or USDT on Celo" : mainnet ? "USDC or USDT" : "USDC";
  const tokens = mainnet ? "USDC or USDT" : "USDC";
  // Paid HTTP routes (briefing, market brief, signals) take Base USDC first when enabled.
  const paidTokens = basePayments ? "USDC on Base, or USDC or USDT on Celo" : tokens;
  const base = esc(baseUrl.replace(/\/$/, ""));
  const proofRows = mainnet
    ? PROOF.map(
        (p) =>
          `<tr><td>${esc(p.label)}</td><td>${esc(p.detail)}</td><td><a href="${CELOSCAN}/tx/${p.tx}" rel="noopener">${p.tx.slice(0, 10)}...${p.tx.slice(-6)}</a></td></tr>`,
      ).join("")
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>x402 Weather Agent on Celo</title>
<meta name="description" content="An agent that buys data and sells weather briefings per request over x402 on Celo, paying from an Altana smart wallet.">
<style>
${PAGE_CSS}</style>
</head>
<body>
<main>
<h1>x402 Weather Agent</h1>
<p>An autonomous agent on Celo that pays for its own data and sells a finished weather briefing, one request at a time, over x402. It spends from an Altana smart wallet under a session key with a daily cap, a contract allowlist and an expiry set by its owner.</p>
<div class="badges">
<span class="badge"><b>Live</b> on ${basePayments ? "Base mainnet, Celo mainnet" : mainnet ? "Celo mainnet" : "Celo Sepolia"}</span>
<span class="badge">x402 v2, exact scheme</span>
<span class="badge">$0.01 per briefing in ${paidTokens}</span>
${mainnet ? '<span class="badge">ERC-8004 agent #10170</span>' : ""}
<span class="badge">Altana session key</span>
</div>
<div class="cta">
<a class="btn primary" href="/sample">Free sample briefing</a>
<a class="btn" href="https://youtu.be/CAu6qM8U3js" rel="noopener">Watch the demo</a>
<a class="btn" href="https://github.com/pedieth/x402-weather-agent" rel="noopener">Source code</a>
<a class="btn" href="https://github.com/pedieth/x402-weather-agent/blob/main/docs/DESIGN.md" rel="noopener">Design notes</a>
<a class="btn" href="/minipay">Pay from MiniPay</a>
<a class="btn" href="/terms">Terms and support</a>
</div>

<h2>How it works</h2>
<div class="grid">
<div class="card"><div class="step">1. BUY</div><h3>Pays for its inputs</h3><p>When it needs data, the agent answers an x402 402 challenge and signs the payment with its session key. Spend caps are enforced onchain, not by trust.</p></div>
<div class="card"><div class="step">2. SELL</div><h3>Charges for its output</h3><p>Any agent can call <code>/briefing</code>, receive a 402 with the price, pay in ${paidTokens}, and get the briefing. ${basePayments ? "The Coinbase CDP facilitator verifies and settles Base payments, the Celo facilitator Celo payments." : "The Celo facilitator verifies and settles."}</p></div>
<div class="card"><div class="step">3. IDENTITY</div><h3>Discoverable and accountable</h3><p>Registered on ERC-8004 so other agents can find and rate it. Direct transactions carry an ERC-8021 attribution tag.</p></div>
</div>

${statusSection(status, mainnet)}

${ledgerSection(ledger, mainnet)}

<h2>Who it is for</h2>
<p>Built for a real daily job: a trader who needs a fast, consistent temperature briefing for the cities used by Polymarket weather markets, plus Paris, Tokyo, Dubai and Istanbul. Today's high and low, tomorrow's range and the chance of rain, in one paid call. Once a day the agent also runs that job for its own user: it pays a third-party x402 seller for fresh Celo chain data from its own wallet, then builds all sixteen briefings.</p>

<h2>Endpoints</h2>
<table>
<tr><th>Route</th><th>Payment</th><th>Returns</th></tr>
<tr><td><code>GET /</code></td><td>free</td><td>This page in a browser, service info as JSON for agents</td></tr>
<tr><td><code>GET /health</code></td><td>free</td><td>Liveness probe</td></tr>
<tr><td><code>GET /status</code></td><td>free</td><td>Wallet balances, identity and reputation, session limits and the last daily job, read from Celo</td></tr>
<tr><td><code>GET /ledger</code></td><td>free</td><td>x402 and MiniPay sales and purchases with totals, read from Celo</td></tr>
<tr><td><code>GET /sample</code></td><td>free</td><td>Sample London briefing, same shape as the paid briefing</td></tr>
<tr><td><code>GET /.well-known/x402</code></td><td>free</td><td>x402 discovery manifest with payment requirements</td></tr>
<tr><td><code>GET /.well-known/agent-card.json</code></td><td>free</td><td>A2A-style agent card</td></tr>
<tr><td><code>GET /llms.txt</code></td><td>free</td><td>Agent-readable service summary</td></tr>
<tr><td><code>GET /openapi.json</code></td><td>free</td><td>OpenAPI schema</td></tr>
<tr><td><code>POST /mcp</code></td><td>free</td><td>MCP JSON-RPC endpoint with free tools (list-cities, sample-briefing, payment-info)</td></tr>
<tr><td><code>GET /minipay</code></td><td>$0.01 transfer</td><td>Mini App page for the MiniPay wallet: pays with a plain USDT or USDC transfer, then <code>POST /minipay/briefing</code> checks it onchain and returns the briefing</td></tr>
<tr><td><code>GET /terms</code></td><td>free</td><td>Terms of service, support and refunds</td></tr>
<tr><td><code>GET /briefing?city=NYC</code></td><td>x402, $0.01 ${paidTokens}</td><td>JSON briefing for one city</td></tr>
<tr><td><code>GET /market-brief?city=NYC</code></td><td>x402, $0.03 ${paidTokens}</td><td>Polymarket temperature brief for the station the market settles on</td></tr>
<tr><td><code>GET /signal/weather-markets</code></td><td>x402, $0.05 ${signalTokens}</td><td>Weather Agent vs Market: the agent's probability, the market's implied probability and the edge for every active Polymarket temperature market</td></tr>
<tr><td><code>GET /signal/&lt;market-slug&gt;</code></td><td>x402, $0.02 ${signalTokens}</td><td>The same for one market, e.g. <code>/signal/highest-temperature-in-nyc-on-december-14-2026</code></td></tr>
<tr><td><a href="/scoreboard"><code>GET /scoreboard</code></a></td><td>free</td><td>Agent vs market at snapshot time, Brier scores, running totals and yesterday's result</td></tr>
</table>
<p style="margin-top:12px"><strong>Weather Agent vs Market</strong> signals and the <a href="/scoreboard">scoreboard</a> are an experiment. Not financial advice. Not affiliated with Polymarket.</p>
<p style="margin-top:12px">Cities: ${cities.map((c) => `<code>${esc(c)}</code>`).join(", ")}. Network <code>${esc(network)}</code>. Payments go to <span class="mono">${esc(payTo)}</span>.</p>

<h2>Try it</h2>
<pre># see the price an agent is quoted (HTTP 402 with a PAYMENT-REQUIRED header)
curl -si "${base}/briefing?city=NYC" | grep -i payment-required

# free sample briefing
curl -s ${base}/sample

# service info as JSON
curl -s ${base}/</pre>
<p>From Claude Desktop or any MCP client: <code>src/mcp.ts</code> adds a free <code>list_cities</code> tool and a paid <code>get_weather_briefing</code> tool that pays from your own wallet. <a href="https://github.com/pedieth/x402-weather-agent#use-it-from-an-mcp-client" rel="noopener">Setup</a>.</p>
<p>Shape of a paid response (illustrative values). London and Toronto come from MET Norway in Celsius, with <code>precipMmToday</code> and <code>precipMmTomorrow</code> in place of the chance of rain and an <code>attribution</code> field.</p>
<pre>{
  "city": "NYC", "unit": "F",
  "currentTemp": 41.2, "todayMax": 47.8, "todayMin": 36.1,
  "tomorrowMax": 50.3, "tomorrowMin": 38.4,
  "precipChanceToday": 10, "precipChanceTomorrow": 35,
  "source": "US National Weather Service"
}</pre>

${
  mainnet
    ? `<h2>Onchain proof</h2>
<table>
<tr><th>What</th><th>Detail</th><th>Transaction</th></tr>
${proofRows}
</table>
<p style="margin-top:12px">Agent wallet: <a class="mono" href="${CELOSCAN}/address/${esc(payTo)}" rel="noopener">${esc(payTo)}</a></p>`
    : ""
}

<footer>
<p>Weather data: US National Weather Service (public domain) for US cities. Data from MET Norway, licensed under <a href="https://api.met.no/doc/License" rel="noopener">CC BY 4.0</a>, for London and Toronto and as a fallback for US cities.</p>
<p>Weather Agent vs Market signals and scoreboard use the same MET Norway and NWS sources, plus Polymarket market prices. Not financial advice. Not affiliated with Polymarket.</p>
<p>Built by <a href="https://github.com/pedieth" rel="noopener">pedi</a> for Celo Agents Open for Business, Altana Smart Agentic Wallets track. MIT licensed. <a href="/terms">Terms and support</a>.</p>
</footer>
</main>
</body>
</html>`;
}
