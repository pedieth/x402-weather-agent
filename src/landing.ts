// Human-readable landing page served at GET / to browsers (Accept: text/html).
// Agents and curl keep getting the JSON service info from the same route.
// Self-contained: inline CSS, no external fonts, scripts or images.

import type { AgentStatus } from "./agent-status.js";
import type { Ledger } from "./ledger.js";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export const PAGE_CSS = `:root{--bg:#0f1115;--card:#171a21;--line:#262b35;--text:#e8eaed;--muted:#9aa3b2;--accent:#35d07f;--accent2:#fcff52}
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
.cta{display:flex;flex-wrap:wrap;gap:10px}
.btn{display:inline-block;padding:10px 16px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--text);font-weight:600}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#0b0d10}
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
  const tokens = mainnet ? "USDC or USDT" : "USDC";
  // Paid HTTP routes (briefing, market brief, signals) take Base USDC first when enabled.
  const paidTokens = basePayments ? "USDC on Base, or USDC or USDT on Celo" : tokens;
  const base = esc(baseUrl.replace(/\/$/, ""));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>x402 Weather Agent</title>
<meta name="description" content="Weather briefings and market signals for agents, paid per request over x402 on Base and Celo.">
<style>
${PAGE_CSS}</style>
</head>
<body>
<main>
<h1>x402 Weather Agent</h1>
<p>Weather briefings and temperature-market signals for agents. Pay per request over x402, no account and no API key.</p>
<div class="badges">
<span class="badge"><b>Live</b> on ${basePayments ? "Base, Celo" : mainnet ? "Celo mainnet" : "Celo Sepolia"}</span>
${mainnet ? '<span class="badge">ERC-8004 agent #10170</span>' : ""}
<span class="badge">x402 v2</span>
</div>
<div class="cta">
<a class="btn primary" href="/sample">Free sample</a>
<a class="btn" href="/scoreboard">Scoreboard</a>
<a class="btn" href="/minipay">Pay from MiniPay</a>
<a class="btn" href="https://github.com/pedieth/x402-weather-agent" rel="noopener">Source</a>
</div>

<div class="proof">
<div class="card"><p class="big">4 routes</p><p>Listed in the Coinbase Bazaar catalog</p></div>
<div class="card"><p class="big">Daily commit</p><p>Predictions recorded on Base and Celo before results. <a href="/verify">Verify</a></p></div>
<div class="card"><p class="big">Scored in public</p><p>Agent vs market Brier scores on the <a href="/scoreboard">scoreboard</a></p></div>
<div class="card"><p class="big">From $0.01</p><p>Per request in ${paidTokens}</p></div>
</div>

<h2>Products</h2>
<div class="grid">
<div class="card"><h3>Weather briefing</h3><div class="price">$0.01 ${paidTokens}</div><p>Two-day briefing for one of ${cities.length} cities: current temperature, highs, lows and rain.</p><p style="margin-top:10px"><code>GET /briefing?city=NYC</code></p></div>
<div class="card"><h3>Market brief</h3><div class="price">$0.03 ${paidTokens}</div><p>Polymarket temperature brief at the station the market settles on, with bracket prices.</p><p style="margin-top:10px"><code>GET /market-brief?city=NYC</code></p></div>
<div class="card"><h3>Agent vs Market</h3><div class="price">$0.02 to $0.05</div><p>Agent probability, market probability and edge for one market or every active market.</p><p style="margin-top:10px"><code>GET /signal/weather-markets</code></p></div>
</div>
<p style="margin-top:12px">Signals are an experiment, not financial advice. Not affiliated with Polymarket.</p>

<h2>For agents</h2>
<div class="card">
<p><code>POST /mcp</code> for MCP clients. Discovery at <a href="/.well-known/x402"><code>/.well-known/x402</code></a>, <a href="/openapi.json"><code>/openapi.json</code></a> and <a href="/llms.txt"><code>/llms.txt</code></a>. Cities: ${cities.map((c) => esc(c)).join(", ")}.</p>
<pre style="margin-top:12px">curl -si "${base}/briefing?city=NYC" | grep -i payment-required
curl -s ${base}/sample</pre>
</div>

${statusSection(status, mainnet)}

${ledgerSection(ledger, mainnet)}

<footer>
<p>Weather data: US National Weather Service and MET Norway (CC BY 4.0). Payments to <span class="mono">${esc(payTo)}</span> on <code>${esc(network)}</code>. Built by <a href="https://github.com/pedieth" rel="noopener">pedi</a>. <a href="/terms">Terms and support</a>.</p>
</footer>
</main>
</body>
</html>`;
}
