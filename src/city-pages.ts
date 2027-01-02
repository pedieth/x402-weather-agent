// Server-rendered, indexable city pages for search engines and people:
//   /cities          every city with a Polymarket highest-temperature market
//   /city/<slug>     today's market for one city: status, observed max so
//                    far, settlement station and source, links
//   /sitemap.xml     the pages above plus the main HTML pages
//   /robots.txt      crawl allowed, sitemap linked
// Built only from the existing settlement readers (src/settlement.ts), which
// cache upstream reads. Self-contained HTML, no scripts besides the theme,
// every value escaped. Canonical and OpenGraph URLs use the canonical origin.
import { PAGE_CSS } from "./landing.js";
import { THEME_HEAD_SCRIPT, THEME_TOGGLE } from "./theme.js";
import { SETTLEMENT_STATIONS } from "./stations.js";
import type { SettlementReport, CityListing } from "./settlement.js";
import type { NewMarketsResult } from "./new-markets.js";

export const CITY_PAGE_CACHE_MS = 3 * 60_000;
export const CITY_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
export const CITY_DISCLAIMER = "Experimental. Not financial advice. Not affiliated with Polymarket. Observations are provisional; each market resolves on its own rules and resolution source.";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const xmlEsc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

// Polymarket event slug -> city slug ("highest-temperature-in-nyc-on-december-14-2026" -> "nyc").
export function citySlugFromMarketId(marketId: string): string | null {
  const m = /^highest-temperature-in-(.+)-on-[a-z]+-\d{1,2}-\d{4}$/.exec(String(marketId ?? ""));
  return m ? m[1] : null;
}

// The Polymarket event URL for a city slug and a YYYY-MM-DD date.
export function polymarketEventUrl(slug: string, date: string): string {
  const [y, mo, d] = date.split("-").map(Number);
  return `https://polymarket.com/event/highest-temperature-in-${slug}-on-${MONTHS[mo - 1]}-${d}-${y}`;
}

// City slugs known without any upstream call (fallback for the sitemap).
export const STATIC_CITY_SLUGS: readonly string[] = [...new Set(Object.values(SETTLEMENT_STATIONS).map((s) => s.polymarketSlug))].sort();

export interface CityPageLinks {
  origin: string; // canonical origin, no trailing slash
  telegram?: { channel: string; link: string | null };
}

export const mcpSnippet = (origin: string) => `{
  "mcpServers": {
    "x402-weather": { "url": "${origin}/mcp?ref=citypage" }
  }
}`;

function head(o: { title: string; description: string; canonical: string; origin: string; noindex?: boolean; jsonLd?: unknown; extraHead?: string }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(o.title)}</title>
<meta name="description" content="${esc(o.description)}">
<link rel="canonical" href="${esc(o.canonical)}">
${o.noindex ? '<meta name="robots" content="noindex">\n' : ""}<meta property="og:type" content="website">
<meta property="og:site_name" content="x402 Weather Agent">
<meta property="og:title" content="${esc(o.title)}">
<meta property="og:description" content="${esc(o.description)}">
<meta property="og:url" content="${esc(o.canonical)}">
<meta property="og:image" content="${esc(o.origin)}/logo.png">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(o.title)}">
<meta name="twitter:description" content="${esc(o.description)}">
<link rel="icon" href="/favicon.ico">
${o.extraHead ?? ""}${o.jsonLd ? `<script type="application/ld+json">${JSON.stringify(o.jsonLd).replace(/</g, "\\u003c")}</script>\n` : ""}${THEME_HEAD_SCRIPT}
<style>${PAGE_CSS}.warn{border:1px solid var(--warn-line);background:var(--warn-bg);color:var(--warn-text);border-radius:10px;padding:12px 14px;font-size:14px;margin:0 0 18px}.big{font-size:26px;font-weight:700;color:var(--text);margin:4px 0}.dead{color:var(--muted);text-decoration:line-through}.tag{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:1px 8px;font-size:12px;margin-left:6px}.cities{columns:3 200px;padding-left:18px}.cities li{margin:0 0 6px}nav a{margin-right:14px}</style>
</head>
<body>
${THEME_TOGGLE}
<main>`;
}

const PHASE: Record<SettlementReport["phase"], string> = { not_started: "Not started (local day ahead)", in_progress: "In progress", day_over: "Local day over, awaiting resolution" };
const fmt = (x: number | null | undefined, unit = "") => (typeof x === "number" && Number.isFinite(x) ? `${x}${unit}` : "n/a");
const pct = (p: number | null | undefined) => (typeof p === "number" && Number.isFinite(p) ? `${Math.round(p * 100)}%` : "n/a");
const linkOrText = (s: string | null | undefined) => (!s ? "n/a" : /^https?:\/\//.test(s) ? `<a href="${esc(s)}" rel="noopener nofollow">${esc(s)}</a>` : esc(s));

function footer(links: CityPageLinks, generatedAt: string) {
  return `<footer>
