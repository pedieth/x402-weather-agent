# Audit: x402-weather-agent (2026-12-13)

Repo: github.com/pedieth/x402-weather-agent (main @ 51a19b1). Live: https://x402-weather-agent.onrender.com
Fixes are on the local branch `audit-fixes` (6 commits on top of main). Nothing was pushed or deployed. Nothing was signed, sent or paid, and no keys were used.

## Results

- Baseline on main: `npm test` passes 81 of 81, `npm run build` passes.
- On `audit-fixes`: `npm test` passes **95 of 95** (14 new regression tests), `npm run build` (tsc over src and test) passes, `npm audit --omit=dev --audit-level=high` finds 0 vulnerabilities.
- Each new regression test was run against the old `src/` and failed there. Two exceptions: the README test was checked against the old README, and the "NWS daytime: highs from day periods" test guards against regressions and passes on both.

## 1. Live checks (read-only, nothing paid)

Run Sun 2026-12-13 at about 07:21 UTC (10:51 Tehran) from the sandbox. Roughly 0.5 s of each time is the network round trip.

| Route | Status | Total time |
|---|---|---|
| `GET /` | 200 JSON | 0.54 s |
| `GET /health` | 200 | 0.53 s |
| `GET /status` | 200 | 0.59 s |
| `GET /briefing?city=NYC` | **402** with a `PAYMENT-REQUIRED` header (as expected) | 0.53 s |
| `GET /briefing?city=Atlantis` | 400 before payment | 0.54 s |
| `GET /sample`, `/ledger`, `/.well-known/x402` | 200 | 0.53 to 0.67 s |

