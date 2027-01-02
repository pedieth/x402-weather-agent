# CHANGES: review fixes, December 2026 (branch `review-fixes-2026-12`)

Additive only: every existing route, field, MCP tool name, price and payTo is unchanged. No wallet actions; nothing here signs or sends a transaction.

## Agent kit, ledger honesty and Self Agent ID (branch `agent-kit`)

Answers the Celo grant feedback (reusable kit, agent-funded buyer, Self Agent ID). Local only: nothing was pushed, deployed, signed or sent on-chain; the read-only chain scans behind `data/demand-seed.json` are the only network use.

- **`packages/celo-x402-agent-kit`** (MIT, own package.json/README/tests, typed exports): session-key wallet caps and `DailyBudget`, `payX402` buyer, delivery checks, JSON-RPC ledger reader with funding events, demand classifier, discovery generator (ERC-8004 `x402Support: true`, A2A, x402 manifest, llms.txt, OpenAPI), paid MCP tool helper (`PaymentRequired` when unpaid, free tier with per-caller limits), MiniPay plain-transfer verifier and redeemed store, Self Agent ID verifier/middleware, Celo constants. `examples/quote-agent.ts`: sell one paid endpoint + buy one, no weather code.
- **App on the kit** (behaviour unchanged, checked by the existing suite and by deep-equal comparisons against the previous code): `agent-session.ts`, `agent-job.ts` (daily Celo purchase through `payX402`, same USDT-only/EIP-3009/$0.02 rules and messages), `delivery.ts`, `celo-ledger.ts`, `minipay.ts`, `mcp-paid.ts` (`FreeQuota`, requirements), `registration.ts` (identical file unless `SELF_AGENT_ID` is set).
- **Who paid** (`src/demand.ts`, `data/demand-seed.json`): every `/ledger` entry gets `class`, `classReason`, `fundingChecked`; `/ledger` and `/status` add `demand`, `/stats` adds `independent`; the HTML ledger shows the breakdown. The live Celo scan now records non-x402 outflows (funding events) and persists them in the ledger snapshot. Env: `LEDGER_FUNDING_WINDOW_DAYS`, `LEDGER_OWNER_ADDRESSES`, `LEDGER_SELF_TEST_ADDRESSES`, `DEMAND_SEED_FILE`.
- **Self Agent ID** (`src/self-agent.ts`): optional verification on `/mcp` with `@selfxyz/agent-sdk` (optional dependency); verified agents get `SELF_VERIFIED_FREE_DAILY_LIMIT` (default 10x) free MCP calls per human and `SELF_VERIFIED_RATE_PER_MINUTE`; `x-self-agent` response header; `/status.selfAgentId`. `scripts/register-self-agent.ts` (`npm run self:register`): dry run for Celo Sepolia and mainnet; `--create` starts a session and prints the scan URL; mainnet needs `--confirm-mainnet`.
- README: the Nov 28 "third-party buyer" is now described as the owner's test wallet funded by the agent. `docs/GRANT-READINESS.md` maps the rubric.
- `npm audit`: `ws` pinned to 8.23.4 through `overrides` (was 2 high on main). `npm test` also runs the kit tests.

## Arc testnet settlement evidence (Circle grant M1)