<p>${esc(CITY_DISCLAIMER)}</p>
<p>Data: Polymarket gamma API (markets, rules, prices), aviationweather.gov METAR (public domain), Iowa Environmental Mesonet (fallback), Hong Kong Observatory open data. Page built ${esc(generatedAt.slice(0, 16).replace("T", " "))} UTC and cached for a few minutes. Open source: <a href="https://github.com/pedieth/x402-weather-agent" rel="noopener">GitHub</a>.</p>
</footer>
</main>
</body>
</html>`;
}

function nav(links: CityPageLinks) {
  return `<nav><a href="/">x402 Weather Agent</a><a href="/cities">All cities</a><a href="/markets/new">New markets</a><a href="/app">Mini App</a><a href="/scoreboard">Scoreboard</a></nav>`;
}

function installSection(links: CityPageLinks, city: string) {
  return `<h2>Use it from an AI agent (MCP)</h2>
<p>Add the MCP server to Claude Desktop, Cursor or any MCP client. Settlement status, alerts, history and weather are free; <code>get_market_brief</code> and <code>get_weather_briefing</code> are free via MCP up to a daily limit per client. Ask for example: "What is the observed high so far for the ${esc(city)} temperature market?"</p>
<pre>${esc(mcpSnippet(links.origin))}</pre>
<p>Plain HTTP, free: <a href="/settlement?city=${encodeURIComponent(city)}"><code>/settlement?city=${esc(city)}</code></a> (JSON). Paid x402 routes stay available at <code>/market-brief</code> and <code>/briefing</code>.</p>`;
}

function appLinks(links: CityPageLinks) {
  const tg = links.telegram;
  return `<a class="btn" href="/app">Open the Mini App</a>${tg?.link ? ` <a class="btn" href="${esc(tg.link)}" rel="noopener">Telegram alerts</a>` : ""}`;
}

// One city's page. `report` is today's market (station-local today) or null.
export function cityPageHtml(o: { slug: string; listing: CityListing | null; report: SettlementReport | null; links: CityPageLinks; generatedAt: string; unavailable?: boolean }): string {
  const { slug, listing, report: r, links } = o;
  const city = r?.city ?? listing?.city ?? slug;
  const canonical = `${links.origin}/city/${slug}`;
  const unit = r?.settlement.unit ?? listing?.unit ?? "C";
  const station = r?.settlement.station?.id ?? listing?.station ?? null;
  const obs = r?.observed ?? null;
  const title = `${city} highest temperature today: Polymarket market status and observed max`;
  const description = r
    ? `Today's Polymarket "Highest temperature in ${city}" market (${r.date}): observed max so far ${obs ? `${obs.maxMarketValue}°${unit}` : "not reported yet"} at ${station ?? "the settlement station"}, ${r.deadBrackets.length} bracket${r.deadBrackets.length === 1 ? "" : "s"} ruled out, ${r.localDay.hoursLeft.toFixed(1)} h left. Settlement station, source and rules. Free, experimental, not financial advice.`
    : `Polymarket "Highest temperature in ${city}" market: settlement station ${station ?? "n/a"}, unit °${unit}, open dates and today's observed max once the local day starts. Free, experimental, not financial advice.`;
  const jsonLd = { "@context": "https://schema.org", "@type": "WebPage", name: title, description, url: canonical, isPartOf: { "@type": "WebSite", name: "x402 Weather Agent", url: links.origin } };

  let body: string;
  if (r) {
    const brackets = r.brackets
      .map((b) => `<tr><td class="${b.status === "dead" ? "dead" : ""}">${esc(b.label)}${b.status === "contains_observed_max" ? '<span class="tag">holds max so far</span>' : ""}${r.favourite?.label === b.label ? '<span class="tag">favourite</span>' : ""}</td><td>${b.yesPrice === null ? "n/a" : esc(b.yesPrice.toFixed(3))}</td><td>${pct(b.impliedProbability)}</td><td>${b.status === "dead" ? "ruled out" : b.status === "contains_observed_max" ? "alive (holds max)" : "alive"}</td></tr>`)
      .join("");
    const risks = r.risks.length ? `<ul>${r.risks.map((k) => `<li>${esc(k.note)}</li>`).join("")}</ul>` : "<p>No settlement risks flagged right now.</p>";
    body = `<p>Market date <b>${esc(r.date)}</b> (station local time, ${esc(r.localDay.timezone)}). Status: <b>${esc(PHASE[r.phase])}</b>, ${esc(r.localDay.hoursLeft.toFixed(1))} hours left in the local day.</p>
<div class="grid">
<div class="card"><h3>Observed max so far</h3><p class="big">${obs ? `${esc(obs.maxMarketValue)}°${esc(unit)}` : "n/a"}</p><p>${obs ? `${esc(obs.maxCelsius)} °C at ${esc(obs.maxAtLocal.replace("T", " "))} local, ${esc(obs.reportsCounted)} reports counted. Last report ${esc(obs.lastObservationAgeMinutes)} min ago (${esc(obs.latestCelsius)} °C).` : "No qualifying observation yet for this local day."}</p></div>
<div class="card"><h3>Bracket holding the max</h3><p class="big">${esc(r.observedBracket ?? "n/a")}</p><p>The final high can only be this bracket or a higher one.</p></div>
<div class="card"><h3>Market favourite</h3><p class="big">${esc(r.favourite?.label ?? "n/a")}</p><p>${r.favourite ? `YES price ${esc(r.favourite.yesPrice)}${r.favourite.isDead ? ", already ruled out by the observations" : ""}.` : "No prices right now."}</p></div>
</div>
<h2>Settlement</h2>
<table>
<tr><th>Station</th><td>${esc(station ?? "n/a")}${r.settlement.station?.name ? ` (${esc(r.settlement.station.name)})` : ""}</td></tr>
<tr><th>Settlement source</th><td>${esc(r.settlement.type.toUpperCase())}: ${linkOrText(r.settlement.resolutionSource)}</td></tr>
<tr><th>Unit and rounding</th><td>°${esc(unit)}. ${esc(r.settlement.rules.value)} ${esc(r.settlement.rules.rounding)}</td></tr>
<tr><th>Data freshness</th><td>${r.freshness.stale ? "Stale: the station has not reported recently." : "Fresh."} Observation source: ${esc(obs?.source ?? "n/a")}.</td></tr>
</table>
<h2>Brackets</h2>
${brackets ? `<table><tr><th>Bracket</th><th>YES price</th><th>Implied</th><th>Status</th></tr>${brackets}</table>` : "<p>No brackets readable right now.</p>"}
<h2>Settlement risks</h2>
${risks}
<p class="cta" style="margin-top:18px"><a class="btn primary" href="${esc(r.url)}" rel="noopener nofollow">Polymarket event</a> ${appLinks(links)}</p>`;
  } else {
    const dates = listing?.dates ?? [];
    body = `${o.unavailable ? `<p class="warn">Live market data is unavailable right now; showing what is known. Try again in a few minutes.</p>` : ""}<p>No market dated today in the station's local time${listing?.timezone ? ` (${esc(listing.timezone)})` : ""} right now.${dates.length ? " Open markets:" : ""}</p>
${dates.length ? `<ul>${dates.map((d) => `<li><a href="${esc(polymarketEventUrl(slug, d))}" rel="noopener nofollow">${esc(city)}, ${esc(d)}</a></li>`).join("")}</ul>` : ""}
<table>
<tr><th>Station</th><td>${esc(station ?? "n/a")}</td></tr>
<tr><th>Settlement source</th><td>${esc((listing?.type ?? "unknown").toUpperCase())}</td></tr>
<tr><th>Unit</th><td>°${esc(unit)}</td></tr>
</table>
<p class="cta" style="margin-top:18px">${appLinks(links)}</p>`;
  }

  return `${head({ title, description, canonical, origin: links.origin, jsonLd, noindex: !listing && !r })}
${nav(links)}
<h1>Highest temperature in ${esc(city)} today</h1>
<p class="warn"><strong>Not financial advice. Not affiliated with Polymarket.</strong> Experimental settlement checker: what the station has reported so far for today's market, and how the market settles.</p>
${body}
${installSection(links, city)}
${footer(links, o.generatedAt)}`;
}

