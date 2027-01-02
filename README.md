# x402 Weather Agent

[![ci](https://github.com/pedieth/x402-weather-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/pedieth/x402-weather-agent/actions/workflows/ci.yml) [![codeql](https://github.com/pedieth/x402-weather-agent/actions/workflows/codeql.yml/badge.svg)](https://github.com/pedieth/x402-weather-agent/actions/workflows/codeql.yml) [![live-smoke](https://github.com/pedieth/x402-weather-agent/actions/workflows/smoke.yml/badge.svg)](https://github.com/pedieth/x402-weather-agent/actions/workflows/smoke.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![Settlement-verified on PayAPI Market](https://payapi.market/badge/two-day-weather-forecast-for-any-city-worldwide-chosen-with.svg)](https://payapi.market/api/two-day-weather-forecast-for-any-city-worldwide-chosen-with) [![Checked by Settled](https://settled.tools/badge/seller/0x604052c4c5e1b179b24f470ac9ebdfcc2e8adc51.svg)](https://settled.tools/s/0x604052c4c5e1b179b24f470ac9ebdfcc2e8adc51) [![Listed on YourAITools](https://youraitools.co/badge/listed.svg)](https://youraitools.co/tool/x402-weather-agent) [![Sato Hub](https://img.shields.io/badge/Sato%20Hub-listed-6b46c1.svg)](https://satohub.ai/verify/x402-weather-agent)

<p align="center">
  <img src="assets/logo.png" alt="x402 Weather Agent" width="120">
</p>

[![live](https://img.shields.io/website?url=https%3A%2F%2Fx402-weather-agent.onrender.com%2Fhealth&label=live&up_message=up&down_message=down)](https://x402-weather-agent.onrender.com/health) [![paid sales](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fx402-weather-agent.onrender.com%2Fstats&query=%24.ledger.sales&label=paid%20x402%20sales&color=2775ca)](https://x402-weather-agent.onrender.com/ledger)

**An open-source AI agent that sells and buys data per request over [x402](https://x402.org), settled in USDC, with every payment on a public on-chain ledger.**

It sells weather briefings and Polymarket temperature-market data to other agents ($0.01 to $0.05 a call, no account, no API key), and pays a third-party x402 seller for its own data every day from a capped session wallet. Live on mainnet since November 2026.

| | |
|---|---|
| Live service | https://x402-weather-agent.onrender.com ([`/health`](https://x402-weather-agent.onrender.com/health)) |
| Public ledger (every sale and purchase, on-chain) | https://x402-weather-agent.onrender.com/ledger |
| Usage and sales counters | https://x402-weather-agent.onrender.com/stats |
| Demo video | https://youtu.be/f6z5Hmz5UhY |
| Payments | USDC on Base (first option), USDC or USDT on Celo; Arc USDC via Circle Facilitator Service, [settled on Arc testnet](docs/ARC.md#evidence-real-x402-payments-settled-on-arc-testnet) (mainnet off until a Circle API key) |
| Discovery | [`/.well-known/x402`](https://x402-weather-agent.onrender.com/.well-known/x402), [`/openapi.json`](https://x402-weather-agent.onrender.com/openapi.json), [`/llms.txt`](https://x402-weather-agent.onrender.com/llms.txt), [agent card](https://x402-weather-agent.onrender.com/.well-known/agent-card.json), MCP `POST /mcp`, ERC-8004 agent 10170 |

### Prices (per request, x402 `exact`)

| Route | What you get | Price |
|---|---|---|
| `GET /briefing?city=London` | two-day forecast for any city | $0.01 |
| `GET /market-brief?city=NYC` | Polymarket temperature market at its settlement station | $0.03 |
| `GET /signal/weather-markets` | agent vs market probabilities, all active markets | $0.05 |
| `GET /signal/<marketId>` | the same for one market | $0.02 |

Free (no wallet): `/sample`, `/weather?city=`, `/settlement/today`, `/settlement/alerts`, `/settlement/history`, `/markets/new`, `/scoreboard`, and the MCP tools up to 50 calls a day ([docs/FREE-ROUTES.md](docs/FREE-ROUTES.md)).

### Try it: see the 402

```bash
curl -s "https://x402-weather-agent.onrender.com/briefing?city=London" | jq '.accepts[] | {network, asset, amount, payTo}'
```

```json
{ "network": "eip155:8453",  "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "amount": "10000", "payTo": "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51" }
{ "network": "eip155:42220", "asset": "0xcebA9300f2b948710d2653dD7B07f33A8B32118C", "amount": "10000", "payTo": "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51" }
{ "network": "eip155:42220", "asset": "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e", "amount": "10000", "payTo": "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51" }
```

HTTP status is `402 Payment Required`; the same requirements are in the `PAYMENT-REQUIRED` header (base64 JSON, x402 v2). `amount` is in USDC base units (10000 = $0.01).

### Pay for it (x402 client, TypeScript)

Uses the official x402 SDK ([x402-foundation/x402](https://github.com/x402-foundation/x402), Apache-2.0). The buyer signs an EIP-3009 `transferWithAuthorization` off-chain; the facilitator settles it and the data comes back in the same request. The buyer pays no gas.

```ts
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const buyer = privateKeyToAccount(process.env.BUYER_PRIVATE_KEY as `0x${string}`); // holds USDC on Base
const client = new x402Client((_v, accepts) => accepts.find((a) => a.network === "eip155:8453") ?? accepts[0]);
client.register("eip155:*", new ExactEvmScheme(buyer));
const pay = wrapFetchWithPayment(fetch, client);

const res = await pay("https://x402-weather-agent.onrender.com/briefing?city=London");
console.log(await res.json()); // the briefing; the settlement tx is in the PAYMENT-RESPONSE header
```

No code: pay from any browser wallet at [`/buy`](https://x402-weather-agent.onrender.com/buy), or from MiniPay at [`/minipay`](https://x402-weather-agent.onrender.com/minipay). Example settlements: [sale on Base](https://basescan.org/tx/0xd5fafe8ba82680c0c3c3a106de2b6a1242299c5bc193e451cb3c8f386ba72fc7), [the agent's own daily purchase on Base](https://basescan.org/tx/0x56893a8bec9824419b2525d6fa025117b419e320a857f013e63868284a8a15ff).

### Roadmap

| Milestone | Scope | Status |
|---|---|---|
| M1: Settle on Arc | Arc USDC as a payment option on every paid route via Circle Facilitator Service; ledger and smoke test cover Arc; scoreboard commit on Arc | Code, tests and docs done; first x402 payments settled on Arc testnet by Circle ([tx](https://explorer.testnet.arc.io/tx/0xab67ca0d504a249a5a9620edb69d19b3b81a92191af7488716dd8afded987798), [docs/ARC.md](docs/ARC.md)); mainnet off until a Circle API key |
| M2: Open seller kit + Circle Wallets | MIT npm package: 402 challenge, verify, settle-only-on-success, ledger, discovery files; Circle developer-controlled wallets with spend caps | Planned |
| M3: Real usage | 1,000 paid USDC calls in one month from 20+ paying wallets, measured on the public ledger; 3 external projects on the kit | Planned |

### Reliability

The service runs on a free Render instance kept awake by an in-process self-ping (`src/keep-warm.ts`) plus a GitHub Actions ping, so requests do not hit a cold start. `/ledger` is refreshed in the background every 5 minutes from public RPCs, and falls back to its last good copy (marked `stale` with `asOf`) if a node is down. CI runs the full offline test suite, `npm audit`, CodeQL and gitleaks on every push, and a daily live smoke test checks the hosted service.

### License and contact

MIT ([LICENSE](LICENSE)). Built by Pedi ([GitHub @pedieth](https://github.com/pedieth), X/Telegram @Pedi_eth, pedi.eth.dao@gmail.com). Not financial advice; not affiliated with Polymarket, Circle or Coinbase.

## What's inside

**Free, no wallet needed** ([docs](docs/FREE-ROUTES.md)):
- **Settlement Checker** - for every Polymarket "Highest temperature" market (about 50 cities, discovered live): the station and rules it settles on, the observed max so far in the station's local day, brackets already ruled out, hours left, the favourite, data freshness and settlement risks. `GET /settlement/today`, `GET /settlement?city=London`, MCP `get_settlement_status`. Checked against 96 of 96 resolved METAR markets.
- **Any-city weather** - two-day forecast for any city name or lat/lon worldwide. `GET /weather?city=Lagos`, MCP `get_weather`.
- **Settlement alerts** - what changed since a time you give: brackets newly ruled out, a max 0.1 °C from a rounding boundary, stale or missing reports, the last hour of the local day. `GET /settlement/alerts?since=2026-12-19T09:00:00Z`, MCP `get_settlement_alerts`. Stateless.
- **Settlement archive** - every resolved market, recorded once a day: Polymarket's winning bracket and the station max for that local day, and whether they agree. `GET /settlement/history?city=NYC`, MCP `get_settlement_history`.
- **Free via MCP** - `get_weather_briefing` and `get_market_brief` answer free over the hosted MCP endpoint, up to 50 calls a day per client (no wallet); after that they ask for an x402 payment. The paid HTTP x402 routes are unchanged. See [Paid MCP tools](#paid-mcp-tools-on-the-hosted-endpoint).
- **New weather markets** - Polymarket highest-temperature markets opened in the last 7 days, newest first, with links to each city page and the Polymarket event. `GET /markets/new`, feeds `GET /markets/new.rss` (RSS 2.0) and `GET /markets/new.json`, MCP `get_new_markets` (free).
- **City pages** - one indexable page per city with a Polymarket highest-temperature market: today's market status, observed max so far, settlement station and source, links to the Polymarket event, the Mini App and the MCP install snippet. `GET /cities`, `GET /city/london`, `GET /sitemap.xml`.
- **Usage stats** - request counts per free route and MCP tool, 429s, distinct clients per day (no IPs stored). `GET /stats`.

**Paid over x402** (USDC on Base first, or USDC or USDT on Celo): weather briefings for any city ($0.01), market briefs ($0.03) and agent vs market probabilities ($0.05 / $0.02). The agent's probabilities are experimental; a public [scoreboard](#weather-agent-vs-market) compares them with the market. Not financial advice.

Earlier demo (Celo, Nov 2026): https://youtu.be/CAu6qM8U3js

## What it does

I built it to get a daily weather briefing for Polymarket weather markets. The agent does that job end to end and pays its own way:

1. **Buys** forecast data per request over x402, from its own Altana smart wallet - under a session key with a spend cap, a contract allowlist, and an expiry granted by its owner. No keys, no subscriptions.
2. **Sells** the finished briefing per request over x402 ($0.01 USDC or USDT), with a free London sample at `/sample` so buyers can see the shape first, a Polymarket market brief ($0.03) for the station each daily temperature market settles on (see [Polymarket market brief](#polymarket-market-brief)), and Weather Agent vs Market probability signals ($0.05 all markets, $0.02 one) scored in public on a free [scoreboard](#weather-agent-vs-market). Not financial advice; not affiliated with Polymarket. Both are also paid MCP tools on `POST /mcp`.
3. **Registers** itself on ERC-8004 so other agents can discover and rate it, and publishes discovery files (x402 manifest, agent card, `llms.txt`, OpenAPI) plus a free MCP endpoint.
4. **Works every day on its own**: once a day the hosted service pays a third-party x402 seller $0.01 USDT for fresh Celo chain data (and, with a Base buyer key set, the same $0.01 purchase on Base in USDC: one purchase on each network per UTC day) and builds its user's sixteen-city briefing. It checks each chain first so it never pays twice in a day on the same network, checks what the seller delivered, and the session cap bounds it regardless. A failed run retries after 30 minutes, so a refill fixes the same day. The job runs inside the web process, so `.github/workflows/wake.yml` wakes the free Render instance at 06:05, 06:40 and 07:15 UTC to cover the first run and its retries. When the session key has expired (or is within 10 minutes of it) the job is skipped, not retried, and `/status` says so until the owner renews the grant.
5. **Tags** its direct transactions with an ERC-8021 attribution suffix ([tagged tx](https://celoscan.io/tx/0x67cc686eed922428e382e1dcd32a7ef76374f0db062670765b1a0ef9ea59f1a4)). Relay transactions and x402 settlements cannot carry the tag yet; see [design notes](docs/DESIGN.md).

## Live on mainnet

- Agent wallet (Altana smart wallet): [`0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51`](https://celoscan.io/address/0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51)
- ERC-8004 agent ID: 10170 - [registration tx](https://celoscan.io/tx/0x8ea7d2dee86cecae4f861fb7c594e2e78f32e988dc1a04e63bc44573d4fd49d7)
- Session: granted to a saved session key, renewed to expire Sat 2027-03-13 08:15 UTC (unix 1804925716); spend caps $0.10/day USDC + $0.10/day USDT, 0.1 CELO/day gas.
- Attribution tag: `celo_94e8e232cbb1`
- Ledger: the landing page and [`/ledger`](https://x402-weather-agent.onrender.com/ledger) list every x402 and MiniPay payment in and out of the wallet, with totals. Each payment is classified as self-test, own scheduled job, agent-funded (payer funded by the agent or owner within 7 days) or independent, and independent sales are counted separately (also in `/status` and `/stats`); see [Who paid](#who-paid-ledger-honesty).
- Delivery checks: after each x402 purchase the agent checks what it got back before using it: the daily block number must be a valid JSON-RPC answer for a block that exists on Celo and is less than 3 hours old. The result shows on each purchase in `/ledger` (`delivery: ok`, `failed` with a reason, or `unchecked`) and as counts on `/status`. Results are kept in memory, so purchases from before a restart show as `unchecked`. There is no escrow or automatic refund; this only records whether the seller delivered.

### Verified on mainnet (both sides, Nov 28 2026)

- Buy: the agent paid $0.01 USDT to [buy](https://usebuy.ai) for Chainstack Celo RPC data via its session - [settlement tx](https://celoscan.io/tx/0xcbfc92f3b31a00fd4a280641402ccf48bcc15ebe963b3cf7cf101b2bd133918b) (block 83971791), real RPC result returned.
- Sell: the seller sold a real NYC briefing for $0.01 USDT - [settlement tx](https://celoscan.io/tx/0x9a62bc14293a10b8cd84cfd5623feca76534ebc073031f9f944b12223336aa51) (block 83972164). The buyer was the owner's own test wallet, funded by the agent 185 blocks earlier ([tx](https://celoscan.io/tx/0xc7367d6ab7ffd4e4e6e2594ab0383970a058dee53b06772625a53d4b2bbf584d)), so it proves the payment path, not demand; `/ledger` counts it as a self-test.

## Reusable kit: celo-x402-agent-kit

The generic parts of this agent are a separate MIT package in [`packages/celo-x402-agent-kit`](packages/celo-x402-agent-kit): capped session-key buyer wallet, `payX402` with refuse-before-signing and delivery checks, on-chain ledger reader, demand classifier, discovery files (ERC-8004 with `x402Support`, A2A card, x402 manifest, llms.txt, OpenAPI), paid MCP tools that answer `PaymentRequired`, the MiniPay plain-transfer fallback and optional Self Agent ID verification. [`examples/quote-agent.ts`](packages/celo-x402-agent-kit/examples/quote-agent.ts) sells one paid endpoint and buys one in under 80 lines, with no weather code. This app imports the kit through `src/kit.ts`. `npm run kit:test`, `npm run kit:build`.

## Who paid (ledger honesty)

Raw settlement counts overstate demand when the agent pays itself, when its own daily job is most of the traffic, or when a buyer was funded by the agent shortly before. `src/demand.ts` classifies every ledger entry with the kit's classifier:

- `self-test`: the payer is the agent, an owner address or a declared test wallet (or an agent purchase outside its daily job);
- `own-scheduled-job`: the agent's daily purchase from its data seller;
- `agent-funded`: the payer received stablecoins from the agent or owner addresses within `LEDGER_FUNDING_WINDOW_DAYS` (default 7) before paying;
- `independent`: everything else, with `fundingChecked` saying whether the funding data covered the whole window.

`/ledger` shows the class and reason per entry and `demand` totals; `/status` adds `demand`; `/stats` adds `independent`. Funding events up to the ledger seed are committed in `data/demand-seed.json` (read from the chain); newer Celo funding is recorded by the live scan. Only direct stablecoin transfers from the listed addresses are seen, so "independent" means "not funded by us", not proof of an unrelated customer. Configure `LEDGER_OWNER_ADDRESSES` and `LEDGER_SELF_TEST_ADDRESSES` for wallets you control. Grant mapping: [docs/GRANT-READINESS.md](docs/GRANT-READINESS.md).

## Self Agent ID (optional)

Calling agents can sign MCP requests with a [Self Agent ID](https://docs.self.xyz/docs/agent-id/overview) key (`x-self-agent-*` headers, e.g. `SelfAgent.fetch` from `@selfxyz/agent-sdk`). When the Self registry on Celo says the agent has a fresh human proof, `/mcp` gives it 10x the free quota (`SELF_VERIFIED_FREE_DAILY_LIMIT`, default 500 a day), counted per human rather than per IP, and a higher rate limit. Unsigned callers are served exactly as before and a failed signature is never blocked. `SELF_AGENT_VERIFY=off` turns it off; the SDK is an optional dependency. To register this agent itself, the owner runs `npm run self:register` (dry run: registry, commands and scan steps for Celo Sepolia and mainnet) and scans with the Self app; then `SELF_AGENT_ID` adds a Self Agent ID service to the ERC-8004 registration file.

## Polymarket market brief

`GET /market-brief?city=NYC` ($0.03 over x402, USDC on Base first, or USDC or USDT on Celo, scheme `exact`) is built for Polymarket's daily "Highest temperature in <city>" markets. Those markets do not settle on a city-centre forecast: each resolves on the routine METAR reports of one airport station, so the brief works from that station.

| City | Station | City | Station |
|---|---|---|---|
| NYC | KLGA (LaGuardia) | London | EGLC (London City) |
| Chicago | KORD (O'Hare) | Toronto | CYYZ (Pearson) |
| Miami | KMIA | Paris | LFPB (Le Bourget) |
| Houston | KHOU (Hobby) | Tokyo | RJTT (Haneda) |
| LA | KLAX | Istanbul | LTFM (Istanbul Airport) |
| SF | KSFO | Denver | KDEN |
| Seattle | KSEA | Atlanta | KATL |

The station is read from each day's market rules on the gamma API (the `ids=` of the resolution source, else the `(ICAO)` in the rules text). The table above is the fallback, checked against the 2026-12-13 markets and the aviationweather.gov station list (`src/stations.ts`). Boston and Dubai have no such market and get a free `400`.

What one brief returns:

- `observed`: the highest temperature reported so far today (station local day) in routine METAR reports from aviationweather.gov, read the way the market rules read it: the hourly `T` remark in tenths of a degree C, else the body temperature; `SPECI` reports ignored; converted to the market's unit and rounded with halves up (18.3 C = 64.94 F counts as 65 F).
- `forecast`: today's forecast high and low at the station (NWS for US stations, MET Norway elsewhere; same sources as `/briefing`). For MET Norway it covers the remaining hours of today.
- `market`: the day's event from the gamma API: brackets with the Yes price, best bid and ask, last trade and volume; brackets already below the observed high are marked `eliminated`; plus the event link and its resolution source.
- `observedBracket`, `forecastBracket`, `projectedBracket` (the larger of the observed and forecast highs), timestamps, `warnings` and a `disclaimer`.

Each upstream call times out after 8 seconds. One failed source leaves its section `null` with a warning; if both the market and the observations are unavailable the route answers `502` and the payment is not settled. Briefs are cached for 2 minutes per city and local date. Informational only, not financial advice; Polymarket data is subject to Polymarket's terms (see [`/terms`](docs/TERMS.md)).

What changed for `/briefing`: nothing. It still forecasts for the city points it always used (for example Central Park for NYC, Heathrow for London), so existing buyers get the same data. Forecasts meant for market use now come from `/market-brief`, which uses the settlement station's coordinates (KLGA for NYC, EGLC for London, and so on).

## Weather Agent vs Market

> **Not financial advice. Not affiliated with Polymarket.** An experiment that scores the agent's weather model against market prices. Nothing here is a recommendation to trade.

For every active Polymarket "Highest temperature in &lt;city&gt; on &lt;date&gt;" market (14 cities, each city's local today and the next two days) the agent computes its own probability for each outcome, next to the market's implied probability, and the difference between them (`model_minus_market`). This is not a trading signal: in a walk-forward backtest over 2026-12-01 to 2026-12-14 (193 resolved markets, 14 cities, 4 snapshot times, 772 cases) the model's Brier score was 0.5430 and the market's 0.4236. Lower is better, so the market scored better. A free public scoreboard measures, market by market, whether the agent or the market was closer.

| Route | Payment | Returns |
|---|---|---|
| `GET /signal/weather-markets` | x402, **$0.05** USDC on Base, or USDC or USDT on Celo | Every active market: per outcome `agentProbability`, `marketProbability`, `yesPrice`, `bestBid`/`bestAsk`, `model_minus_market` (`edge` kept one version, deprecated), `blendedProbability` (agent and market combined, see below); the forecast behind it; `largest_difference`; `model_track_record` with backtest Brier scores |
| `GET /signal/<event-slug>` | x402, **$0.02** USDC on Base, or USDC or USDT on Celo | One market, e.g. `/signal/highest-temperature-in-nyc-on-december-14-2026` |
| `GET /scoreboard` | free | Resolved markets with the agent's and the market's probability at snapshot time, Brier score for both, running totals, yesterday's result (HTML in a browser, JSON otherwise) |
| `GET /scoreboard/yesterday` | free | Yesterday's (UTC) resolved markets and scores, JSON |

Same payment flow as `/briefing` and `/market-brief` (x402 v2, scheme `exact`, bazaar metadata and builder code in the 402), and the same accepts order: Base USDC first and Celo USDC or USDT second, both paying the agent wallet. An id that is not an active market is a free `400` before any payment is asked; a market the engine cannot price right now answers `404`, and an upstream failure `502`; neither is settled.

### Probability engine (`src/signal.ts` and `src/model-v2.ts`, model `station-blend-gauss-v2`)

1. **Forecast high at the settlement station** (KLGA for NYC, EGLC for London, ...) from every source cleared for commercial resale: MET Norway Locationforecast "complete" (ECMWF-based, all 14 cities) and, for the 9 US stations, the US National Weather Service forecast (daytime-period high, plus the hourly forecast for the same-day model).
2. **Per-station calibration**: each source's high is corrected by the station's mean forecast-minus-observed error for that lead and dressed with the station's own error sigma, from `data/calibration.json`. Stations or leads with fewer than 20 days of history fall back to global defaults. NWS's official daytime high is used without the bias (it already runs warmer than the hourly model max the calibration measures). Regenerate with `npx tsx scripts/calibrate.ts [start] [end]`.
3. **Distribution**: an equal-weight mixture of normals, one per source. When the sources disagree the mixture widens on its own.
4. **Whole-degree reporting**: markets resolve on the station's high in whole degrees, so "62-63°F" is P(61.5 ≤ high < 63.5).
5. **Same day**: once routine METAR reports show a high for the local day (O, at the tenths of a degree the reports carry), the final high is max(O, R), where R is the highest temperature still to come: centred on each source's hourly forecast for the hours left in the local day, nudged by the latest report's gap to the forecast (the gap fades over about 4 hours), with a sigma that shrinks as the afternoon passes the usual peak (factor sqrt(hours until 17:00 local / 8), floored at 0.35). Outcomes below O get 0; the outcome holding O gets P(R below its top edge).
6. Probabilities are floored at 0.1% and renormalised. **Market probability** = YES prices normalised to sum 1 (removes the overround). **model_minus_market** = agent − market. **blendedProbability** = agent and market combined by a log-linear pool, p ∝ agent^(1−w) × market^w with w = 0.9 by default (`SIGNAL_BLEND_WEIGHT`, `SIGNAL_BLEND_KIND=linear` for (1−w) × agent + w × market); the report's `blend` object says how. Chosen on the scoreboard's own resolved markets (`scripts/backtest-live.ts`): Brier falls steadily as w goes to 1 (73 markets: agent 0.7307, w=0.9 0.4693, market alone 0.4629), so the market alone scored best and the blend mostly follows it. `agentProbability` is unchanged.

**Calibration data** (offline only, `scripts/`, never under `src/`): observed highs from the IEM ASOS/METAR archive, historical forecasts from Open-Meteo's previous-runs archive (ECMWF IFS 0.25 standing in for MET Norway, NCEP NBM for NWS, since neither keeps an archive of its point forecasts). Open-Meteo's free API is non-commercial; it is used only to compute these few error statistics offline, and the live signal calls no Open-Meteo endpoint. Snapshots now also store each source's raw high (`forecastSources`), so the calibration can be refit on the live inputs once a few weeks accumulate.

**Backtest**: `npx tsx scripts/backtest.ts [--history START END]` replays the scoreboard snapshots with v1 and v2 (inputs reconstructed from archived model runs and METARs, since snapshots before v2 do not store them) and, with `--history`, scores both models on out-of-sample days with synthetic ladders. Results are in the pull request that introduced v2; the sample is small and the model is experimental.

Why not Open-Meteo's ensembles: its free API is non-commercial, this signal is sold, and `test/data-sources.test.ts` bans it. An ensemble source with commercial terms (a paid Open-Meteo plan, or NOAA GEFS / ECMWF open data decoded from GRIB) is the natural next upgrade.

Prior art reviewed on GitHub before writing it (approach only, no code copied):
- [amirmohamadazimi/Poly-Weather-Bot](https://github.com/amirmohamadazimi/Poly-Weather-Bot) (MIT): whole-degree bucket edges, spread from model disagreement, data branch updated by GitHub Actions for state, Brier/log-loss scoring against the market, and its finding that the market price is often the better forecast.
- [MihirM9/polymarket-weather-bot](https://github.com/MihirM9/polymarket-weather-bot) and [emunozd/bochorno-bot](https://github.com/emunozd/bochorno-bot): Gaussian-CDF bucket probabilities around blended NWS / NWP point forecasts.
- [suislanchez/polymarket-kalshi-weather-bot](https://github.com/suislanchez/polymarket-kalshi-weather-bot) (no licence) and testedmedia/polymarket-weather-command-center (Apache-2.0; repository no longer on GitHub as of 2026-12-28): ensemble member counting and per-city model skill; not used, since their ensemble source is non-commercial.
- Scoring follows the standard multi-category Brier score as in [nci/scores](https://github.com/nci/scores) and [frazane/scoringrules](https://github.com/frazane/scoringrules) (both Apache-2.0); it is ten lines, so no dependency was added.

The calibration comes from a short window of history and proxy forecasts. The scoreboard measures the result; it is an experiment, not a claim of beating the market.

### Scoreboard and storage

`.github/workflows/scoreboard.yml` runs `src/scoreboard-job.ts` at 00:07, 06:07, 12:07, 13:37 and 18:07 UTC (and on a merge that changes the engine):

- **Snapshot**, once per UTC day from 12:00 UTC: every market whose local day has not ended yet, dated up to the next UTC day, not already in an earlier snapshot, with a complete market price. Each market is snapshotted once, before it resolves. **Timestamp: server time** (`takenAt`, the runner's UTC clock), plus a sha256 of the canonical predictions so anyone can check a file was not edited later (git history shows when it was committed).
- **Resolution**: a market counts once Polymarket's gamma API shows it closed with one outcome at YES = 1.
- **Score**: multi-category Brier (sum over outcomes of (p − o)², 0 perfect, 2 worst) for the agent and the market at the same snapshot moment; totals, per-day means, head-to-head and favourite hit counts.

- **On-chain commit** (gated by `COMMIT_ONCHAIN=true`, default off): after the day's snapshot is written, the hosted service hashes the exact snapshot file (RFC 8785 JSON Canonicalization Scheme, keccak256 of the canonical bytes, so non-JS verifiers with an RFC 8785 implementation match byte for byte) and commits the hash to the [`PredictionCommit`](contracts/PredictionCommit.sol) contract on Celo (`0x1c00d303207a0385013aa75c556e7ecd2bc016fc`) from the agent wallet under its session key, before the markets resolve. The contract allows one commit per sender per day and the first hash wins, so a snapshot cannot be edited after the fact. `/scoreboard` shows each day's commit with a Celoscan link, and `GET /verify?day=YYYY-MM-DD` recomputes the hash from the stored snapshot and compares it with the chain. Idempotent (the chain is checked before sending, and the on-chain hash is re-read after sending) and failure-safe (low gas or RPC errors are logged and retried with exponential backoff, never blocking the service; commits more than 2 hours after the snapshot, or after any market closes, are refused). The relay fee is paid in native CELO so it does not eat the USDC/USDT daily limits. The session key needs a call permission for the contract, which is included only behind the flag (`src/agent-session.ts`, `src/grant-session.ts`) so the live grant is unchanged while the flag is off; enabling means re-granting with `COMMIT_ONCHAIN=true npx tsx src/grant-session.ts`, updating `AGENT_SESSION_EXPIRY` on Render, then setting `COMMIT_ONCHAIN=true` there and redeploying.

### Base payments and commit for signals (live since 2026-12-14)

- **Base commit** (gated by `COMMIT_ONCHAIN_BASE=true`, default off): the same daily snapshot hash is also committed to the same `PredictionCommit` contract on Base mainnet, Base first in `GET /verify?day=YYYY-MM-DD` (`chains: [base, celo]`, each with hash, tx, explorer link and match; the original top-level Celo fields are unchanged; `verified` is true when any configured chain holds the recomputed hash, with `matchedChains`, `missingChains` and `mismatchedChains`). The tx lookup measures each chain's block time (Base runs about 0.2 s blocks) and searches only from 10 minutes before the snapshot's `takenAt` to 2 h 10 min after it, the only time a commit can land. `GET /status` adds `commits`: the commit job's latest result per chain (status, day, a URL-free error), null when the job is off. Same rules as Celo: no commits more than 2 hours after the snapshot or after any market closes, relay result must be CONFIRMED, the on-chain hash is re-read and compared, failures back off and never block the other chain or the service. Log searches start at the deploy block, never block 0. The job stays off until `COMMIT_BASE_CONTRACT`, `COMMIT_BASE_DEPLOY_BLOCK` and `COMMIT_BASE_SENDER` are pinned in config after deployment. Deploy with `npx tsx src/deploy-base-commit.ts` (dry run by default; `--send` deploys from the owner EOA because the agent smart wallet has no code or ETH on Base yet, the contract is permissionless and commits come from the dedicated Base signer). Enabling means: deploy, verify source on Basescan, pin address and block, dedicated low-balance Base commit signer is pinned as `BASE_COMMIT_SENDER` 0xfb51d3b6A81da65244761650a7caA2792844D1bb (the Altana relay does not serve Base mainnet, checked 2026-12-14, so the session key cannot execute there; never put the owner key on Render), fund that signer with 0.0005 ETH on Base (covers 30 days of commits with a wide buffer at current gas), set only its key as `COMMIT_BASE_SIGNER_PRIVATE_KEY` on Render, then set the flag. The Altana session grant is unchanged. Celo payments, the Celo commit and the ERC-8004 identity are unchanged.

Storage is the public [`scoreboard-data`](https://github.com/pedieth/x402-weather-agent/tree/scoreboard-data/scoreboard) branch: the workflow commits with its own `GITHUB_TOKEN` (no repository secret, no Render env var, `main` never written). The web service reads `scoreboard/scoreboard.json` from raw.githubusercontent.com, cached 5 minutes, serving the last good copy if a read fails. Render's free instance has no durable disk, so nothing is kept there.

## Paid MCP tools on the hosted endpoint

`POST /mcp` (Streamable HTTP, the URL listed in the MCP Registry) keeps its free tools (`list_cities`, `sample_briefing`, `payment_info`; the original names `list-cities`, `sample-briefing`, `payment-info` are still listed and answer the same) and adds two tools paid with the [x402 MCP transport](https://www.npmjs.com/package/@x402/mcp):

- `get_weather_briefing` - $0.01, the same briefing as `GET /briefing`.
- `get_market_brief` - $0.03, the same brief as `GET /market-brief`.

**Free via MCP:** a call without a payment is answered free while the caller has free calls left: 50 a day per client address (UTC day), shared by both tools. The result is the same JSON plus a `freeTier` object (`dailyLimit`, `remainingToday`, `resetsAt`, note). A failed free call is not counted. `MCP_FREE_DAILY_LIMIT` sets the limit (`0` turns the free tier off). Client addresses are kept only as salted hashes, in memory, for the day. The HTTP x402 routes `/briefing` and `/market-brief` are unchanged.

After the free calls (or with the free tier off), a call without payment returns a tool error whose `structuredContent` is the x402 `PaymentRequired` (USDC or USDT on Celo, scheme `exact`). An x402 MCP client signs and retries with the payment in `params._meta["x402/payment"]`; the server verifies it with the facilitator, runs the tool and settles only if the tool succeeded, returning the receipt in `_meta["x402/payment-response"]`. Unknown cities are refused before any payment is requested.

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { x402MCPClient } from "@x402/mcp";
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";

const mcp = new Client({ name: "my-agent", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL("https://x402-weather-agent.onrender.com/mcp")));
const payments = new x402Client().register("eip155:42220", new ExactEvmScheme(account));
const paid = new x402MCPClient(mcp, payments, { autoPayment: true, onPaymentRequested: async () => true });
const result = await paid.callTool("get_market_brief", { city: "NYC" });
```

## Connect the hosted MCP server

The hosted endpoint needs no install, no key and no wallet for its free tools: `https://x402-weather-agent.onrender.com/mcp` (Streamable HTTP). The free Render instance can take up to a minute to wake on the first call.

One click: [Add to Cursor](https://cursor.com/install-mcp?name=x402-weather&config=eyJ1cmwiOiJodHRwczovL3g0MDItd2VhdGhlci1hZ2VudC5vbnJlbmRlci5jb20vbWNwP3JlZj1jdXJzb3IifQ%3D%3D) · [Add to VS Code](https://insiders.vscode.dev/redirect/mcp/install?name=x402-weather&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A//x402-weather-agent.onrender.com/mcp%3Fref%3Dvscode%22%7D) · [MCP server card](https://x402-weather-agent.onrender.com/.well-known/mcp/server-card.json)

Claude Code:

```bash
claude mcp add --transport http x402-weather https://x402-weather-agent.onrender.com/mcp?ref=readme
```

Cursor (`.cursor/mcp.json`), Windsurf and other clients that take a URL:

```json
{
  "mcpServers": {
    "x402-weather": { "url": "https://x402-weather-agent.onrender.com/mcp?ref=readme" }
  }
}
```

VS Code (`.vscode/mcp.json`):

```json
{
  "servers": {
    "x402-weather": { "type": "http", "url": "https://x402-weather-agent.onrender.com/mcp?ref=readme" }
  }
}
```

Claude Desktop (and any client that only runs local commands), through `mcp-remote`:

```json
{
  "mcpServers": {
    "x402-weather": { "command": "npx", "args": ["-y", "mcp-remote", "https://x402-weather-agent.onrender.com/mcp?ref=readme"] }
  }
}
```

`get_weather_briefing` and `get_market_brief` are free via MCP up to 50 calls a day per client; beyond that they need an x402 MCP client; see [Paid MCP tools](#paid-mcp-tools-on-the-hosted-endpoint).

### Directory links and attribution

Each MCP directory gets its own tagged link, so `GET /stats/sources` can show what each listing actually sends: MCP handshakes and tool calls by tag, landing visits by tag, the User-Agent family and MCP client name on each handshake, and the Referer site mapped to a directory. No IPs, full User-Agents or Referer URLs are kept ([src/attribution.ts](src/attribution.ts)).

| Directory | MCP URL | Web link |
|---|---|---|
| Glama | `https://x402-weather-agent.onrender.com/mcp?ref=glama` | `https://x402-weather-agent.onrender.com/?ref=glama` |
| The MCP Index | `.../mcp?ref=mcpindex` | `/?ref=mcpindex` |
| Open 402 | `.../mcp?ref=open402` | `/?ref=open402` |
| MCP.Directory | `.../mcp?ref=mcpdirectory` | `/?ref=mcpdirectory` |
| Smithery | `.../mcp?ref=smithery` | `/?ref=smithery` |
| mcp.so | `.../mcp?ref=mcpso` | `/?ref=mcpso` |
| mcpservers.org | `.../mcp?ref=mcpservers` | `/?ref=mcpservers` |
| PulseMCP | `.../mcp?ref=pulsemcp` | `/?ref=pulsemcp` |
| awesome-mcp-servers | `.../mcp?ref=awesome` | `/?ref=awesome` |
| x402scan | `.../mcp?ref=x402scan` | `/?ref=x402scan` |
| PayAPI Market | `.../mcp?ref=payapi` | `/?ref=payapi` |

The MCP Registry entry keeps the plain `/mcp` URL (directories that import it count as `direct`). Any other tag counts as `_other`.

Ownership proofs (public tokens, committed as defaults; env vars override): `/.well-known/glama.json` and `/mcp/.well-known/glama.json` serve the Glama connector claim (`GLAMA_CLAIM_TOKEN`), `/.well-known/agent-tools-verify.txt` serves the Agent Tools host token (`AGENT_TOOLS_VERIFY`), and the MCP resource `agent-tools://ownership` (`resources/list`, `resources/read`) returns `{"agentToolsVerify":"<token>"}` for the Agent Tools service URL claim (`AGENT_TOOLS_MCP_VERIFY`). The repository's [`glama.json`](glama.json) names the GitHub maintainer, and the [`Dockerfile`](Dockerfile) runs the stdio server below for directories that build from source.

## Use it from an MCP client

`src/mcp.ts` is a small MCP server (stdio) for Claude Desktop, Cursor or any MCP client. It has two tools:

- `list_cities` - free: cities, price, network and pay-to address.
- `get_weather_briefing` - buys one briefing for $0.01 over x402 from the live service and returns it with the settlement tx. It pays from your own wallet (`BUYER_PRIVATE_KEY`, holding USDC or USDT on Celo), picks the token the wallet can cover, and refuses any price above `MAX_PAYMENT_USD` (default 0.01). The key only signs the payment locally. After paying, the tool checks the briefing (expected fields, the city asked for, generated in the last 3 hours) and returns the result as `delivery`; a failed check is returned as a tool error with the payment details, so the model does not rely on it.

```bash
git clone https://github.com/pedieth/x402-weather-agent && cd x402-weather-agent && npm install
```

Claude Desktop (`claude_desktop_config.json`), with the path to your clone:

```json
{
  "mcpServers": {
    "x402-weather": {
      "command": "/path/to/x402-weather-agent/node_modules/.bin/tsx",
      "args": ["/path/to/x402-weather-agent/src/mcp.ts"],
      "env": { "BUYER_PRIVATE_KEY": "0x..." }
    }
  }
}
```

Use a separate wallet with a small balance for this. Without `BUYER_PRIVATE_KEY` the server still starts and `list_cities` works. `WEATHER_AGENT_URL` points it at another deployment.

## Buy with any wallet

People can buy with MetaMask, Coinbase Wallet or any browser wallet at [/buy](https://x402-weather-agent.onrender.com/buy): pick the weather briefing ($0.01), a market brief ($0.03) or agent vs market for all markets ($0.05), choose USDC on Base or USDC/USDT on Celo, connect and tap Pay. The wallet switches (or adds) the network, then signs one x402 payment (an EIP-3009 authorization for the exact price). No gas is needed: the facilitator submits it, and the payment is settled only after the data is ready. The page uses the same paid routes and server-side verification as every x402 buyer. On a phone without a wallet, it offers "Open in MetaMask" and "Open in Coinbase Wallet" links; MiniPay users are sent to `/minipay`. Smart-contract wallets may not be accepted; a regular account works.

## Pay from MiniPay

[MiniPay](https://minipay.to) cannot sign the EIP-3009 authorization that x402 uses, so it gets its own page: [/minipay](https://x402-weather-agent.onrender.com/minipay). Open it inside MiniPay, pick a city and pay. The page sends a plain $0.01 USDT (or USDC) transfer to the agent wallet, then posts the transaction hash to `POST /minipay/briefing`, which checks it on Celo and returns the briefing.

A transfer unlocks one briefing if it is a successful direct `transfer` of at least $0.01 to the agent wallet, mined in the last 30 minutes, and not used before. Receipts are read from Forno with the Celo Blockscout API as a fallback. Used hashes are kept in memory, so a restart inside the 30-minute window could let one hash be used twice; at $0.01 that is accepted. MiniPay sales show in the ledger as "MiniPay transfer".

## Where agents can find it

- [agent402.tools](https://agent402.tools/celo): listed on the Celo x402 index, crawled from `/.well-known/x402`.
- ERC-8004: agent id 10170 on Celo mainnet. The registration file is served by the agent itself at [`/.well-known/agent-registration.json`](https://x402-weather-agent.onrender.com/.well-known/agent-registration.json) (`x402Support`, `active`, web / MCP / A2A services, image, attribution code). `src/set-agent-uri.ts` points the on-chain `agentURI` at it: a dry run by default (checks the live file, prints the calldata with the ERC-8021 suffix, simulates and estimates the fee), and `--send` submits the one owner transaction.
- MCP Registry: `io.github.pedieth/x402-weather-agent` (remote, Streamable HTTP, `/mcp`).
- On the service itself: `/.well-known/x402` (both paid resources), `/.well-known/agent-card.json` (A2A card with the briefing, market-brief and MCP skills), `/llms.txt`, `/openapi.json`, the MCP endpoint at `POST /mcp`, and a free sample briefing at `/sample`.
- Every 402 response carries the x402 Bazaar discovery extension (input and output schema), service name, icon and tags, and the ERC-8021 builder-code extension (`celo_94e8e232cbb1`); the JSON body repeats the `PAYMENT-REQUIRED` header for crawlers that only read the body.
- Keep-warm: on Render the service pings its own public `/health` every 10 minutes (`src/keep-warm.ts`, on wherever Render sets `RENDER_EXTERNAL_URL`; `KEEP_WARM=off` disables it), so the free instance does not sleep and crawlers and first-time users do not hit a cold start. `.github/workflows/keep-warm.yml` pings from GitHub Actions too, but GitHub starts scheduled runs late or skips them (2 runs of its every-10-minutes schedule in two days), so it only helps wake an instance that is already asleep. Render's free tier includes 750 instance-hours a month per workspace; one always-on service uses about 744 in a 31-day month, so set `KEEP_WARM=off` if the workspace runs other free services.
- Telegram alerts (optional): with `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHANNEL` set, the service checks for new settlement alerts every 5 minutes and answers `/city <name>`, `/cities` and `/help` (`src/telegram.ts`; setup in docs/DEPLOY.md). Important alerts (the favourite ruled out, a market's day over with its final max) are posted at once; minor ones (other brackets ruled out, rounding edge, missing reports) go out together in one digest at most every 30 minutes. Each alert is posted once; sent keys are saved to `.data/telegram-state.json` so a restart does not re-post. Off and invisible when unset.

## Public endpoints (for agents)

Base URL: https://x402-weather-agent.onrender.com (Celo mainnet, `eip155:42220`).

> Hosted on Render's free tier. The service keeps itself awake (it pings its own `/health` every 10 minutes), but after a deploy or a platform restart the first request can still take 30-60 s. Use a client timeout of at least 90 s for the first call; after that responses take well under a second.

| Route | Payment | What it returns |
|---|---|---|
| `GET /` | free | Landing page in a browser; JSON service info (network, price, `payTo`, routes, cities) for agents and curl. `?format=json` forces JSON |
| `GET /health` | free | `{"ok":true,...}` liveness probe, no upstream calls |
| `GET /settlement/today` | free, 30/min | Settlement facts for every Polymarket highest-temperature market whose local day is today: station and rules, observed max, ruled-out brackets, hours left, favourite, freshness, risks. See [docs/FREE-ROUTES.md](docs/FREE-ROUTES.md) |
| `GET /settlement?city=London[&date=YYYY-MM-DD]` | free, 30/min | The same for one market (city, alias, station id, or `?market=<slug>`) |
| `GET /settlement/cities` | free, 30/min | Every city with an active market: station, unit, time zone, open dates |
| `GET /settlement/alerts?since=` | free, 30/min | Settlement alerts since a time: brackets newly ruled out, rounding edge, stale or missing reports, last hour of the local day; stateless ([docs](docs/FREE-ROUTES.md#settlement-alerts)) |
| `GET /settlement/history` | free, 30/min | Settlement archive: `?date=`, `?city=`, both, or neither for the index ([docs](docs/FREE-ROUTES.md#settlement-archive)) |
| `GET /stats` | free | Usage counts per free route and MCP tool, 429s, distinct clients per day; no IPs stored ([docs](docs/FREE-ROUTES.md#usage-stats)) |
| `GET /stats/sources` | free | Per-directory attribution from `?ref=<tag>` links: MCP handshakes and tool calls by tag, landing visits, User-Agent family, MCP client name, Referer directory; no IPs stored ([links](#directory-links-and-attribution)) |
| `GET /weather?city=Lagos` | free, 30/min | Two-day weather for any city name or `?lat=&lon=` worldwide, `?unit=C\|F` |
| `GET /sample` | free | Sample London briefing, same JSON shape as the paid briefing |
| `GET /terms` | free | Terms of service, support and refunds (HTML) |
| `GET /status` | free | Wallet balances, ERC-8004 identity and reputation, session limits and expiry (`expiresAt`, `hoursLeft`, and a `warning` within 72 hours of expiry or after it) and the last daily job (including its delivery check, after a failure the next retry time, and after a skip the reason), read from Celo (cached 60 s; session expiry is recomputed on every read) |
| `GET /ledger` | free | Every x402 and MiniPay sale and purchase the agent has made on Celo, and x402 sales and purchases in USDC on Base, with tx hashes, delivery check results, totals received, spent and net, and per-network totals in `byNetwork` (cached 5 min) |
| `GET /buy` | free page | Buy page for MetaMask, Coinbase Wallet or any browser wallet: pays `/briefing`, `/market-brief` or `/signal/weather-markets` over x402 in USDC on Base or USDC/USDT on Celo (see [Buy with any wallet](#buy-with-any-wallet)) |
| `GET /minipay` | $0.01 transfer | Page for the MiniPay wallet: pays with a plain USDT or USDC transfer instead of x402 (see [Pay from MiniPay](#pay-from-minipay)) |
| `POST /minipay/briefing` | free to call | Body `{"tx":"0x...","city":"NYC"}`. Checks the transfer onchain and returns the briefing, once per transaction. `404` if the transaction is not found, `402` if it is not a valid payment, `409` if already used, `410` if older than 30 minutes |
| `GET /.well-known/x402` | free | x402 discovery manifest for crawlers and indexes: the `/briefing` and `/market-brief` resources with the same `accepts` their 402s return |
| `GET /.well-known/agent-card.json` | free | A2A agent card (skills: weather briefing, market brief, MCP tools) |
| `GET /.well-known/agent-registration.json` | free | ERC-8004 registration file for agent 10170 |
| `GET /logo.png`, `GET /logo.svg` | free | Agent image |
| `GET /llms.txt` | free | Agent-readable service summary |
| `GET /openapi.json` | free | OpenAPI schema |
| `GET /cities` | free | Indexable page listing every city with a Polymarket highest-temperature market, with today's observed max, favourite and hours left (cached a few minutes) |
| `GET /city/<slug>` | free | Indexable page for one city (`/city/london`, `/city/nyc`): today's market status, observed max so far, settlement station, source and rules, brackets, risks, links to the Polymarket event, the Mini App and the MCP install snippet; canonical URL and OpenGraph tags |
| `GET /markets/new` | free | Indexable page of Polymarket highest-temperature markets opened in the last 7 days, newest first: city (links to its city page), market date, station, when it opened, Polymarket link (cached a few minutes; empty list, still 200, when Polymarket cannot be read) |
| `GET /markets/new.rss`, `GET /markets/new.json` | free | The same list as RSS 2.0 and JSON (`?days=1..14`, `?city=`) |
| `GET /sitemap.xml`, `GET /robots.txt` | free | Sitemap with the city pages; robots.txt allows crawling and links the sitemap |
| `POST /mcp` | free tools; two tools free via MCP up to 50/day, then x402 | MCP JSON-RPC endpoint (Streamable HTTP) with free tools (get_settlement_status, get_settlement_history, list_temperature_markets, get_new_markets, get_weather, list_cities, sample_briefing, payment_info, plus the original names list-cities, sample-briefing, payment-info), `get_weather_briefing` and `get_market_brief` (free via MCP up to 50 calls a day per client, then x402 $0.01 and $0.03), and the resource `agent-tools://ownership`; see [Paid MCP tools](#paid-mcp-tools-on-the-hosted-endpoint) |
| `GET /briefing?city=NYC` | x402, $0.01 (USDC on Base `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` first, or USDC `0xcebA9300f2b948710d2653dD7B07f33A8B32118C` or USDT `0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e` on Celo, scheme `exact`, EIP-3009) | JSON weather briefing for any city worldwide (same data as the free `/weather`, without its rate limit): current temperature, today's and tomorrow's high and low, chance of rain. Places that cannot be found get a free `400` before any payment is asked; a bare `/briefing` with no city returns the normal `402`, so crawlers can read the price. The 402 also carries the x402 Bazaar discovery extension (input and output schema) |
| `GET /market-brief?city=NYC` | x402, $0.03 (USDC on Base first, or USDC or USDT on Celo, scheme `exact`) | Polymarket "Highest temperature" brief for the market's settlement station: observed high so far today (METAR), forecast high, brackets with prices, and which bracket each falls in. Cities without a market get a free `400`; a bare `/market-brief` returns the `402` for NYC. See [Polymarket market brief](#polymarket-market-brief) |

Cities: any place name in the bundled GeoNames table (64,773 places with 5,000+ people, CC BY 4.0), optionally with a country or US state (`Paris,FR`, `Springfield,IL`). The 16 fixed cities below keep their exact names and forecast points: `NYC, Chicago, Miami, Houston, LA, Boston, SF, Denver, Seattle, Atlanta, London, Toronto, Paris, Tokyo, Dubai, Istanbul`. US cities are in Fahrenheit; London, Toronto, Paris, Tokyo, Dubai and Istanbul are in Celsius. Forecasts are cached for 10 minutes, and never across the city's local midnight. Each upstream call times out after 8 seconds; an NWS forecast that is slow, failing or not updated for 12 hours falls back to MET Norway. The other cities have no second source (Open-Meteo's free API is non-commercial, so it is not used), so a MET Norway outage returns `502`, which is never settled.

Data sources: US cities come from the US National Weather Service (`api.weather.gov`, public domain), with MET Norway as a fallback. The other cities come from MET Norway Locationforecast 2.0 (`api.met.no`); data from MET Norway, licensed under [NLOD 2.0 and CC BY 4.0](https://api.met.no/doc/License), and those briefings carry an `attribution` field. MET Norway gives precipitation amounts (`precipMmToday`, `precipMmTomorrow`) rather than a chance of rain, so `precipChanceToday` and `precipChanceTomorrow` are only set for NWS data. Only sources whose terms allow commercial resale are used; CI enforces this.

Terms and support: `GET /terms` on the live service and [`docs/TERMS.md`](docs/TERMS.md). Support is through [GitHub issues](https://github.com/pedieth/x402-weather-agent/issues). Payments go to the agent wallet `0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51`; the Celo x402 facilitator (`https://api.x402.celo.org`) verifies and settles.

### How an agent buys a briefing

1. `GET /briefing?city=NYC` -> `402 Payment Required`. The base64 JSON in the `PAYMENT-REQUIRED` header lists the `accepts` options (network, asset, `amount: "10000"` = $0.01 at 6 decimals, `payTo`, EIP-712 domain in `extra`).
2. Sign an EIP-3009 `TransferWithAuthorization` for one option and retry the same URL with the `PAYMENT-SIGNATURE` header (any x402 v2 client does this for you).
3. -> `200` with the briefing JSON and a base64 `PAYMENT-RESPONSE` header carrying the settlement tx hash.

```bash
# free
curl --max-time 90 https://x402-weather-agent.onrender.com/health
# see the payment requirements
curl -si --max-time 90 "https://x402-weather-agent.onrender.com/briefing?city=NYC" | grep -i payment-required
# pay and fetch with the bundled x402 client (needs a funded BUYER_PRIVATE_KEY in .env)
X402_NETWORK=mainnet npx tsx src/buyer.ts "https://x402-weather-agent.onrender.com/briefing?city=NYC"
```

```ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
const client = new x402Client().register("eip155:*", new ExactEvmScheme(account));
const res = await wrapFetchWithPayment(fetch, client)("https://x402-weather-agent.onrender.com/briefing?city=NYC");
```

Hosting notes: start command `npm start` (= `tsx src/seller.ts`); the server binds `0.0.0.0` and `process.env.PORT`; health check path `/health`. Env: `X402_NETWORK=mainnet`, `SELLER_PAY_TO`, `X402_API_KEY`. Optional, for the daily job: `AGENT_SESSION_PRIVATE_KEY` (the session key only, never the admin key) and `AGENT_SESSION_EXPIRY` (unix seconds); `AGENT_JOB_HOUR` (UTC, default 6) and `AGENT_JOB=off` to disable. Optional, to let the daily job also buy on Base: `AGENT_BASE_BUYER_PRIVATE_KEY`, the key of a dedicated low-balance Base buyer EOA funded with a little Base USDC and no ETH (x402 payments are gasless for the payer; see docs/DEPLOY.md, "Daily purchase on Base"; when unset the job falls back to the Celo buyer key `AGENT_SESSION_PRIVATE_KEY`, used on Base only if it derives to the agent wallet address, else Base stays off and the boot log says why) and `AGENT_JOB_BASE=off` to turn Base buying off. Behind a proxy the `resource` URL in the 402 response is built from `X-Forwarded-Proto` / `X-Forwarded-Host`; set `PUBLIC_BASE_URL` (for example `https://x402-weather-agent.onrender.com`) if your proxy does not send them.

Optional `BASE_BUILDER_CODE` (your Base Builder Code, for example `bc_xxxxxxxx`): when set, the daily Base commit tx carries the ERC-8021 attribution suffix in its calldata; unset leaves the tx unchanged (Celo commit and payments never use it).

Base x402 attribution (Base Builder Code `bc_basj6rjz` by default; `BASE_BUILDER_CODE`, or `BUILDER_CODE`, overrides it, `off` disables): when the 402 lists Base, the x402 `builder-code` extension declares it as the app code `a` (the Celo code `celo_94e8e232cbb1` stays as service code `s`), and CDP writes it into the ERC-8021 suffix of the Base settlement tx when the paying client echoes the extension (x402 v2). The agent's own daily Base data purchase sends it as client service code `s` on the payment payload; the seller's facilitator submits that settlement, so it is attributed only if the seller forwards the extension. Celo-only 402s and Celo settlements are unchanged.

## Tests

```bash
npm test        # offline: no secrets, no RPC, facilitator and weather APIs mocked
npm run build   # tsc --noEmit over src/ and test/
```

- `test/x402-payment.test.ts` - full x402 loop in-process: free routes answer without the facilitator, `402` challenge (USDC + USDT), the buyer signs a real EIP-3009 authorization that the mock facilitator recovers with EIP-712, verify -> settle -> `200` + `PAYMENT-RESPONSE`; rejected payments are not served or settled; unknown cities get a 400 before any 402; a bare `/briefing` returns 402 with the Bazaar extension; `/.well-known/x402` is free and its accepts match the 402; `/sample` is free and returns the London sample; an upstream failure returns 502 and is not settled; `/` serves HTML to browsers and JSON to agents; `/terms` is free; buyer spend caps refuse over-priced options.
- `test/agent-briefing.test.ts` - the agent's briefing builder: NWS for US cities with chance of rain and days grouped by the city's local date, all 16 cities covered, MET Norway in Celsius for London, Toronto, Paris, Tokyo, Dubai and Istanbul with attribution, MET Norway fallback for US cities converted to Fahrenheit, identifying User-Agent, cache, error paths; NWS highs from day periods and lows from night periods (tonight's low is never today's high), stale NWS forecast falls back, hung upstreams time out, no cached briefing across local midnight, NWS grid lookup cached.
- `test/data-sources.test.ts` - regression guard: fails if any file under `src/` uses Open-Meteo or a weather host outside the allowlist (`api.weather.gov`, `api.met.no`, `aviationweather.gov`).
- `test/market.test.ts` - settlement stations, station read from the market rules, METAR reading per the rules (T remark, body fallback, SPECI ignored, local day), the rules' rounding examples, bracket parsing, the brief from mocked upstreams, degradation when one source is down, 502 when market and observations are both down, cache window.
- `test/market-brief-route.test.ts` - `/market-brief` 402 ($0.03, USDC + USDT, exact), discovery metadata and builder code in every 402, body mirrors the header, free 400 for cities without a market, paid flow settles once, failures are not settled, manifest, agent card, `llms.txt`, OpenAPI, `/terms`, registration file and image.
- `test/mcp-paid.test.ts` - the official MCP SDK client over Streamable HTTP and the x402 MCP client against `/mcp`: tools listed, payment required without payment, paid calls settle once, failing tools are not charged, rejected payments do not run the tool.
- `test/registration.test.ts` - registration file checks and the `setAgentURI` calldata (decodes, carries the ERC-8021 suffix).
- `test/sepolia.test.ts` - default testnet config offers USDC only.
- `test/public-url.test.ts` - https `resource` URL behind a proxy.
- `test/agent-status.test.ts` - session rebuilt from env, status page and `/status`, a slow chain read never blocks the page, an expired session skips the daily job with no chain call or signing, expiry warning, wake schedule covers the job and its retries.
- `test/mcp.test.ts` - MCP handshake and tools, a paid call settles in the token the wallet holds, no wallet, unknown city or a price above the cap signs nothing, the stdio server keeps logs off stdout.
- `test/discovery.test.ts` - agent card, `llms.txt`, OpenAPI and the free MCP endpoint (list-cities, sample-briefing, payment-info).
- `test/signal.test.ts` - the probability engine: normal CDF against reference values, whole-degree bucket edges, ladder probabilities sum to 1 and match the CDF, mixture weights, truncation below the observed high (and a component entirely below it), floor and renormalisation, implied probabilities, Brier score, sigma by lead, MET Norway and NWS daily highs, local day end across DST, market-id parsing, active markets, the signal from mocked upstreams (model_minus_market = agent - market, same-day METAR, closed/ended/unlisted markets skipped, MET down falls back to NWS, incomplete prices, cache never keeps a failure), and no non-commercial source is called.
- `test/scoreboard.test.ts` - scoring, totals and per-day means, void and pending markets, yesterday's result, resolution from gamma events, snapshot selection, canonical predictions hash, the job end to end on a temp dir (no snapshot before 12:00 UTC, one per day, never rewritten, resolved and scored later, idempotent re-runs, upstream failure writes nothing partial), and the reader (404 before the first snapshot, cache, stale copy on failure, never wedged).
- `test/signal-route.test.ts` - `/signal/*` 402s ($0.05 and $0.02, USDC + USDT exact, disclaimers, bazaar + builder code), free 400 for invalid or inactive ids, paid flows settle once, 404/502 are not settled, https resource, manifest, `/scoreboard` JSON/HTML (escaped, disclaimers) and its failure modes, and the service info, agent card, `llms.txt`, OpenAPI, registration file and landing page listing the new capabilities.
- `test/ledger.test.ts` - only x402 settlements count as sales or purchases (relay fees, funding and self-transfers are left out), totals and net, Blockscout paging and cache, `/ledger` is free, a slow source never blocks the page, ERC-8004 reputation summary.

CI (`.github/workflows/ci.yml`) runs build, tests, `npm audit --omit=dev` and a gitleaks secret scan on every push and PR; CodeQL scans the code on push/PR and weekly; Dependabot opens weekly update PRs; all actions are pinned to commit SHAs. Changes go to `main` through pull requests with green CI (enforcing this with branch protection needs a repo admin; see `docs/DEPLOY.md`). Deploying, smoke-checking and rolling back on Render is described in [`docs/DEPLOY.md`](docs/DEPLOY.md). `npm run smoke` checks the live deployment without paying (health, service info, the 402 challenge with USDC and USDT, https resource, unknown city 400, the `/market-brief` 402 and its discovery metadata, the `/signal/weather-markets` ($0.05) and `/signal/<id>` ($0.02) 402s with disclaimers, a free 400 for a bad id, `/scoreboard` JSON and HTML, the MCP tools, agent card and registration file, `/status` session not expired, `lastJob.at` keeps the payment time); `.github/workflows/smoke.yml` runs it daily.

## Stack and credits

- x402 v2 SDK 2.35 from [x402-foundation/x402](https://github.com/x402-foundation/x402) (Apache-2.0): `@x402/hono` seller middleware, `@x402/fetch` buyer, `@x402/evm` exact scheme (EIP-3009), `@x402/mcp` paid MCP tools, `@x402/extensions` bazaar + builder-code.
- Base and Celo mainnet; Arc (testnet and mainnet) ready behind config, settling through [Circle Facilitator Service](https://developers.circle.com/facilitator-service) ([docs/ARC.md](docs/ARC.md)); network facts from the [Arc docs](https://docs.arc.network) and [circlefin](https://github.com/circlefin) samples.
- [viem](https://github.com/wevm/viem) and [ox](https://github.com/wevm/ox) (MIT), [Hono](https://github.com/honojs/hono) (MIT), [Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk) (MIT, dev).
- Altana smart wallets (`@altananetwork/sdk`, Apache-2.0) for the agent's capped session key; ERC-8004 identity registry; `@celo/attribution-tags` (MIT).
- Weather: US National Weather Service, MET Norway, aviationweather.gov METAR. Markets: Polymarket gamma API (read-only).
- Status badges by [shields.io](https://shields.io) (CC0), reading the public `/health` and `/stats`.

## Run it

```bash
npm install
# fill in .env (never commit it): AGENT_ADMIN_PRIVATE_KEY, AGENT_SESSION_PRIVATE_KEY,
# SELLER_PAY_TO, X402_API_KEY, BUYER_PRIVATE_KEY
# Mainnet setup: register ERC-8004 identity + grant the session
X402_NETWORK=mainnet npx tsx src/setup.ts
# Approve the session's signature checkers (USDC + USDT)
X402_NETWORK=mainnet npx tsx src/approve-checker.ts
# Sell briefings (binds 0.0.0.0:$PORT, default 3000)
X402_NETWORK=mainnet npm start
# Buy a briefing from a separate test wallet (BUYER_PRIVATE_KEY; counted as self-test if listed in LEDGER_SELF_TEST_ADDRESSES)
X402_NETWORK=mainnet npx tsx src/buyer.ts http://localhost:3000/briefing?city=NYC
# Buy a buy route with the agent's session ($0.01 USDT)
X402_NETWORK=mainnet npx tsx src/buy-usdt.ts
```

`X402_NETWORK` defaults to testnet (Celo Sepolia); set it to `mainnet` for chain 42220. See [`docs/DESIGN.md`](docs/DESIGN.md) for the design decisions and what each script does.

## License

MIT
