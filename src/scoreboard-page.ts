// Public /scoreboard page: Weather Agent vs Market. Self-contained HTML, no
// scripts, every value escaped.
import { PAGE_CSS } from "./landing.js";
import { THEME_HEAD_SCRIPT, THEME_TOGGLE } from "./theme.js";
import type { Scoreboard, ScoreboardRead } from "./scoreboard.js";
import { yesterdayResult } from "./scoreboard.js";
import { SIGNAL_DISCLAIMER } from "./signal.js";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const pct = (p: number | null | undefined) => (typeof p === "number" && Number.isFinite(p) ? `${(p * 100).toFixed(1)}%` : "n/a");
const num = (x: number | null | undefined, dp = 3) => (typeof x === "number" && Number.isFinite(x) ? x.toFixed(dp) : "n/a");
const DATA_URL = "https://github.com/pedieth/x402-weather-agent/tree/scoreboard-data/scoreboard";

function excludedNote(xs: NonNullable<Scoreboard["excluded"]>): string {
  const missing = xs.filter((x) => x.reason === "winner_not_in_snapshot").length;
  const parts = [missing ? `${missing} whose snapshot did not list the winning bracket` : "", xs.length - missing ? `${xs.length - missing} void` : ""].filter(Boolean);
  return parts.join(", ") + "; listed under excluded in the JSON";
}