- Two $0.01 x402 payments for `/briefing` settled on Arc testnet through Circle Facilitator Service from a staging copy of v1.5.0: [0xab67ca0d…](https://explorer.testnet.arc.io/tx/0xab67ca0d504a249a5a9620edb69d19b3b81a92191af7488716dd8afded987798) and [0x323aae67…](https://explorer.testnet.arc.io/tx/0x323aae678c67de92ed6a2a3b263e0445bc7e9439fa073ef901201acc422a3703). Details in `docs/ARC.md`.
- New `scripts/arc-pay.ts`: pays one route with Arc USDC through the official x402 client and prints the settlement, explorer link and receipt (key from env, never printed).
- Live service unchanged: Arc stays off on mainnet (needs a Circle API key); no code path, price or payTo changed.

## Grant-ready: accurate ledger, Arc USDC ready, clearer README (v1.5.0)

- **Bug (ledger missed Base sales)**: Base now makes about 5 blocks a second, so `/ledger` fell behind: it read at most 12 windows of 50k blocks per page view and only when someone opened the page, and an RPC error part way through a read moved `scannedTo` forward while dropping the entries found in those windows. Live `/ledger` showed 15 sales and Base "as of 2026-12-23"; the chain has 21 sales ($0.54) and 38 purchases ($0.38). Fix (`src/base-ledger.ts`): each window is committed (entries, then `scannedTo`) before the next; a failure keeps finished windows and ends the read as incomplete; a refused range is split down to 2k blocks and retried; up to 60 windows per read. Regression tests: `test/ledger-catchup.test.ts`.
- **Ledger refresh**: `startLedgerRefresh` (`src/ledger.ts`) re-reads the ledger every 5 minutes in the background (read-only public RPC; `LEDGER_REFRESH=off` disables), so new sales show within minutes. `data/ledger-seed.json` refreshed to 2026-12-28 (Celo block 86,572,632; Base block 76,414,962).
- **`/stats` sales**: `/stats` now carries `ledger` (sales, purchases, USD earned/spent, per network, stale/asOf) next to the request counts; never waits more than 4 s on the ledger.
- **Arc (Circle grant M1), off by default** (`src/arc.ts`, `docs/ARC.md`): with `ARC_PAYMENTS=testnet|mainnet` every paid route adds USDC on Arc (`eip155:5042002` / `eip155:5042`, USDC `0x3600...0000`, EIP-712 `USDC` v2) as the last x402 option, settled through Circle Facilitator Service with a per-request EIP-712 seller proof. Arc is listed only while Circle's `/supported` answers; testnet Arc is refused on a mainnet service. `scripts/arc-preflight.ts` checks readiness read-only. Tests: `test/arc.test.ts` (including a full paid request settled by a mock Arc facilitator). No transaction was sent.
- **README**: one-line pitch, live links table, prices, a copy-paste `curl` showing the 402, an x402 client snippet, roadmap M1 to M3, reliability, credits, live and sales badges, new demo video. Landing page: Public ledger and Demo video buttons.
- No change to prices, payTo, Base/Celo payment behaviour or MCP tools. Version 1.5.0.

## Daily Base purchase: no double payment after a restart (v1.4.3)

- **Bug**: the "already paid on Base today" check assumed one Base block every 2 s and looked back `secondsToday / 2` blocks. Base now makes a block about every 0.2 s, so the lookback covered only ~1.5 h of the UTC day and a restart paid the data seller again (2026-12-24: 0xfaa4... at 06:02 UTC, duplicate 0xa18d... at 21:18 UTC, $0.01).
- **Fix** (`src/base-buy.ts`): `utcDayStartBlock` finds the first block of the current UTC day by block timestamps (a first guess from the measured block rate, widened until it brackets the day start, then a binary search; at most 80 block reads). `paidTodayBase` scans every block from there to the head (50k-block windows) for a USDC transfer from the buyer (and the agent wallet) to the seller. Replayed on mainnet: a 21:18 UTC check on 2026-12-24 finds the 06:02 UTC payment.
- **Durable guard** (`src/paid-guard.ts`): the paid UTC day is recorded after a Base purchase or a found payment, in a local state file (`AGENT_STATE_FILE`, default in the OS temp dir) and read back together with the public job history on the `scoreboard-data` branch (`scoreboard/stats/daily-jobs.json`, which survives redeploys). A day recorded as paid is never paid again.
- **Fail safe**: if Base cannot be read or the day start cannot be found, the check throws and the run fails for Base without paying, retrying after 30 minutes (as before). An unreadable guard record neither blocks nor allows a payment; the chain check decides.
- No change to prices, wallets, seller, amounts or any other payment logic. Tests: `test/base-day-start.test.ts`. Version 1.4.3.

## Scheduled checks fixed and hardened (v1.4.2)

- scoreboard: every run since 2026-12-23 failed because a branch cleanup deleted the `scoreboard-data` branch (the job's git checkout failed). The branch was restored from its last commit (67226d6) and is now protected from deletion by a ruleset; the workflow checks the branch first and fails with a plain error instead of a bare git exit code, and never recreates it empty.
- live-smoke: two stale/flaky checks. (1) The MCP paid-tool check expected an x402 challenge, but since v1.3.0 the MCP tier answers free up to the daily limit; it now accepts a free-tier brief or the $0.03 challenge and fails on anything else. (2) `/minipay/briefing` with an unknown tx answered 503: Forno correctly said "not found", then the Blockscout fallback hit a Cloudflare bot check (403) and that error won. When the primary says not found and the fallback is unreachable, the primary's answer now stands (clean 404). Both sources failing is still a 503. No price, wallet or payment change.
- keep-warm: the `*/10` schedule really ran about every 6 hours. Each run now pings /health every 5 minutes for about 5h45m (one running, one queued), and fails loudly only after 3 failed checks in a row (about 15 minutes down).
- Version 1.4.2 (MCP Registry listing was at 1.4.0).

## Resilient /ledger: Celo from the chain, last-good cache (v1.4.1)

- **Why**: `celo.blockscout.com` now answers 403 (a bot challenge) to server requests, so `/ledger` lost its Celo half and showed only Base.
- **Celo from RPC** (`src/celo-ledger.ts`): the Celo side is now read straight from the chain with `eth_getLogs` (USDC/USDT `Transfer` to and from the agent wallet, 5,000-block windows, 4 at a time) plus a receipt check for EIP-3009 `AuthorizationUsed` (x402) or a plain `transfer()` of exactly $0.01 (MiniPay), the same rules as before. Endpoints: `CELO_LEDGER_RPC_URLS` (default publicnode, forno, Ankr), each call falls back across them and retries with exponential backoff; a pruned (null) receipt moves on to the next endpoint. Blockscout stays as the second source (now retried with backoff), and the Celoscan / Etherscan v2 API is a third when `CELOSCAN_API_KEY` is set.
- **Base**: same pattern; the current public node stays primary, `BASE_LEDGER_RPC_URLS` adds fallbacks (default adds `mainnet.base.org`), retried with backoff.
- **Last-good cache** (`src/ledger-resilience.ts`): each good read is kept per network in memory and in `.data/ledger-cache.json` (`LEDGER_CACHE_FILE`, `off` = memory only). A committed seed, `data/ledger-seed.json` (public chain data up to 2026-12-23, refreshed with `scripts/ledger-seed.ts`), lets a fresh process resume the scan from there instead of from November. When every source fails, the last good copy is served with `stale: true`, `asOf`, and a note such as `Celo as of 2026-12-23 08:32 UTC (live source unavailable)`.
- **`GET /ledger` never fails**: always 200 with both `byNetwork.celo` and `byNetwork.base` (a network with nothing at all is `available: false` with a note). It used to answer 503 when nothing could be read. A read never holds the request longer than `LEDGER_READ_BUDGET_MS` (default 3 s); slow reads finish in the background. JSON stays the default; a request that asks for `text/html` (a browser) gets a page with a Celo and a Base section (`?format=json` forces JSON).
- Additive fields only (`asOf`, `staleNote`, and per network `available`, `asOf`, `note`); every existing field keeps its meaning. No paid route, MCP tool, Telegram or `/markets/new` behaviour changed. Version 1.4.1. Tests: `test/ledger-resilience.test.ts`; the old "503 when unavailable" assertion in `test/ledger.test.ts` now checks the 200 answer.

## Fresh weather markets (v1.4.0)

- **New markets page** (`src/new-markets.ts`, `src/city-pages.ts`): `GET /markets/new` lists Polymarket highest-temperature markets opened in the last 7 days (gamma `createdAt`, else `startDate`), newest first: city (linked to `/city/<slug>`), market date, station, opened time, Polymarket link. Same look and disclaimers as `/cities`, canonical URL, `<link rel="alternate" type="application/rss+xml">`. Cached 3 minutes like the city pages.
- **Feeds**: `GET /markets/new.rss` (RSS 2.0, one item per market, guid = event slug) and `GET /markets/new.json` (`?days=1..14`, `?city=`).
- **MCP**: free read-only tool `get_new_markets` (`days`, `city`), with the same annotations as the other free tools. Listed in `llms.txt`, the agent card, the x402 manifest, `GET /` info, OpenAPI (`/markets/new.json`) and the README.
- Reuses `discoverMarkets` and its cache; the opened time is kept in a side map (`marketOpenedAt`), so `MarketDescriptor` and every existing JSON shape are unchanged.
- **Fails safe**: if Polymarket cannot be read, the page, feeds and tool answer 200 with an empty list and `unavailable: true` (not cached long); no other route is touched.
- Linked from the sitemap, the page nav, `/cities` and the home page. Telegram behaviour unchanged. HTTP x402 routes, prices and 402s unchanged.
- Version 1.4.0. Tests: `test/new-markets.test.ts`; the two exact tool-list tests now include `get_new_markets`.

## Discoverability: free MCP tier, city pages, ownership proofs (v1.3.0)

- **Free via MCP** (`src/mcp-paid.ts`): `get_weather_briefing` and `get_market_brief` answer free over `POST /mcp` while the caller has free calls left: 50 per client address per UTC day, shared by both tools (`MCP_FREE_DAILY_LIMIT`, `0` = paid only as before). Results are the same JSON plus a `freeTier` object. A failed free call is not counted. After the free calls the tools return the same x402 `PaymentRequired` as before (with one extra note line after it); a call that carries `_meta["x402/payment"]` always takes the paid path. Tool descriptions, titles, `initialize` instructions, `GET /` info, landing page, README and `llms.txt` say "free via MCP". The HTTP x402 routes (`/briefing`, `/market-brief`, `/signal/*`), their 402s, prices, payTo and discovery manifests are unchanged. Client addresses are kept only as salted hashes, in memory, for the day. Tests: `test/mcp-free-tier.test.ts`; `test/mcp-paid.test.ts` runs with the free tier off to keep covering the paid path.
- **City pages** (`src/city-pages.ts`): `GET /cities` and `GET /city/<slug>` (one per city with a Polymarket highest-temperature market, from `/settlement/cities`), server-rendered from the existing cached settlement readers: today's market status, observed max so far, bracket holding it, favourite, settlement station, source and rules, brackets, risks, links to the Polymarket event, the Mini App, Telegram (when on) and the MCP install snippet (`/mcp?ref=citypage`, new attribution tag). `<title>`, meta description, canonical URL, OpenGraph and Twitter tags, JSON-LD. Pages are cached 3 minutes in memory and sent with `cache-control: public, max-age=300`. Unknown slugs 404 with `noindex`; uppercase slugs redirect 301; upstream outages give a degraded 503 page (not cached) for known cities. `GET /sitemap.xml` (home, cities, every city page, scoreboard, Mini App, terms; falls back to the 16 built-in stations if the market list is down) and `GET /robots.txt` (allow all, sitemap linked). Tests: `test/city-pages.test.ts`.
- **Ownership proofs** (public tokens committed as defaults; env vars override): `GET /.well-known/agent-tools-verify.txt` (`AGENT_TOOLS_VERIFY`), `GET /.well-known/glama.json` and `GET /mcp/.well-known/glama.json` (`GLAMA_CLAIM_TOKEN`), and the MCP resource `agent-tools://ownership` with `{"agentToolsVerify":"<token>"}` (`AGENT_TOOLS_MCP_VERIFY`). `initialize` now advertises `resources: {}`; `resources/list`, `resources/read` and `resources/templates/list` are answered; tools are unchanged. The two routes no longer 404 when the env vars are unset.
- **Version 1.3.0** in `package.json`, `server.json` (description: 49 cities, free briefings via MCP), the MCP `serverInfo`, agent card and OpenAPI.

## MCP directories: attribution, Glama, tool metadata

- **Per-directory attribution** (`src/attribution.ts`, `GET /stats/sources`, an `attribution` block in every `/stats` summary): each directory gets its own link, `/mcp?ref=<tag>` for MCP clients and `/?ref=<tag>` for people. Counted per UTC day: MCP `initialize` and `tools/call` by ref (`direct` without one, `_other` for unknown tags), landing visits by ref, User-Agent family and MCP `clientInfo.name` on initialize (at most 15 names, the rest `_other`), and the Referer host mapped to a directory. Only bucket names are kept; no IP, full User-Agent, Referer URL or path is stored or logged. These keys are not added to `requests` or `byRoute`, so every existing `/stats` number is unchanged. Persisted with the other counters by the scoreboard job. One log line per tagged MCP initialize (`mcp initialize ref:mcp:glama ua:claude ...`). Tests: `test/attribution.test.ts`.
- **Glama**: `GET /.well-known/glama.json` serves the connector claim token from `GLAMA_CLAIM_TOKEN` (404 until it is set); a `Dockerfile` runs the stdio MCP server (`src/mcp.ts`) for directories that build from source; `glama.json` already names maintainer `pedieth`. `GET /.well-known/agent-tools-verify.txt` serves an agent-tools.cloud claim token from `AGENT_TOOLS_VERIFY` (404 until set).
- **MCP tool metadata**: free tools carry `title` and read-only `annotations`; paid tools too (not idempotent, since each call pays). Descriptions say when to use which (`get_weather` free by default, `get_weather_briefing` paid), and the hyphenated names say they are deprecated aliases. All tool names, inputs and results are unchanged; the aliases are still listed and answer the same.
- **README**: install snippets for the hosted endpoint (Claude Code, Cursor, VS Code, Claude Desktop via `mcp-remote`) and the per-directory link table.

## x402scan polish

- **`GET /favicon.ico`** at the root serves the agent logo (`assets/logo.png`, `content-type: image/png`), free. **`/openapi.json`** adds `info.contact` (`pedieth`, the GitHub repo, `pedi.eth.dao@gmail.com`) and marks every free path `"security": []` so indexers and probes skip them; the paid paths (`/briefing`, `/market-brief`, `/signal/weather-markets`, `/signal/{marketId}`) are unchanged. Tests: `test/x402scan-polish.test.ts`.

## Daily purchase: one per network per UTC day

- **Celo and Base each paid once a day** (`src/agent-job.ts`, `src/buy-network.ts`, `src/base-buy.ts`): with the Base buyer key set, the daily job now buys on Celo (USDT, session key) **and** on Base (USDC, dedicated buyer EOA) every UTC day, $0.01 each ($0.02 a day at most), instead of one purchase a day alternating between the networks. Each network checks its own chain for a payment made today before paying (Base: buyer and agent wallet), so restarts and retries never pay twice on a network; a failure on one network does not block the other, the run counts as failed and retries after 30 minutes, skipping the network already paid. A network that cannot pay (Base off, balance below $0.01) is skipped, not failed. Without a Base buyer the job is Celo only, as before. `lastJob` keeps `tx`, `block`, `network`, `amount`, `seller`, `delivery` (from the last successful purchase) and adds `purchases` (one per network, also kept in the job history). Boot log: `daily job: pays on Celo and Base, one purchase on each per UTC day (Base on, signs with 0x…)`. Tests: `test/buy-network.test.ts`.

## Fixes

- **Bracket titles "34°F to 35°F"** (`src/market.ts`, `src/signal.ts`, `src/settlement.ts`): Polymarket's US ladders from the December 19, 2026 markets use "46°F to 47°F" instead of "46-47°F". `parseBracket` read only the old form, so a US ladder was read as its two open-ended tails (the 2026-12-18 snapshot priced 9 US markets over 2 outcomes, and resolution would have recorded them void). Both forms are read now; a market with any unreadable outcome is skipped with a reason (signal), waits instead of resolving void (archive), and carries an `unreadable_outcomes` risk (settlement). Tests: `test/bracket-format.test.ts`.
- **Scoreboard calibration** (`.github/workflows/scoreboard.yml`, `src/scoreboard-job.ts`, `src/scoreboard.ts`): the workflow checked `scoreboard-data` out into `data/`, hiding `data/calibration.json`, so v2 snapshots ran uncalibrated (55 of 56 reproduced to 0.005 by v2 without calibration). The data branch now goes to `scoreboard-data-branch`; the job refuses a snapshot without calibration and records which calibration it used; uncalibrated rows are scored separately (`calibrated: false`). Tests: `test/scoreboard-calibration.test.ts`.
- **`/verify`** (`src/commit.ts`): adds `verified`, `matchedChains`, `missingChains`, `mismatchedChains`, `legacyFields`; `match`, `onchainHash`, `tx`, `celoscan`, `contract` keep their Celo meaning. Base blocks are about 0.2 s, not 2 s: the block time is measured from the chain and the log search is bounded to the commit window (takenAt - 10 min to + 2 h 10 min). Tests: `test/verify-chains.test.ts`.
- **`/health`**: `network` follows the same rule as `GET /` (Base when Base payments are on); adds `networks`. `ok` and `service` unchanged. Tests: `test/health-network.test.ts`.

## Additions

- **`/signal`**: `outcomes[].blendedProbability` and a report-level `blend` object (log-linear pool, market weight 0.9 by default; `SIGNAL_BLEND_WEIGHT`, `SIGNAL_BLEND_KIND=linear`). `agentProbability` is still the model alone; the snapshot and hash format are untouched. Tests: `test/signal-blend.test.ts`.
- **Model `station-blend-gauss-v4`** (`src/model-v4.ts`, `data/live-bias.json`, `scripts/backtest-live.ts`): v2 plus a live per-station bias and a spread check. **Off by default** (`SIGNAL_MODEL=station-blend-gauss-v4`); the live model is unchanged. Tests: `test/model-v4.test.ts`.
- **`GET /settlement/alerts?since=` + MCP `get_settlement_alerts`** (free, stateless, rate limited, counted in `/stats`). Dead brackets in `/settlement` gain `deadAt`. Tests: `test/settlement-alerts.test.ts`.
- **MCP snake_case names** `list_cities`, `sample_briefing`, `payment_info` beside the original `list-cities`, `sample-briefing`, `payment-info` (both listed, identical answers). `/stats` keeps unknown tool names under `unknownTools` (capped). Tests: `test/mcp-names.test.ts`.
- **Daily job and commit results persisted** on `scoreboard-data` (`scoreboard/stats/daily-jobs.json`, scoreboard job step 6); `/status` adds `history` and `commits`. Never downgrades a result; malformed files are never overwritten. Tests: `test/job-history.test.ts`.
- **Light theme** (`src/theme.ts`) on `/`, `/terms`, `/scoreboard`, `/minipay`: follows the system setting, with an accessible toggle (keyboard focus ring, `aria-label` saying what it does, choice kept in `localStorage`, no flash before paint). The dark theme is the original palette; JSON answers are unchanged. Tests: `test/theme.test.ts` (including WCAG contrast).

## Backtests (Brier, lower is better; `scripts/backtest-live.ts` on the scoreboard's resolved markets)

v4 against v2, 31 calibrated-v2 markets with inputs (2026-12-16..18):

| split | recorded | v2 calibrated | v4 | market |
|---|---|---|---|---|
| time-ordered | 0.7801 | **0.7106** | 0.7292 | 0.4622 |
| leave-one-day-out | 0.7801 | **0.7106** | 0.7162 | 0.4622 |

v4 is worse than v2 out of sample (P(v4 better) 0.00 time-ordered, 0.31 leave-one-day-out), so it stays off.

Blend weight w (market share), log-linear pool:

| agent | w=0 | w=0.5 | w=0.8 | w=0.9 | w=1 (market) | time-ordered choice |
|---|---|---|---|---|---|---|
| recorded (73 markets) | 0.7307 | 0.5314 | 0.4787 | 0.4693 | 0.4629 | 0.4905 |
| v2 calibrated (31) | 0.7106 | 0.5399 | 0.4861 | 0.4733 | 0.4625 | 0.5259 |

The market alone scored best; 0.9 is the largest weight that still lets the model move the number.

## Tests and smoke

- `test/regressions-46-50.test.ts`: explicit guards for #46 (keep-warm started by the server, /health, interval under 15 min), #47 (METAR chunk sizes, split on cap, `/signal` never sends an unchunked request), #48 (`/stats`, `/settlement/history` free and listed), #49 (newest window first, 2000-block Base windows, 8 s Base wait in `/verify`), #50 (Base logs read through a log-capable RPC, never `BASE_RPC_URL`).
- `src/smoke.ts`: accepts both the original and the snake_case MCP tool names, calls a free tool, and accepts Base next to Celo in paid 402s (same price and payTo; Celo must be offered). Passes against the live service before and after this branch.

---

# CHANGES: free usage stats + daily settlement archive (branch `free-usage-stats`)

## `GET /stats` (`src/usage.ts`)

- Counts requests per free route (`settlement`, `settlement/today`, `settlement/cities`, `settlement/history`, `weather`, `sample`), MCP calls by tool name (only names the server knows; others are `mcp:unknown_tool` / `mcp:other`), 429s per route, and distinct clients per UTC day. `/health`, `/stats`, pages and paid routes are not counted.
- Privacy: no IPs stored or logged; distinct clients via a daily in-memory salted hash set (salt never written), only the count kept.
- Persistence without a token on Render: the scoreboard job (step 5, `snapshotUsage`) reads `/stats` and merges its `live` block into `scoreboard/stats/usage.json` on `scoreboard-data` (`closed` = finished boots, `current` = latest boot by random `bootId`, replaced not added, so repeated reads never double-count). The service reads the file back on boot (`httpUsageLoader`, retried every 5 min) and shows saved + since-boot. Lost: requests between the last snapshot and a restart. Malformed files are never overwritten.
- Before this is deployed, the job's `/stats` read answers 404 and the step is skipped.

## `GET /settlement/history` + MCP `get_settlement_history` (`src/settlement-archive.ts`)

- Scoreboard job step 4: for every city and the market dates of today and the 6 days before, finds markets Polymarket has resolved and records each once: winner, the station max for the local day (same reading as `/settlement`), the bracket it falls in, agreement, data risk codes. Files: `scoreboard/settlement-history/<date>.json`, `cities/<slug>.json`, `index.json`.
- Not archived without a reading: a market whose observations are missing is retried while its local day started < 160 h ago, then left out. Hong Kong: winner only (`observed: null`).
- First local run against live data: 276 markets (Dec 9-15), 270 METAR markets all agreeing with Polymarket's winner, 0 disagreements.
- Reader: raw.githubusercontent.com, 10-minute cache; `?city=` accepts names, aliases and station ids.

## Docs and discovery

`/openapi.json` (`/stats`, `/settlement/history`, schemas `UsageStats`, `SettlementArchive`, `SettlementArchiveRecord`), `/llms.txt`, `/.well-known/x402` free resources, agent card endpoints, `GET /` routes, docs/FREE-ROUTES.md, docs/DEPLOY.md (snapshot before deploying), README.

## Tests

`test/usage.test.ts` (counter, hashing, caps, merge across boots, validation, loader, `/stats` counting through the app, snapshot -> restart -> totals), `test/settlement-archive.test.ts` (archive job with recorded gamma + METAR fixtures: agree/disagree, waiting, out of reach, void, HKO, no rewrites; reader; route; MCP tool).

---

# CHANGES: METAR 400-row cap (branch `fix/metar-row-cap`)

## Bug

aviationweather.gov `/api/data/metar` answers **at most 400 rows per request, newest first**. `/settlement/today` asked for 12 stations per request and `/signal` (and the scoreboard snapshot) for all 14 stations in one request, so the oldest reports of the local day were silently dropped: 12 stations x 24 h came back as exactly 400 rows, about 19 h per station. Measured live on 2026-12-15 ~11:30 UTC against one-station requests (which are never cut): **10 of 48 METAR markets in `/settlement/today` counted fewer reports** (Beijing 36 vs 39, Shanghai 36 vs 39, Wuhan 18 vs 20, ...) and **Wuhan's observed max was wrong** (0 °C instead of 1 °C). The recorded test fixture `metar-2026-12-15.json` is itself exactly 400 rows.

## Fix (`src/market.ts`, used by `src/settlement.ts` and `src/signal.ts`)

- `metarChunks(ids, hours)`: stations per request = floor(300 / (hours x 2.5)) (2.5 rows per station-hour covers half-hourly stations plus SPECIs), so 4 stations at 30 h, 1 at 168 h.
- `fetchMetarChunk`: an answer that still reaches 400 rows is split in half and asked again, down to one station; rows for stations not asked are dropped.
- `mapLimit`: at most 4 requests at a time.
- `/signal`: a failed chunk no longer drops every station; it fails only when every chunk failed (as before, a warning then says observations were unavailable).
- After the fix, the same live comparison: 48 of 48 identical to one-station requests.

Tests: chunk sizes, split-on-cap with a source that caps at 400 newest-first rows (no report lost, foreign rows dropped), and `settlementToday` against a capped dense source giving the same max as an uncapped one.
# CHANGES: keep-warm self-ping (branch `keep-warm-self-ping`)

- `src/keep-warm.ts`, started from `src/seller.ts`: the service GETs its own public `/health` every 10 minutes so the Render free instance does not sleep (cold starts were 5-9 s, up to 60 s). On only where `RENDER_EXTERNAL_URL` (set by Render) or `KEEP_WARM_URL` is set; `KEEP_WARM=off` disables, `KEEP_WARM_MINUTES` 1-14 (default 10). Timer is unref'd, pings never stack, failures are logged once per streak and never thrown.
- Why not only the GitHub Actions workflow: `keep-warm.yml` (every 10 minutes since PR #20) ran twice in two days according to the Actions API; GitHub delays or drops scheduled runs. It stays as a backup.
- Render free tier: 750 instance-hours a month per workspace; one always-on service is about 744. Documented in `docs/DEPLOY.md` and the README.
- Tests: `test/keep-warm.test.ts` (env parsing and clamping, interval, unref, logging, no stacking). Checked locally: the running seller pinged its own `/health` with `KEEP_WARM_URL=http://127.0.0.1:3999 KEEP_WARM_MINUTES=1`, and logged a failure for an unreachable URL.

---

# CHANGES: per-city station-bias allowlist + updated track record (branch `bias-cities`)

## Result: no default city list; bias stays off

Picking the cities where the rolling station bias helps, using the same 14 days it is scored on, is in-sample selection. Validated honestly with two folds (`npx tsx scripts/backtest-bias.ts --folds`): choose the cities where v2+bias beat v2 on one week, then score "bias only in those cities" on the other week against v2 alone. Same 193 markets, 2026-12-01..14, 14 cities, 4 snapshot times, walk-forward bias (14 days, shrink 7). Brier, lower is better; P = share of 2,000 paired bootstrap resamples over market-days in which the allowlist is better.

| select on | allowlist picked | test on | n | v2 | v2+bias (all cities) | allowlist | market | P(allowlist better) |
|---|---|---|---|---|---|---|---|---|
| Dec 1-7 | NYC, LA, SF, Denver, Tokyo | Dec 8-14 | 380 | 0.5529 | 0.5571 | **0.5509** | 0.4291 | 0.834 |
| Dec 8-14 | NYC, LA, Denver, Seattle, Toronto | Dec 1-7 | 392 | 0.5334 | 0.5392 | **0.5352** | 0.4183 | 0.264 |
| pooled out of sample | | both | 772 | 0.5430 | 0.5480 | 0.5429 | 0.4236 | 0.549 |

- One fold improves (not significantly), the other gets worse; pooled it is a wash (0.5430 -> 0.5429). The rule was "default on only if both out-of-sample folds improve", so **no default list ships** and the live model is unchanged.
- Only NYC, LA and Denver were picked in both folds; SF, Tokyo, Seattle and Toronto flipped between weeks (Tokyo, Seattle and Toronto made the test week worse). Two weeks is too little to pick cities.

## `SIGNAL_BIAS_CITIES` (`src/signal.ts`)

- With `SIGNAL_BIAS=station`, the bias applies only to the cities listed, e.g. `SIGNAL_BIAS_CITIES=LA,SF,Denver,NYC`; every other city (London, ...) stays uncorrected. `*` or `all` = every city.
- Names match the model's city keys ignoring case, whitespace, hyphens and underscores; also the Polymarket slug, the station ICAO and full names (`Los Angeles`, `san-francisco`, `New York`, `KLAX`).
- Unknown names are skipped with a console warning, never a crash. Unset, empty or no known city = no city: the bias is not applied, the model id has no `+stationbias`, and a warning says so. (Before this change `SIGNAL_BIAS=station` alone meant every city; that now needs `SIGNAL_BIAS_CITIES=*`. Neither variable is set in production.)
- The model id records the list, e.g. `station-blend-gauss-v2+stationbias[LA,SF,Denver,NYC]`, and so does the method text.
- Tests (`test/station-bias.test.ts`): alias and case/whitespace matching against every model city key, warnings for unknown names, empty/unset = none, and an end-to-end London signal that is identical to v2 when London is not listed and changes when it is.

## Track record (`MODEL_TRACK_RECORD` in `src/signal.ts`, README)

`model_track_record` in the paid `/signal/weather-markets` and `/signal/<marketId>` responses was the old 2026-12-01..12 figure (model 0.605, market 0.477). It is now the walk-forward backtest of the live model: station-blend-gauss-v2 Brier 0.5430 vs market 0.4236, 772 cases (193 markets x 4 snapshot times, 14 cities, 2026-12-01..14), with `kind: "backtest"`, `lower_is_better: true`, `better: "market"`, the snapshot times, the method, and a note that the market scored better and it is not a trading signal. Free routes (`/`, `/llms.txt`, `/openapi.json`, `/.well-known/*`) never carried the numbers.

---

# CHANGES: rolling per-station bias, behind a flag (branch `station-bias`)

## Result: off by default

A rolling per-station bias correction was built and backtested walk-forward on held-out days. It made Brier **worse**, so it ships behind `SIGNAL_BIAS=station` and is **off by default**. Nothing changes in the live model unless that variable is set.

## What it is (`src/station-bias.ts`)

- For each settlement station, forecast source and lead (0, 1): residual = forecast daily max - calibrated bias (`data/calibration.json`) - observed METAR max, in C, clipped to +-8.
- Bias = sum of the last 14 local days' residuals / (n + 7), so a few days barely move it. The model subtracts it where it already removes the calibrated bias (v2 full day and same day, v3 same day).
- `scripts/station-bias.ts [asOf]` writes `data/station-bias.json` from the same offline archive as the calibration (Open-Meteo previous-runs as a stand-in for MET Norway/NWS, IEM METAR). A table as of 2026-12-15 is committed. It is only read when the flag is on, and it does not refresh itself.
- With the flag on, the model id gets `+stationbias` (for example `station-blend-gauss-v2+stationbias`), so scoreboard rows show which model made them.

## Backtest (`scripts/backtest-bias.ts`)

- Same 193 resolved Polymarket markets, 2026-12-01..14, 14 settlement cities, each market's own ladder and hourly prices, at 4 snapshot times (772 cases). This is the same set as `scripts/backtest.ts --markets`.
- No lookahead: at each snapshot the bias uses only the station's local days before the snapshot's own local date. The calibration window ends 2026-11-30.
- Brier (lower is better). P = share of 2,000 paired bootstrap resamples over market-days in which the bias version is better.

| snapshot | n | v2 | v2+bias | v3 | v3+bias | market | P(v2+bias better) | P(v3+bias better) |
|---|---|---|---|---|---|---|---|---|
| D-1 13:00 UTC | 193 | 0.7407 | 0.7413 | 0.7407 | 0.7413 | 0.5890 | 0.380 | 0.380 |
| D 13:00 UTC | 193 | 0.5407 | 0.5417 | 0.5519 | 0.5496 | 0.4257 | 0.412 | 0.706 |
| D 10:00 local | 193 | 0.6295 | 0.6361 | 0.6211 | 0.6269 | 0.4650 | 0.018 | 0.217 |
| D 14:00 local | 193 | 0.2611 | 0.2730 | 0.2772 | 0.2896 | 0.2147 | 0.000 | 0.000 |
| all | 772 | 0.5430 | 0.5480 | 0.5477 | 0.5518 | 0.4236 | 0.014 | 0.096 |

- Sensitivity check, a 7-day window with shrink 3: all 0.5430 -> 0.5525 (v2) and 0.5477 -> 0.5542 (v3). Also worse.
- By city (14 days, shrink 7, v2): better at LA (0.655 -> 0.631), SF, Denver and NYC; worse at London (0.424 -> 0.464), Miami, Chicago, Istanbul and the rest. The drift at LA is real (MET Norway residual about -2.1 C as of 2026-12-15), but a station-wide rolling mean adds more noise elsewhere than it removes there.
- The worst damage is on the same day (14:00 local), where v2's observation nudge already corrects the level. A correction limited to lead >= 1 would at best be neutral (D-1 0.7407 vs 0.7413).
- Caveat: the residuals come from proxy models (ECMWF IFS for MET Norway, NBM for the NWS official forecast), the same assumption the calibration makes.

---

# CHANGES: free Settlement Checker, any-city weather, Base ledger (branch `settlement-anycity`)

Adoption first: the new things are free (no x402), rate limited (30 requests a minute per client) and cached. Paid routes keep working as before; payment, x402 and commit internals are unchanged.

## Free Settlement Checker (`src/settlement.ts`, `src/settlement-stations.ts`)

- `GET /settlement/today`, `GET /settlement?city=&date=` (or `?market=<slug>`), `GET /settlement/cities`; MCP `get_settlement_status`, `list_temperature_markets`.
- Every active Polymarket "Highest temperature" market is discovered from the gamma API on each request (cached 3 min): 51 cities on 2026-12-15, 49 with a market for the current day (48 METAR stations + the Hong Kong Observatory). Jinan and Zhengzhou only have stale May 2026 markets (Weather Underground), listed and marked stale.
- Station and rules are read from each market's own resolution source and rules text. For all 138 METAR events open on 2026-12-15 the station in the rules text, the resolution source and the station table agree (test over the recorded gamma data).
- Per market: station, unit and rounding rules, observed max so far in the station's local day (time, precision, reports counted), hours left, dead brackets, the bracket holding the max, favourite and implied probabilities, last observation age, freshness, and risk codes (rounding edge, observation gaps, stale data, fallback source, HKO provisional/rounding not stated, station conflicts, favourite already ruled out, dead brackets still priced, awaiting resolution).
- METAR reading is shared: `routineReadings()` in `src/market.ts` now backs `/market-brief`, `/signal` and `/settlement`.
- Observations: aviationweather.gov (batched 12 stations per request, 5 min cache); Iowa Environmental Mesonet as a per-station fallback (max 3 per request); HKO open data for Hong Kong. No Open-Meteo.
- Validated: `scripts/validate-settlement.ts` matched Polymarket's resolved winner on **96 of 96** METAR markets for 2026-12-13 and 2026-12-14.
- Found and fixed while testing: local-day bounds were one minute late (binary search precision); they are now exact to the millisecond and DST-correct (23/25 h days tested).

## Free any-city weather (`src/geo.ts`, `src/weather.ts`)

- `GET /weather?city=` or `?lat=&lon=` (`&unit=C|F`); MCP `get_weather`. The paid `/briefing`, the paid MCP `get_weather_briefing` and `POST /minipay/briefing` now also accept any city.
- Offline place lookup from GeoNames cities5000 (64,773 places, CC BY 4.0) in `data/geonames-cities.tsv.gz` (1.4 MB, rebuilt by `scripts/build-geonames.py`): country and US-state qualifiers, common aliases, non-Latin names of 1M+ cities.
- MET Norway everywhere (identifying User-Agent, attribution), NWS first for °F places. Cached per ~1 km cell for 10 min (bounded, 3,000 entries), at most 4 fresh upstream fetches at a time.

## Quick wins

- `/ledger` now includes x402 sales and purchases in USDC on Base (eth_getLogs on a public Base RPC, 50,000-block windows, incremental), with `byNetwork` totals. `/status` adds the Base wallet's ETH and USDC balances. base.blockscout.com was not used: it answers with a bot challenge.
- Scoreboard: each resolved row shows the model that made its snapshot, and every model gets its own Brier row; the JSON gains `modelNote`. All 21 resolved markets so far were made by `station-blend-gauss-v1` (snapshots of 2026-12-13/14). `station-blend-gauss-v2` has been live on main since 2026-12-14 19:31 UTC, so the next daily snapshot (from 12:00 UTC) is v2's first.
- MiniPay used-payment list is written to local disk (`MINIPAY_REDEEMED_FILE`, default `.data/minipay-redeemed.json` in the working directory; `off` to disable). This survives a process restart, not a Render redeploy or a spin-down to a new instance.
- Plain, honest wording on every discovery surface (MCP tools, OpenAPI, 402 descriptions, agent card, llms.txt, landing page, registration file): "agent vs market" instead of "signal/edge", the fact that the market has scored better so far, and not-financial-advice.
- Smoke (`npm run deploy:verify`) checks the new free routes.

## Not done

- Rolling per-station bias correction: not built. It needs the real-market backtest (`scripts/backtest.ts --markets`), which downloads weeks of archived forecasts and price history and could not be run and validated on held-out days in this session. Nothing was enabled.
- The separate MiniPay app (`pedieth/weather-minipay`) still has its own 16-city list and its own MET Norway proxy. Its backend calls (`/briefing`, `/minipay/briefing`) will accept any city once this is deployed; the app itself was not changed.

---

# CHANGES: intraday model v3 (branch `intraday-model`)

## Summary

- Added `station-intraday-v3` (`src/model-v3.ts`) behind config. **The default is still `station-blend-gauss-v2`**, because the backtest shows v3 is not clearly better than v2.
- Added a backtest against real Polymarket markets: their own outcome ladders, hourly prices as of each snapshot, and the resolved winner (`scripts/backtest.ts --markets`).
- Added an optional market blend (`SIGNAL_MARKET_BLEND`). It lowers Brier a lot, but only because the market beats every model tested. Even the best blend does not clearly beat the market alone.

## What is wrong with the live scoreboard numbers

1. **The 21 resolved markets on `/scoreboard` were all scored with model v1, not v2.** Both snapshots on `scoreboard-data` (2026-12-13 and 2026-12-14) carry `"model": "station-blend-gauss-v1"`. v2 has not scored a resolved market yet. Replayed on those same 21 markets (Part A), v1 scores 0.613, v2 0.530, v3 0.523 and the market 0.346.
2. **v2 is calibrated but not sharp. That is a skill gap, not a calibration bug.** On 403 resolved markets (Nov 16 to Dec 14), the mean probability v2 gives the winner matches its expected value (Σp², the probability it expects to give the winner). D-1 13:00 UTC, Dec: 0.242 vs 0.224. Same day 10:00 local: 0.376 vs 0.382. So its sigma is about right for the forecasts it has. The market is just as calibrated (0.393 vs 0.376) and much sharper: it picks the winner as favourite 52% of the time at D-1, against 41% for v2. The market prices in better information than the two sources the signal may resell (MET Norway, and NWS for US stations).
3. **Checked and fine:** the settlement station (it matches each market's rules), °F/°C handling, the whole-degree half-up rounding from METAR T-group tenths (matches the rules text), the local calendar day, and bracket edges `[low-0.5, high+0.5)`. The IEM archive max agrees with Polymarket's winner on 396 of 403 markets.
4. **Per-station bias drifts.** At D-1 in December, v2 ran about one bracket too cold at LA (-1.3 outcome steps), Denver (-1.1) and Tokyo (-0.85). The Oct–Nov biases (for example LA MET Norway +1.23 °C) did not carry into December. A rolling bias refit from the `forecastSources` stored in snapshots is the most promising next step.
5. **v2's same-day nowcast is already close to optimal.** Regressing the rest-of-day error on the latest observation-minus-forecast gap gives slopes of 0.45–0.75 by local hour. v2's exp(-dt/4h) weights are 0.40–0.73, so they match.

## Model v3 (`station-intraday-v3`)

- Lead ≥ 1: identical to v2.
- On the market's day the final high is max(O, R):
  - O is the observed METAR max so far, as a hard floor in tenths of °C with the market's rounding. Outcomes entirely below O get 0.
  - R is the rest-of-day high. Its centre is v2's nudged forecast. Its bias and sigma come from a table by forecast source and 2-hour bucket of station local time (`data/intraday-calibration.json`). The table uses the median and 1.4826·MAD of the errors from 2026-11-01..30, sampled every 2 h across 14 stations with the archived run that was public at each moment (`scripts/calibrate-intraday.ts`).
  - This replaces v2's station full-day sigma × sqrt(hours left / 8) shrink.

## Backtest (out of sample: Dec 1–14; tuning set: Nov 16–30)

All figures are mean multi-category Brier, lower is better. n counts markets × snapshot time.

**Holdout, 2026-12-01..14** (193 markets, 14 cities)

| Snapshot | n | v2 | v3 | Market | v3+market w=0.5 | v3+market w=0.75 |
|---|---|---|---|---|---|---|
| D-1 13:00 UTC (scoreboard-like) | 193 | 0.7407 | 0.7407 | **0.5891** | 0.6338 | 0.6037 |
| D 13:00 UTC | 193 | 0.5407 | 0.5519 | **0.4258** | 0.4547 | 0.4318 |
| D 10:00 local | 193 | 0.6294 | 0.6211 | **0.4651** | 0.5088 | 0.4784 |
| D 14:00 local | 193 | 0.2611 | 0.2772 | 0.2149 | 0.2196 | **0.2107** |
| All | 772 | 0.5430 | 0.5477 | **0.4237** | 0.4542 | 0.4311 |

**Tuning set, 2026-11-16..30** (210 markets; inside v2's calibration window, so v2 is in-sample here)

| Snapshot | n | v2 | v3 | Market | v3+market w=0.75 |
|---|---|---|---|---|---|
| D-1 13:00 UTC | 210 | 0.7599 | 0.7599 | **0.6439** | 0.6531 |
| D 13:00 UTC | 210 | 0.5654 | 0.5540 | 0.4685 | **0.4679** |
| D 10:00 local | 210 | 0.6453 | 0.6243 | **0.5455** | 0.5458 |
| D 14:00 local | 210 | 0.3055 | 0.3102 | **0.2510** | 0.2516 |

**v3 minus v2**, with 95% CIs from a bootstrap that resamples whole days:

| Window | Snapshot | v3 − v2 | 95% CI |
|---|---|---|---|
| Dec | All | +0.005 | [-0.006, +0.016] |
| Dec | D 10:00 local | -0.008 | [-0.027, +0.011] |
| Dec | D 14:00 local | +0.016 | [-0.008, +0.038] |
| Nov | All | -0.007 | [-0.020, +0.006] |

Every interval includes zero, so there is no significant difference.

**Market blend.** A weight chosen on one half of the days and scored on the other comes out at w = 1 (the market alone) at almost every snapshot. v2+market at w=0.5 scores about the same as v3+market (Dec, all snapshots: 0.4515 vs 0.4542). So the blend's gain comes from the market, not from v3.

**Scoreboard replay** (the 21 resolved snapshot markets, inputs reconstructed): recorded v1 0.628, replayed v1 0.613, v2 0.530, v3 0.523, market 0.346.

**Sources:**
- Markets: gamma API events, and hourly prices from `data-api.polymarket.com/v2/prices-history`. A bucket's price is the price as of its timestamp, checked against `as_of`.
- Observations: Iowa Environmental Mesonet ASOS/METAR archive.
- Forecast proxies: Open-Meteo single-runs archive. ECMWF IFS 0.25 stands in for MET Norway (8 h lag) and NCEP NBM for the NWS (3 h lag). The NBM 2026-12-01T18 run is missing from the archive.

Reproduce with:

- `npx tsx scripts/backtest.ts --markets 2026-12-01 2026-12-14 --markets-only`
- `npx tsx scripts/calibrate-intraday.ts`

## Config

- `SIGNAL_MODEL=station-intraday-v3` selects v3. The default, or any other value, gives v2.
- `SIGNAL_MARKET_BLEND=<0..1>` sets the agent probability to (1-w)·model + w·market. The model id becomes `<model>+market<w>`. With no complete market price, the pure model is shown.
- Both settings apply to `/signal/*` and to the scoreboard job, which takes the variables from its environment (for example `env:` in `.github/workflows/scoreboard.yml`). With neither set, nothing changes.

## Scoreboard snapshot time: recommendation

- **Today the snapshot scores lead-1 forecasts.** It runs once a day from 12:00 UTC, and each market is snapshotted the day before its date (`maxDate` = tomorrow). That is where the model is weakest against the market: 0.74 vs 0.59.
- **No single UTC time is "same day" for every city.** At 13:00 UTC Tokyo is at 22:00 local while LA is at 05:00.
- **Recommended:** keep the D-1 snapshot as the headline (it is the honest forecasting test) and add a per-market snapshot at a fixed local time on the market's day, such as 10:00 local, scored on a separate row.
- **Expected outcome:** by 14:00 local the model is close to the market (0.26 vs 0.21), but the market still wins on average. Moving the snapshot would mostly show the observed max at work, not forecasting skill.

## Files

- `src/model-v3.ts` (new), `data/intraday-calibration.json` (new), `scripts/calibrate-intraday.ts` (new), `test/model-v3.test.ts` (new)
- `src/signal.ts`: `modelConfig` / `MODEL_CONFIG`; `signalForMarket` routes to v2 or v3 and applies the blend; `methodFor`
- `src/briefing.ts`: `localDate` caches one `Intl.DateTimeFormat` per time zone, a pure speed-up that makes the backtest about 20× faster
- `scripts/backtest.ts`: v3 column, Part C real-market backtest, `LAG_H` exported
- `scripts/history.ts`: `gammaEvent`, `priceHistory`
- Payment, x402 and commit code are untouched.