export function cityNotFoundHtml(slug: string, links: CityPageLinks, generatedAt: string): string {
  return `${head({ title: "City not found | x402 Weather Agent", description: "No Polymarket highest-temperature market for this city right now.", canonical: `${links.origin}/cities`, origin: links.origin, noindex: true })}
${nav(links)}
<h1>No market for "${esc(slug)}"</h1>
<p>There is no active Polymarket highest-temperature market for this city right now. See <a href="/cities">all cities</a>.</p>
${footer(links, generatedAt)}`;
}

// The /cities index. `reports` are today's markets (may be empty).
export function citiesIndexHtml(o: { cities: { slug: string; city: string; station: string | null; unit: string }[]; reports: SettlementReport[]; links: CityPageLinks; generatedAt: string; unavailable?: boolean }): string {
  const { links } = o;
  const bySlug = new Map<string, SettlementReport>();
  for (const r of o.reports) {
    const s = citySlugFromMarketId(r.marketId);
    if (s) bySlug.set(s, r);
  }
  const rows = o.cities
    .map((c) => {
      const r = bySlug.get(c.slug);
      const max = r?.observed ? `${r.observed.maxMarketValue}°${r.settlement.unit}` : "n/a";
      return `<tr><td><a href="/city/${esc(c.slug)}">${esc(c.city)}</a></td><td>${esc(c.station ?? "n/a")}</td><td>${esc(max)}</td><td>${esc(r?.favourite?.label ?? "n/a")}</td><td>${r ? esc(r.localDay.hoursLeft.toFixed(1)) : "n/a"}</td></tr>`;
    })
    .join("");
  const title = `Polymarket highest-temperature markets today: ${o.cities.length} cities | x402 Weather Agent`;
  const description = `Every city with a Polymarket "Highest temperature" market: settlement station, observed max so far today, market favourite and hours left. Free, experimental, not financial advice.`;
  return `${head({ title, description, canonical: `${links.origin}/cities`, origin: links.origin, jsonLd: { "@context": "https://schema.org", "@type": "CollectionPage", name: title, description, url: `${links.origin}/cities` } })}
${nav(links)}
<h1>Highest-temperature markets today</h1>
<p class="warn"><strong>Not financial advice. Not affiliated with Polymarket.</strong> Experimental settlement checker for the daily Polymarket "Highest temperature in &lt;city&gt;" markets.</p>
${o.unavailable ? `<p class="warn">Live market data is unavailable right now; the list may be incomplete. Try again in a few minutes.</p>` : ""}
<p>${o.cities.length} cities. Each page shows today's market status, the observed max so far at the settlement station, the station and settlement source, and links to the Polymarket event and the Mini App. See also <a href="/markets/new">new markets opened this week</a>.</p>
${rows ? `<table><tr><th>City</th><th>Station</th><th>Observed max today</th><th>Favourite</th><th>Hours left</th></tr>${rows}</table>` : "<p>No cities right now.</p>"}
${installSection(links, "London")}
${footer(links, o.generatedAt)}`;
}