export function scoreboardHtml(read: ScoreboardRead, now: number, prices: { all: string; one: string }): string {
  const sb = read.scoreboard;
  const t = sb.totals;
  const y = yesterdayResult(sb, now);
  const leader =
    t.markets === 0 || t.agentBrier === null || t.marketBrier === null
      ? "No resolved markets yet."
      : t.agentBrier < t.marketBrier
        ? "The agent leads (lower Brier is better)."
        : t.agentBrier > t.marketBrier
          ? "The market leads (lower Brier is better)."
          : "Level.";
  const dayRows = sb.days
    .slice(0, 30)
    .map((d) => `<tr><td>${esc(d.date)}</td><td>${d.markets}</td><td>${num(d.agentBrier)}</td><td>${num(d.marketBrier)}</td><td>${d.agentWins} / ${d.marketWins}</td></tr>`)
    .join("");
  const marketRow = (r: (typeof sb.resolved)[number]) =>
    `<tr><td>${esc(r.date)}</td><td><a href="https://polymarket.com/event/${esc(r.marketId)}" rel="noopener">${esc(r.city)}</a></td><td>${esc(r.winner)}</td><td>${pct(r.agentProbability)}</td><td>${pct(r.marketProbability)}</td><td>${num(r.agentBrier)}</td><td>${num(r.marketBrier)}</td><td>${esc(r.better)}</td><td>${esc(r.model ?? "unknown")}</td><td>${esc(r.takenAt.slice(0, 16).replace("T", " "))} UTC</td></tr>`;
  const recent = sb.resolved.slice(0, 60).map(marketRow).join("");
  const yRows = y.markets.map(marketRow).join("");
  const head = `<tr><th>Date</th><th>Market</th><th>Result</th><th>Agent p(result)</th><th>Market p(result)</th><th>Agent Brier</th><th>Market Brier</th><th>Better</th><th>Model</th><th>Snapshot</th></tr>`;
  const snaps = sb.snapshots
    .slice(0, 14)
    .map((s) => `<tr><td>${esc(s.day)}</td><td>${esc(s.takenAt.slice(0, 19).replace("T", " "))} UTC</td><td>${s.markets}</td><td class="mono">${esc(s.predictionsHash.slice(0, 23))}…</td><td><a href="${DATA_URL}/${esc(s.file.replace(/^snapshots\//, "snapshots/"))}" rel="noopener">file</a>${s.celoscan ? ` · <a href="${esc(s.celoscan)}" rel="noopener">on-chain commit</a>` : ""}</td></tr>`)
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Weather Agent vs Market: scoreboard</title>
<meta name="description" content="The x402 Weather Agent's probabilities for Polymarket temperature markets against the market's, scored with the Brier score. Not financial advice. Not affiliated with Polymarket.">
${THEME_HEAD_SCRIPT}
<style>${PAGE_CSS}.warn{border:1px solid var(--warn-line);background:var(--warn-bg);color:var(--warn-text);border-radius:10px;padding:12px 14px;font-size:14px;margin:0 0 18px}</style>
</head>
<body>
${THEME_TOGGLE}
<main>
<p><a href="/">← x402 Weather Agent</a></p>
<h1>Weather Agent vs Market</h1>
<p class="warn"><strong>Not financial advice. Not affiliated with Polymarket.</strong> An experiment that scores the agent's weather model against market prices. Nothing here is a recommendation to trade.</p>
<p>Every day the agent records its probability for each outcome of the open Polymarket "Highest temperature in &lt;city&gt;" markets, next to the market's probability at the same moment. Once Polymarket resolves a market, both are scored with the Brier score (0 is perfect, 2 is worst; lower is better).</p>
${read.note ? `<p class="warn">${esc(read.note)}</p>` : ""}

<div class="grid">
<div class="card"><h3>Resolved markets</h3><p><b style="font-size:24px;color:var(--text)">${t.markets}</b></p></div>
<div class="card"><h3>Agent mean Brier</h3><p><b style="font-size:24px;color:var(--text)">${num(t.agentBrier)}</b></p></div>
<div class="card"><h3>Market mean Brier</h3><p><b style="font-size:24px;color:var(--text)">${num(t.marketBrier)}</b></p></div>
<div class="card"><h3>Head to head</h3><p>Agent better on ${t.agentWins}, market on ${t.marketWins}, ties ${t.ties}. Favourite won: agent ${t.agentFavoriteHits}, market ${t.marketFavoriteHits}.</p></div>
</div>
<p style="margin-top:12px">${esc(leader)} Markets awaiting resolution: ${sb.pending.length}.${sb.excluded?.length ? ` Resolved but not scored: ${sb.excluded.length} (${esc(excludedNote(sb.excluded))}).` : ""}</p>

<h2>Yesterday's result (${esc(y.date)})</h2>
${
  y.day
    ? `<p>${y.day.markets} market${y.day.markets === 1 ? "" : "s"}: agent mean Brier <b>${num(y.day.agentBrier)}</b>, market <b>${num(y.day.marketBrier)}</b>. Agent better on ${y.day.agentWins}, market on ${y.day.marketWins}.</p><table>${head}${yRows}</table>`
    : `<p>${esc(y.note ?? "No results.")}</p>`
}

<h2>Running totals by day</h2>
${dayRows ? `<table><tr><th>Market date</th><th>Markets</th><th>Agent Brier</th><th>Market Brier</th><th>Agent / market better</th></tr>${dayRows}</table>` : "<p>No resolved days yet.</p>"}

<h2>Recent resolved markets</h2>
${recent ? `<table>${head}${recent}</table>` : "<p>No resolved markets yet.</p>"}

<h2>Snapshots</h2>
<p>One snapshot a day, taken from 12:00 UTC, of the markets whose local day has not ended yet (dated up to the next UTC day). Each snapshot is timestamped with server time (UTC, the clock of the scheduled job that takes it) and committed to the public <a href="${DATA_URL}" rel="noopener">scoreboard-data branch</a>; its sha256 over the canonical predictions lets anyone check the file was not edited later.</p>
${snaps ? `<table><tr><th>Day</th><th>Taken at</th><th>Markets</th><th>Predictions hash</th><th></th></tr>${snaps}</table>` : "<p>No snapshots yet.</p>"}

<h2>Live agent vs market probabilities</h2>
<p>The same model, live, for every active market: <code>GET /signal/weather-markets</code> (x402, ${esc(prices.all)}) or one market by its Polymarket slug: <code>GET /signal/highest-temperature-in-nyc-on-&lt;month&gt;-&lt;day&gt;-&lt;year&gt;</code> (x402, ${esc(prices.one)}). Each outcome has the agent's probability, the market's implied probability and the difference between them. JSON of this page: <code>/scoreboard</code> with <code>Accept: application/json</code>; yesterday only: <code>/scoreboard/yesterday</code>.</p>
<p>Model live now: ${esc(sb.model)} (experimental). Each resolved row above is labelled with the model that made its snapshot, which can be an earlier one. ${esc(sb.scoring)}</p>
${
  (sb.byModel ?? []).length
    ? `<table><tr><th>Model that made the snapshot</th><th>Markets</th><th>Agent Brier</th><th>Market Brier</th><th>Agent / market better</th></tr>${(sb.byModel ?? []).map((m) => `<tr><td>${esc(m.model)}${m.calibrated === false ? " (snapshot ran without its calibration file)" : ""}${m.model === sb.model && m.calibrated !== false ? " (live now)" : ""}</td><td>${m.markets}</td><td>${num(m.agentBrier)}</td><td>${num(m.marketBrier)}</td><td>${m.agentWins} / ${m.marketWins}</td></tr>`).join("")}</table>${(sb.byModel ?? []).some((m) => m.model === sb.model) ? "" : `<p>${esc(sb.model)} has no resolved snapshot yet; its first rows appear after the next daily snapshot resolves.</p>`}`
    : ""
}

<footer>
<p>${esc(SIGNAL_DISCLAIMER)}</p>
<p>Forecasts: data from MET Norway, licensed under <a href="https://api.met.no/doc/License" rel="noopener">CC BY 4.0</a>, and the US National Weather Service (public domain) for US stations. Observations: aviationweather.gov METAR. Market data: Polymarket gamma API. Data read ${esc(read.fetchedAt.slice(0, 16).replace("T", " "))} UTC${read.stale ? " (stale copy)" : ""}.</p>
</footer>
</main>
</body>
</html>`;
}
