# Deploying x402-weather-agent (Render)

Live: https://x402-weather-agent.onrender.com · Render service `srv-dc5erjec6qcc738qtmfg` (free tier, `npm start` = `tsx src/seller.ts`, health check `/health`).

Auto-deploy is **off**: merging to `main` does not change production. A deploy is a manual click in the Render dashboard, so the gate below is a checklist plus two npm scripts.

## Before deploying (refuse if any step fails)

1. The commit is on `main`, merged by a PR whose `ci` checks passed (build, tests, `npm audit`, gitleaks). Do not deploy a branch.
2. Locally, on that exact commit (clean tree):
   ```sh
   git checkout main && git pull && git status --porcelain   # must print nothing
   npm ci && npm run deploy:check                            # build + all tests + npm audit; must end "fail 0"
   ```
3. Note the **currently live deploy** in Render → service → *Deploys* (the top "Live" row: its deploy id `dep-…` and commit). That is your rollback target. Write it in the PR or release note.

## Deploy

Render dashboard → service → **Manual Deploy → Deploy latest commit** (or *Deploy a specific commit* with the commit you checked). Wait until the deploy shows **Live**.

## After deploying (smoke, then roll back on failure)

```sh
npm run deploy:verify      # = npm run smoke; read-only, never pays or signs
```
It checks `/health`, service info, the `/briefing`, `/market-brief`, `/signal/weather-markets` and `/signal/<id>` 402 challenges (USDC + USDT, $0.01 / $0.03 / $0.05 / $0.02, https resource, bazaar + builder code, signal disclaimers), `/scoreboard` JSON and HTML, free 400s for bad cities, MiniPay page and bogus-tx 404, the MCP tools, agent card and ERC-8004 registration file, `/status` session not expired, and that an already-paid `lastJob.at` is the payment time rather than the check time (PR #21). The first call may take up to ~60 s while the free instance wakes.

**If any check fails, roll back immediately:** Render → *Deploys* → the previous successful deploy (the one you noted) → **Rollback** → *Rollback to this deploy*. A dashboard rollback reuses the old build artifact and env vars and also turns auto-deploy off (it is already off here). Then run `npm run deploy:verify` again and open an issue with the failing check.

API alternative (needs a Render API key, which is not stored in this repo or its CI): `POST https://api.render.com/v1/services/srv-dc5erjec6qcc738qtmfg/rollback` with body `{"deployId":"dep-…"}`. See https://render.com/docs/rollbacks.

Optional env vars added with the free Settlement Checker (none is needed; the defaults work): `BASE_LEDGER_RPC_URL` (default `https://base-rpc.publicnode.com`), `BASE_LEDGER_FROM_BLOCK` (default `70650000`), `MINIPAY_REDEEMED_FILE` (default `.data/minipay-redeemed.json` in the working directory, `off` for memory only).

## Seller check before the daily purchase (optional)

Set `VET402_API_KEY` (secret, free key) and the daily job asks [vet402](https://vet402.com) once per purchase, just before paying, what it has on record for the seller URL on that network. `BLOCK` stops that purchase and the run is handled like any other failure on that network (logged, retried after 30 minutes). `ALLOW`, `WARN`, no record, an error or no answer within 5 seconds let the purchase go ahead. Unset, nothing is called and the job behaves as before.

## Daily purchase on Base (optional)

The daily job buys the current Celo block number from Chainstack Celo RPC on the buy gateway. The gateway's Celo route (`/chainstack/celo`) accepts Celo tokens only; the same product on Base is its Base-only alias `/chainstack-base/celo` ($0.01 in Base USDC, same payTo `0x20faAca5F980E29639A0FCC6dcA6988E18ed333B`). With Base buying on, the job makes **one purchase on each network per UTC day**: one on Celo (USDT, session key) and one on Base (USDC, buyer EOA), $0.01 each, so at most $0.02 a day. Each network is handled on its own: before paying, that chain is checked for a payment made today (on Base both the buyer and the agent wallet), so a restart or a retry never pays twice on the same network. A failure on one network does not stop the other; the run then counts as failed and retries after 30 minutes, and the retry skips the network already paid. A network that cannot pay (Base buying off, balance below $0.01) is skipped, not failed. A failed Base read fails Base for that run before any Base payment (never a blind payment). Base payments are capped at $0.01 each, Base USDC only, to the pinned payTo. `/status` `lastJob` keeps its single-purchase fields (`tx`, `block`, `network`, `amount`, `seller`, `delivery`, from the last successful purchase of the run) and adds `purchases`, one entry per network.

Why it needs a key: on Celo the wallet is an Altana smart account and the job pays with the scoped session key (onchain $0.10/day caps). On Base the wallet has no code and the Altana relay does not serve Base mainnet, so a session-key signature is not valid there. Base buying therefore uses a **dedicated low-balance buyer EOA**, never the wallet admin key:

- `AGENT_BASE_BUYER_PRIVATE_KEY` (secret): private key of a fresh EOA created only for this. Any valid key is accepted; its address is the Base buyer, the boot log names it, and `/ledger` counts its x402 purchases (field `baseBuyer`). Fund it with Base USDC only: at the $0.01 cap and one Base purchase per UTC day, **1 USDC covers about 100 days**; 0.50 USDC covers about 50. **No ETH is needed**: x402 EIP-3009 payments are gasless for the payer (the buyer only signs; the seller's facilitator submits and pays gas). Keep the balance low; that balance is the hard limit if the host key ever leaked, on top of the code caps ($0.01 per payment, Base USDC only, pinned payTo, one Base purchase per UTC day).
- Fallback, no new secret: when `AGENT_BASE_BUYER_PRIVATE_KEY` is unset, the job tries the key the Celo purchase already signs with, `AGENT_SESSION_PRIVATE_KEY`, but only if it derives to the agent wallet address `0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51`. Otherwise Base stays off and the boot log names the address that key signs for. The Altana session key is normally a separate scoped key, so with the usual setup the fallback finds a different address and the job stays Celo only, exactly as before.
- `AGENT_JOB_BASE=off`: turns Base buying off without removing the key.

The boot log shows `daily job: pays on Celo and Base, one purchase on each per UTC day (Base on, signs with <buyer address> via AGENT_BASE_BUYER_PRIVATE_KEY)` or `daily job: pays on Celo; Base off (<reason>)`.

## Keep-warm (free instance never sleeps)

`src/keep-warm.ts` makes the running service GET its own public `/health` every 10 minutes. Render sets `RENDER_EXTERNAL_URL` on every web service, so it is on after a deploy with no env change; outside Render (local runs, tests, CI) nothing is pinged. The request leaves the instance and comes back through Render's edge as inbound traffic, which is what resets Render's 15-minute idle timer. Env: `KEEP_WARM=off` disables it, `KEEP_WARM_MINUTES` (1-14, default 10), `KEEP_WARM_URL` overrides the URL. The log shows `keep-warm: pinging https://…/health every 10 min` at boot and one line when pings start failing or recover.

Cost: Render's free tier includes **750 instance-hours a month per workspace**. One always-on service uses about 744 hours in a 31-day month, so this fits only if it is the only free web service in the workspace that stays up. If more free services are added, set `KEEP_WARM=off` here (or on the others).

### Telegram alerts (optional, free)

`src/telegram.ts` posts high-signal settlement alerts to a Telegram channel and answers bot commands, inside the same service (no extra hosting). It is off unless both `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHANNEL` are set; the boot log then shows `telegram: on (channel @…)` or `telegram: off` (never the token).

1. Create a bot with @BotFather and copy its token. Create a public channel and add the bot as an admin allowed to post and pin.
2. On Render set `TELEGRAM_BOT_TOKEN` (secret) and `TELEGRAM_CHANNEL` (e.g. `@WeatherMarketAlerts`). Optional: `TELEGRAM_PUBLIC_LINK` (default `https://t.me/<channel>`), shown on the landing page, `/llms.txt` and the agent card.
3. Once, from a machine with those two variables set: `npm run telegram:welcome` posts and pins the channel introduction.

What the channel gets (checked every 5 minutes): important alerts go out on the check they are found, the market's favourite ruled out by the observed max, and "Day over" with the final observed max and its bracket about 15 minutes after a market's local day ends (markets ending together share one message). Minor alerts (other brackets ruled out, a max 0.1 °C from a rounding boundary, missing station reports) wait and go out together as one digest, at most every 30 minutes; one waiting alert goes out as a normal alert, and one that no longer holds by then is dropped. Every alert is posted at most once: the sent keys, the waiting digest and the markets awaiting their day-over post are saved to `.data/telegram-state.json` (like the MiniPay list; `TELEGRAM_STATE_FILE` sets the path, `off` keeps it in memory). Render's free tier keeps that file across a process restart but not a redeploy, so at boot alerts older than 15 minutes are also marked seen without posting. Bot commands (`/city`, `/cities`, `/help`) are unchanged.
4. Mini App (the "Open" button): in @BotFather, /mybots → the bot → Bot Settings → Configure Mini App → Main App, set `https://x402-weather-agent.onrender.com/app`. The page works in a normal browser too and needs no env.

Every 5 minutes it posts new events from the `/settlement/alerts` logic: favourite and bracket ruled out (brackets of one market grouped), rounding edge, and stale or missing reports only with more than 3 hours of the local day left (never `late_in_day`). Dedupe by event id for 48 hours; at boot, events older than 15 minutes are not posted. More than 5 alerts in one tick go out as one digest; at most 20 messages an hour; Telegram 429 answers are respected. Bot commands (long polling, so no webhook must be set on the bot): `/start`, `/help`, `/city <name>`, `/cities`, 10 a minute per chat. `/stats` gains a `telegram` block (posts, commands, failures) when it is on.

Check after a deploy: leave the service alone for 20+ minutes, then `curl -w '%{time_total}\n' -o /dev/null -s https://x402-weather-agent.onrender.com/health` should answer in well under a second (a cold start takes 5-60 s). `.github/workflows/keep-warm.yml` is a backup only: GitHub ran its every-10-minutes schedule twice in two days (Dec 2026).

Never change Render env vars as part of a code deploy. The session key (`AGENT_SESSION_PRIVATE_KEY`, `AGENT_SESSION_EXPIRY`) is renewed separately with `src/grant-session.ts`.

## Scoreboard data (no deploy involved)

`/scoreboard` reads `scoreboard/scoreboard.json` from the `scoreboard-data` branch, which `.github/workflows/scoreboard.yml` updates with its own `GITHUB_TOKEN` (snapshots from 12:00 UTC once a day, resolutions every 6 hours). It needs no Render env var and no repository secret. If the board looks stale, check that workflow's runs; a deploy or rollback of the web service does not touch the data. Never force-push or rewrite `scoreboard-data`: its history is the audit trail for the snapshot times.

## Usage counts and the settlement archive (no deploy involved)

The same scoreboard job also writes `scoreboard/settlement-history/` (resolved markets, once each) `scoreboard/stats/usage.json` (it reads the live `GET /stats` and merges it; see docs/FREE-ROUTES.md) and `scoreboard/stats/daily-jobs.json` (it reads the live `GET /status` and keeps each UTC day's daily-job result with its delivery check and each chain's snapshot-commit result; a paid or committed result is never downgraded by a later boot's view; 120 days kept; `GET /status` links it as `history`). Counts made since the last snapshot are lost when the instance restarts, so **before a manual deploy, run the scoreboard workflow by hand** (Actions → scoreboard → Run workflow) and wait for its commit. After the deploy, `GET /stats` shows `persistence.loaded: true` once the new process has read the file back (it retries every 5 minutes if raw.githubusercontent.com does not answer).

## Continuous guards

- `ci.yml` on every push/PR: build, tests (including regression tests for every fix), `npm audit`, gitleaks secret scan over the full history.
- `codeql.yml`: CodeQL code scanning on push/PR and weekly.
- `smoke.yml`: the same read-only live smoke daily (06:17 UTC) and on demand.
- `.github/dependabot.yml`: weekly npm and GitHub Actions update PRs (they must pass `ci`; nothing auto-merges).
- All actions are pinned to full commit SHAs.

## Branch protection (not enabled yet)

Requiring `ci / build-test` and `ci / gitleaks` to pass before merging into `main` needs repo admin rights. The automation token used on 2026-12-13 got `403 Resource not accessible by personal access token` for both classic branch protection and rulesets, so it is not on. To enable by hand: Settings → Rules → Rulesets → New branch ruleset → target the default branch → *Require status checks to pass* → add `build-test` and `gitleaks` (and optionally `analyze` from CodeQL) → also tick *Require a pull request before merging*.