export function sitemapXml(origin: string, slugs: readonly string[], lastmod: string): string {
  const day = lastmod.slice(0, 10);
  const url = (path: string, freq: string, prio: string) => `  <url><loc>${xmlEsc(origin + path)}</loc><lastmod>${day}</lastmod><changefreq>${freq}</changefreq><priority>${prio}</priority></url>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[url("/", "daily", "1.0"), url("/cities", "hourly", "0.9"), url("/markets/new", "hourly", "0.8"), ...slugs.map((s) => url(`/city/${s}`, "hourly", "0.8")), url("/scoreboard", "daily", "0.6"), url("/app", "daily", "0.5"), url("/terms", "monthly", "0.2")].join("\n")}
</urlset>
`;
}

export function robotsTxt(origin: string): string {
  return `User-agent: *
Allow: /

Sitemap: ${origin}/sitemap.xml
`;
}

// ------------------------------------------------------------ /markets/new

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const prettyDate = (d: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  return m ? `${MON[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : d;
};
const utcStamp = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
};

export function newMarketsHtml(o: { data: NewMarketsResult; links: CityPageLinks }): string {
  const { data, links } = o;
  const canonical = `${links.origin}/markets/new`;
  const title = `New Polymarket weather markets this week: highest-temperature markets | x402 Weather Agent`;
  const description = `Polymarket "Highest temperature in <city>" markets opened in the last ${data.windowDays} days, newest first, with the city, the market date and links. Free, experimental, not financial advice.`;
  const rows = data.markets
    .map((m) => `<tr><td>${m.cityPage ? `<a href="${esc(m.cityPage)}">${esc(m.city)}</a>` : esc(m.city)}</td><td>${esc(prettyDate(m.date))}</td><td>${esc(m.station ?? "n/a")}</td><td>${esc(utcStamp(m.openedAt))}</td><td><a href="${esc(m.url)}" rel="noopener nofollow">Polymarket</a></td></tr>`)
    .join("");
  const extraHead = `<link rel="alternate" type="application/rss+xml" title="New Polymarket weather markets" href="${esc(links.origin)}/markets/new.rss">\n<link rel="alternate" type="application/json" title="New Polymarket weather markets (JSON)" href="${esc(links.origin)}/markets/new.json">\n`;
  return `${head({ title, description, canonical, origin: links.origin, extraHead, jsonLd: { "@context": "https://schema.org", "@type": "CollectionPage", name: title, description, url: canonical } })}
${nav(links)}
<h1>New weather markets</h1>
<p class="warn"><strong>Not financial advice. Not affiliated with Polymarket.</strong> Experimental: Polymarket "Highest temperature in &lt;city&gt;" markets opened in the last ${esc(data.windowDays)} days, newest first.</p>
${data.unavailable ? `<p class="warn">Live market data is unavailable right now; the list may be empty. Try again in a few minutes.</p>` : ""}
<p>${esc(data.count)} market${data.count === 1 ? "" : "s"} opened since ${esc(utcStamp(data.since))}. Each city links to its page with the settlement station, the observed max so far and today's market status. Follow new markets with the <a href="/markets/new.rss">RSS feed</a> or the <a href="/markets/new.json">JSON feed</a>.</p>
${rows ? `<table><tr><th>City</th><th>Market date</th><th>Station</th><th>Opened</th><th>Market</th></tr>${rows}</table>` : "<p>No new markets in this window right now.</p>"}
<h2>Use it from an agent (MCP)</h2>
<p>The free MCP tool <code>get_new_markets</code> returns the same list (optional <code>days</code> from 1 to 14 and <code>city</code>).</p>
<pre>${esc(mcpSnippet(links.origin))}</pre>
<p class="cta" style="margin-top:18px">${appLinks(links)} <a class="btn" href="/cities">All cities</a></p>
${footer(links, data.generatedAt)}`;
}

const rfc822 = (iso: string) => new Date(iso).toUTCString();

export function newMarketsRss(o: { data: NewMarketsResult; links: CityPageLinks }): string {
  const { data, links } = o;
  const items = data.markets
    .map((m) => {
      const link = m.cityPage ? `${links.origin}${m.cityPage}` : m.url;
      const desc = `New Polymarket market: highest temperature in ${m.city} on ${prettyDate(m.date)}. Settlement station ${m.station ?? "n/a"}, unit °${m.unit}, ${m.brackets} brackets. Polymarket: ${m.url}. ${NEW_DISCLAIMER_SHORT}`;
      return `    <item>
      <title>${xmlEsc(`Highest temperature in ${m.city} on ${prettyDate(m.date)}`)}</title>
      <link>${xmlEsc(link)}</link>
      <guid isPermaLink="false">${xmlEsc(m.marketId)}</guid>
      <pubDate>${xmlEsc(rfc822(m.openedAt))}</pubDate>
      <category>${xmlEsc(m.city)}</category>
      <description>${xmlEsc(desc)}</description>
    </item>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>New Polymarket weather markets | x402 Weather Agent</title>
    <link>${xmlEsc(links.origin)}/markets/new</link>
    <atom:link href="${xmlEsc(links.origin)}/markets/new.rss" rel="self" type="application/rss+xml"/>
    <description>${xmlEsc(`Polymarket "Highest temperature in <city>" markets opened in the last ${data.windowDays} days, newest first. ${NEW_DISCLAIMER_SHORT}`)}</description>
    <language>en</language>
    <lastBuildDate>${xmlEsc(rfc822(data.generatedAt))}</lastBuildDate>
    <ttl>15</ttl>
${items}
  </channel>
</rss>
`;
}

const NEW_DISCLAIMER_SHORT = "Experimental. Not financial advice. Not affiliated with Polymarket.";

// /ledger for browsers (v1.4.1). JSON stays the default answer; this page is
// served only when the request asks for text/html. Both networks always get a
// section: live, a last good copy with an "as of <time> UTC" note, or
// "unavailable" when nothing could be read yet.
export function ledgerPageHtml(o: { ledger: import("./ledger.js").Ledger; links: CityPageLinks; generatedAt: string }): string {
  const { ledger: l, links } = o;
  const canonical = `${links.origin}/ledger`;
  const title = "Ledger: x402 sales and purchases on Celo and Base | x402 Weather Agent";
  const description = "Every x402 payment in and out of the agent wallet on Celo and Base, read from the chain, with totals per network.";
  const explorer = (net: string, tx: string) => (net === "base" ? `https://basescan.org/tx/${tx}` : `https://celoscan.io/tx/${tx}`);
  const section = (net: "celo" | "base", name: string) => {
    const row = l.byNetwork?.[net];
    const entries = l.entries.filter((e) => (e.network ?? "celo") === net);
    const status = !row || row.available === false
      ? `<p class="warn">${esc(row?.note ?? `${name} could not be read right now.`)}</p>`
      : row.stale
        ? `<p class="warn">${esc(row.note ?? (row.asOf ? `${name} as of ${utcStamp(row.asOf)} (live source unavailable)` : `${name} data may be out of date.`))}</p>`
        : `<p>Live${row.source ? `: ${esc(row.source)}` : ""}.</p>`;
    const totals = row ? `<p>Earned <b>$${esc(row.earned)}</b> from ${esc(row.sales)} sale${row.sales === 1 ? "" : "s"}, spent <b>$${esc(row.spent)}</b> on ${esc(row.purchases)} purchase${row.purchases === 1 ? "" : "s"}, net <b>$${esc(row.net)}</b>.</p>` : "";
    const rows = entries
      .map((e) => `<tr><td>${esc(utcStamp(e.at))}</td><td>${esc(e.kind)}</td><td>$${esc(e.amount)} ${esc(e.token)}</td><td>${esc(e.label ?? e.counterparty)}</td><td title="${esc(e.classReason ?? "")}">${esc(e.class ?? "")}${e.class === "independent" && e.fundingChecked === false ? " (funding not checked)" : ""}</td><td><a href="${esc(explorer(net, e.tx))}" rel="noopener nofollow">tx</a></td></tr>`)
      .join("");
    const d = l.demand?.byNetwork?.[net];
    const demand = d ? `<p>Who paid: <b>${esc(d.independent)} independent</b> sale${d.independent === 1 ? "" : "s"} from ${esc(d.independentPayers)} payer${d.independentPayers === 1 ? "" : "s"} (${esc(d.independentFundingChecked)} with a complete funding check), ${esc(d.agentFunded)} agent-funded, ${esc(d.selfTest)} self-test, ${esc(d.ownScheduledJob)} own scheduled job.</p>` : "";
    return `<section id="${net}"><h2>${name}</h2>${status}${totals}${demand}${rows ? `<table><tr><th>Time (UTC)</th><th>Kind</th><th>Amount</th><th>Counterparty</th><th>Who paid</th><th>Tx</th></tr>${rows}</table>` : "<p>No entries among the 20 most recent.</p>"}</section>`;
  };
  return `${head({ title, description, canonical, origin: links.origin })}
${nav(links)}
<h1>Ledger</h1>
<p>x402 settlements in and out of the agent wallet <code>${esc(l.wallet)}</code>, read from the chain. Totals: ${esc(l.totals.sales)} sales ($${esc(l.totals.earned)}), ${esc(l.totals.purchases)} purchases ($${esc(l.totals.spent)}), net $${esc(l.totals.net)}. JSON: <a href="/ledger?format=json">/ledger?format=json</a>.</p>
${l.staleNote ? `<p class="warn">${esc(l.staleNote)}</p>` : ""}
${l.demand ? `<p><b>Independent demand: ${esc(l.demand.independent.sales)} sale${l.demand.independent.sales === 1 ? "" : "s"} ($${esc(l.demand.independent.earned)}) from ${esc(l.demand.independent.payers)} payer${l.demand.independent.payers === 1 ? "" : "s"}</b>, not funded by the agent or its owner in the ${esc(l.demand.windowDays)} days before paying (${esc(l.demand.independent.fundingChecked)} with a complete funding check). The rest: ${esc(l.demand.counts.ownScheduledJob)} own scheduled purchases, ${esc(l.demand.counts.selfTest)} self-tests, ${esc(l.demand.counts.agentFunded)} agent-funded. ${esc(l.demand.note)}</p>` : ""}
${section("celo", "Celo")}
${section("base", "Base")}
${footer(links, o.generatedAt)}`;
}