- **No cold start was seen.** The instance was already awake, because the daily job had run 9 minutes earlier. Render says a free service spins down after 15 idle minutes and takes "about one minute" to spin back up (https://render.com/docs/free). I did not measure a real cold start (see "Unverified").
- **`/status` session is correct.** It shows `expiry: 1797499508`, which is **Thu 2026-12-17 09:25:08 UTC** (12:55 Tehran), with `expired: false`. So the Render env already carries the renewal.
- **`/status` last job:** `2026-12-13`, `paid`, at 07:12 UTC (10:42 Tehran), tx `0x438b898b…09dc`, block 85245172, 16 cities.
  - It reports **delivery `failed`: "block 85245172 does not exist on Celo"**. That is wrong. Forno returns block 85245172 now, and the settlement tx itself is in block 85245171. See finding #2.
- **The job ran at 07:12 UTC, not just after 06:00.** This fits the instance being woken by the `live-smoke` GitHub cron (06:17 UTC, which GitHub often starts late) rather than by the job's own schedule. This is inferred; see finding #1.
- **Balances:** 0.5 CELO, 0.1172 USDT, 0 USDC. That is about 11 more days of $0.01 USDT purchases. Ledger: 9 purchases, 1 sale.

## 2. Findings and fixes

| # | Severity | Problem | Evidence | Fix (commit) | Guarding test |
|---|---|---|---|---|---|
| 1 | **High** | **The daily job only runs while the free instance is awake.** It is a `setInterval` inside the web process, and Render spins the service down after 15 idle minutes. So the 06:00 UTC run waits for some visitor or cron to wake it. The "retry after 30 minutes" also never fires once the instance has slept, which means the README's "a refill fixes the same day" does not hold. | `agent-job.ts` `startDailyJob` uses an in-process timer. Render docs: 15-minute spin-down. Today's run was at 07:12 UTC. | New `.github/workflows/wake.yml` calls `GET /health` (then `/status`) at 06:05, 06:40 and 07:15 UTC. A boot runs the job within 30 s and checks the chain first, so a wake never pays twice. Three short wakes use about 45 instance-minutes a day, well inside Render's 750 free hours per month. It is not a 24/7 keep-alive. (784e994) | `test/agent-status.test.ts`: "a wake schedule covers the daily job's first run and its 30-minute retries". It checks that the first wake is within 15 minutes of the job hour, the gaps are at least `RETRY_MS`, only free routes are hit, and there are at most 4 wakes. |
| 2 | **Medium** | **False "delivery failed" on the daily purchase.** The seller's RPC answered a block that Forno did not have yet, a race of about 1 block. A single read then recorded "does not exist". This corrupts `/status` and `/ledger` delivery results. | Live `/status` and `/ledger` above. Block 85245172 exists on Forno now. | `checkBlockNumberResponse` takes `retryDelaysMs`. `checkDelivery` looks a missing block up again after 2 s, 5 s and 10 s before failing. A block that never appears still fails. (1c9f822) | `test/delivery.test.ts`: "a block just ahead of our node is looked up again before failing" |
| 3 | **Medium** | **Session expiry is handled badly.** An expired session makes the job throw "session expired" and get status `failed`. It then retries every 30 minutes all day and still calls `ensureAgentUri(session)`, which tries an ERC-8004 read and possibly a write with the dead key. `/status` only shows a boolean, and the 60 s cache could still show `expired:false` for up to a minute after expiry. Nothing warned before expiry. | `runDailyJob` and `getAgentStatus` in main | (5420f6c) **Job:** an expired session, or one within 10 minutes of expiry, now gets new status `skipped` with a `reason` saying to renew the grant and `AGENT_SESSION_EXPIRY`. A skipped run makes no chain reads, does no signing, does not retry the same day and does not run the ERC-8004 step. **`/status`:** `session` adds `expiresAt` (ISO), `hoursLeft`, and a `warning` within 72 hours of expiry or after it, recomputed on every read rather than cached. **Landing page:** shows the warning and the skipped reason. Existing fields are unchanged. | `test/agent-status.test.ts`: "an expired session skips the daily job without any chain call or signing…" (asserts zero network calls) and "session info gives the expiry as ISO, hours left, and a warning…" |
| 4 | **Medium (wrong data)** | **NWS briefings after about 6 pm local report tonight's low as today's high.** Today's max/min was taken over all of today's NWS periods. In the evening only "Tonight" (`isDaytime:false`) is left, so `todayMax == todayMin ==` the overnight low. | Live NWS NYC forecast shows the period structure (Overnight/false, Sunday/true, Sunday Night/false…). `briefingFromNWS` in main. | When periods carry `isDaytime`, highs come from day periods and lows from night periods. With no day period left today, the high falls back to the remaining hourly temperatures for today, the same "rest of today" meaning MET Norway already has. Unlabelled periods keep the old behaviour. (4ae2add) | `test/agent-briefing.test.ts`: "NWS in the evening: tonight's low is not reported as today's high", plus "NWS daytime: highs from day periods, lows from night periods" |
| 5 | **Medium** | **Upstream calls had no timeouts.** No NWS or MET fetch had a deadline, so a stalled upstream held a paid request open indefinitely, and a stalled NWS never fell through to MET Norway. | `fetch(...)` with no `signal` in `briefing.ts` | Every upstream call goes through `get()` with `AbortSignal.timeout(8000)`, configurable by `WEATHER_UPSTREAM_TIMEOUT_MS`. A slow NWS now falls back to MET Norway. (4ae2add) | "a hung upstream times out: NWS stalls, MET Norway answers" and "a hung upstream with no fallback fails fast". On old src these hang the suite. |
| 6 | Low-Med (stale data) | **The 10-minute cache crossed local midnight.** A briefing cached at 23:55 was served at 00:05 with yesterday's "today" and "tomorrow". | `buildBriefing` cache check was time-only | A cache hit must also be on the same local date in that city. (4ae2add) | "the cache never serves yesterday's briefing after local midnight" (mocked clock, Tokyo) |
| 7 | Low-Med (stale data) | **A stale NWS forecast was used as-is.** NWS sometimes keeps serving a forecast that has not been updated for hours. | Forecast `properties.updateTime` was never read | A forecast with `updateTime` older than 12 h counts as unavailable and falls back to MET Norway (noted in `note`). (4ae2add) | "a stale NWS forecast falls back to MET Norway" and "a fresh NWS forecast (recent updateTime) is used" |
| 8 | Low (speed) | **NWS `/points` was fetched on every refresh.** The grid lookup is static, so each US briefing made 3 sequential upstream calls instead of 2. | `briefingFromNWS` | `/points` is cached per city for the life of the process, and dropped after an NWS failure. (4ae2add) | "NWS grid lookup (/points) is fetched once per city, not on every refresh" |
| 9 | Low (docs/legal) | **Docs were out of date or wrong.** README said the session expires 2026-12-12 (it was renewed). Live `/terms`, TERMS.md and DESIGN.md named only London and Toronto as MET Norway cities, so the CC BY attribution page missed Paris, Tokyo, Dubai and Istanbul. The sweep note claimed a fallback for non-US cities that does not exist. | README line 28, `src/terms.ts`, `docs/GITHUB-SWEEP-DEC13.md` | README now reads "renewed to expire Thu 2026-12-17 09:25 UTC (unix 1797499508)" and documents the wake schedule, expiry handling, timeouts and fallbacks. `/terms` builds the MET city list from `CITIES`, and `TERMS_UPDATED` is now 2026-12-13. The docs are corrected. (9c57d3b, cd41249) | `test/x402-payment.test.ts`: "GET /terms names every city served from MET Norway…" and "README session expiry date matches its unix timestamp" |

No feature was removed. Every response field that existed before is still there; the new fields are additions (`session.expiresAt`, `hoursLeft`, `warning`, job `status: "skipped"` and `reason`).

## 3. Reviewed and not changed (recommendations)

- **Open-Meteo fallback was deliberately not added.** Open-Meteo's free API is non-commercial, and the repo's own `test/data-sources.test.ts` bans it. The non-US cities therefore have one source (MET Norway). A MET outage returns `502`, and `@x402/hono` does not settle responses of 400 or above, so buyers are not charged.
  - Option for the owner: "stale-if-error", which serves the last good copy (same local day, under about 1 h old, flagged `stale:true`). I did not build it because it turns a free 502 into a paid stale answer.
- **"Never pay twice a day" logic is sound.** The check is chain-based (`paidToday` scans today's USDT Transfer logs to the seller before paying). A failed chain read fails the run without paying. A paid-but-errored run is caught on retry by the chain scan. The $0.10/day session cap bounds the worst case. Day boundaries use UTC consistently (job hour 06:00 UTC = 09:30 Tehran).
  - Minor: the scan window assumes about 1 block per second (true for Celo L2). If block time changed, the window could be off. Low risk, not changed.
- **Cold start.** Render's own spin-up (about 1 minute per Render docs) dominates. In-process boot to the first `/health`, measured locally: `tsx src/seller.ts` took about 3.2 to 4.0 s, versus about 2.2 to 2.5 s for the same code precompiled with `tsc` and run with `node`.
  - Optional saving of about 1 s per boot: add a build step (`tsc --outDir dist`) and start with `node dist/seller.js`. Not done, because it needs Render build and start command changes, which would be a deploy change.
  - A 24/7 keep-alive (pinging every 14 minutes) would use about 744 of the workspace's 750 free hours a month. Render suspends all free services once the hours run out, so I recommend the targeted wakes above instead.
- **Chain reads do not block the first load.** `/` and `/status` race status and ledger against a 4 s deadline, and `seller.ts` warms both caches at boot. No bug found.
- **`lastJob` lives in memory only.** After every restart or spin-down, `/status.lastJob` is `null` until the boot tick (about 30 s plus the chain scan), and then shows `already-paid` with no delivery result. Possible improvement: seed it from the ledger. Not changed.
- **MiniPay replay window across restarts** is a documented, accepted $0.01 risk. With free-tier spin-downs, restarts are frequent, so the window is real but small.
- **The test suite takes about 37 s.** This was the same before my changes (it comes from existing tests with real timers).

## 4. Unverified

- Real cold-start time on Render: the service was warm during the checks.
- That today's 07:12 UTC run was triggered by the smoke cron. This is inferred from timing; I did not read Render logs.
- That the deployed build equals `main`: the `/status` shape matches main's code. I did not see the deployed commit.
- Session expiry onchain: `/status` reads `AGENT_SESSION_EXPIRY` from env, not the account contract. The env value matches the renewal (Dec 17); I did not read the onchain grant.
- The NWS evening bug is shown by code logic against a fixture shaped like the live NWS response. I did not watch it live after 6 pm local time.
- `wake.yml` only runs once the branch is merged to the default branch, and GitHub may start scheduled runs late.

## Files changed on `audit-fixes`

`src/agent-job.ts`, `src/agent-session.ts`, `src/agent-status.ts`, `src/briefing.ts`, `src/delivery.ts`, `src/landing.ts`, `src/terms.ts`, `.github/workflows/wake.yml` (new), `README.md`, `docs/TERMS.md`, `docs/DESIGN.md`, `docs/GITHUB-SWEEP-DEC13.md`, `test/agent-briefing.test.ts`, `test/agent-status.test.ts`, `test/delivery.test.ts`, `test/x402-payment.test.ts`, `AUDIT.md` (this file, its own commit, which can be dropped).
