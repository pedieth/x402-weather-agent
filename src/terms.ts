// Terms of service and support page served at GET /terms (free).
// Keep the wording in sync with docs/TERMS.md.
import { PAGE_CSS } from "./landing.js";
import { THEME_HEAD_SCRIPT, THEME_TOGGLE } from "./theme.js";
import { CITIES } from "./briefing.js";

// Cities served from MET Norway (the Celsius ones), named from the city list so
// the licence notice cannot fall behind when cities are added.
const MET_CITIES = Object.keys(CITIES).filter((c) => CITIES[c].unit === "C");
const metCityList = MET_CITIES.length > 1 ? `${MET_CITIES.slice(0, -1).join(", ")} and ${MET_CITIES[MET_CITIES.length - 1]}` : MET_CITIES.join("");

const REPO = "https://github.com/pedieth/x402-weather-agent";
export const TERMS_UPDATED = "2026-12-13";

export function termsHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Terms and support - x402 Weather Agent</title>
<meta name="description" content="Terms of service, support and refunds for the x402 Weather Agent on Celo.">
${THEME_HEAD_SCRIPT}
<style>
${PAGE_CSS}
ul{color:var(--muted);margin:0 0 12px;padding-left:22px}
li{margin:0 0 6px}
</style>
</head>
<body>
${THEME_TOGGLE}
<main>
<p><a href="/">x402 Weather Agent</a></p>
<h1>Terms of service and support</h1>
<p>Last updated ${TERMS_UPDATED}.</p>

<h2>Operator</h2>
<p>The x402 Weather Agent is operated by pedieth. Source code and documentation: <a href="${REPO}" rel="noopener">github.com/pedieth/x402-weather-agent</a>.</p>

<h2>Support</h2>
<p>Open an issue at <a href="${REPO}/issues" rel="noopener">github.com/pedieth/x402-weather-agent/issues</a>. This is the only support channel.</p>

<h2>What you get per call</h2>
<ul>
<li>One paid request to <code>GET /briefing?city=NAME</code> returns one JSON weather briefing for that city: current temperature, today's and tomorrow's high and low, and the chance of precipitation (US cities) or the forecast precipitation amount in mm (${metCityList}), with the data source and any required attribution.</li>
<li>The price is $0.01 in USDC or USDT on Celo mainnet, or in USDC on Base mainnet when the HTTP 402 response lists it, quoted in the HTTP 402 response before you pay.</li>
<li>Unknown cities are rejected with a free HTTP 400 before any payment is requested.</li>
<li>Forecasts may be served from a cache up to 10 minutes old.</li>
<li>One paid request to <code>GET /market-brief?city=NAME</code> (or the <code>get_market_brief</code> MCP tool) returns one JSON brief for that city's Polymarket "Highest temperature" market of the current local day: the settlement station, the highest temperature observed there so far today in routine METAR reports, the forecast high at the station, the day's temperature brackets with their current prices, and which bracket each high falls in. The price is $0.03 in USDC or USDT on Celo mainnet, or in USDC on Base mainnet when the HTTP 402 response lists it (the MCP tool settles on Celo). Cities without such a market are rejected with a free HTTP 400 before any payment is requested. Briefs may be served from a cache up to 2 minutes old. If one source is unavailable the brief is still delivered with that section empty and a warning; if both the market and the observations are unavailable the service answers HTTP 502 and does not settle the payment.</li>
<li>The paid MCP tools <code>get_weather_briefing</code> ($0.01) and <code>get_market_brief</code> ($0.03) on <code>POST /mcp</code> return the same data as the HTTP endpoints, are paid with the x402 MCP transport, and are settled only when the tool succeeds.</li>
</ul>

<h2>Market briefs are not financial advice</h2>
<p>Market briefs are informational only and are not financial, investment or betting advice. Observations are provisional and can be corrected by their source; prices change continuously and may be stale by the time you read them. A market resolves on its own rules and resolution source, which the brief links; where the brief and the market's resolution differ, the market's rules govern. The x402 Weather Agent is not affiliated with Polymarket. Market data is read from Polymarket's public gamma API and is subject to <a href="https://polymarket.com/tos" rel="noopener">Polymarket's terms of use</a>; in line with those terms, market briefs may not be bought or used by capital market clients or market data distributors as defined there, nor resold to them. You are responsible for whether prediction markets are lawful where you are.</p>

<h2>Payments</h2>
<p>Payments are made with the x402 protocol (or, from MiniPay, a plain transfer, see below) and settle onchain on Celo through the Celo x402 facilitator. There are no accounts, subscriptions or stored payment details. A settled payment is final.</p>

<h2>Failed calls and refunds</h2>
<p>A payment is settled only after the briefing is ready. If the weather data cannot be fetched, the service answers HTTP 502 and does not settle the payment. If you paid for a call that did not return a 2xx response, open a GitHub issue with the transaction hash. If the payment settled and no briefing was delivered, it will be refunded manually to the paying address.</p>
<p>MiniPay payments at /minipay are plain transfers checked onchain, not x402 settlements, so they cannot wait for the briefing. If you paid from MiniPay and did not get a briefing, first retry from the page with the same transaction within 30 minutes. If that does not work, open a GitHub issue with the transaction hash and it will be refunded manually to the paying address.</p>

<h2>Data sources and licences</h2>
<ul>
<li>US cities: US National Weather Service (api.weather.gov). Public domain.</li>
<li>${metCityList}, and a fallback for US cities: MET Norway Locationforecast 2.0 (api.met.no). Data from MET Norway, licensed under <a href="https://api.met.no/doc/License" rel="noopener">NLOD 2.0 and CC BY 4.0</a>.</li>
<li>Market briefs: observations from the NOAA Aviation Weather Center (aviationweather.gov), US government data in the public domain; market rules and prices from the Polymarket gamma API (see above); forecasts from the sources listed here.</li>
<li>Only weather sources whose terms allow commercial resale are used.</li>
</ul>

<h2>No warranty</h2>
<p>Forecasts are informational only. The service is provided as is, without any warranty of accuracy, completeness or availability. Do not use it for safety decisions; for weather warnings, follow your national weather service. The operator's liability for any call is limited to the amount paid for that call.</p>

<h2>Changes</h2>
<p>These terms may change. The current version is published at <code>/terms</code> and in <a href="${REPO}/blob/main/docs/TERMS.md" rel="noopener">docs/TERMS.md</a>.</p>
</main>
</body>
</html>`;
}
