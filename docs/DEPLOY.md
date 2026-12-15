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

Never change Render env vars as part of a code deploy. The session key (`AGENT_SESSION_PRIVATE_KEY`, `AGENT_SESSION_EXPIRY`) is renewed separately with `src/grant-session.ts`.

## Scoreboard data (no deploy involved)

`/scoreboard` reads `scoreboard/scoreboard.json` from the `scoreboard-data` branch, which `.github/workflows/scoreboard.yml` updates with its own `GITHUB_TOKEN` (snapshots from 12:00 UTC once a day, resolutions every 6 hours). It needs no Render env var and no repository secret. If the board looks stale, check that workflow's runs; a deploy or rollback of the web service does not touch the data. Never force-push or rewrite `scoreboard-data`: its history is the audit trail for the snapshot times.

## Continuous guards

- `ci.yml` on every push/PR: build, tests (including regression tests for every fix), `npm audit`, gitleaks secret scan over the full history.
- `codeql.yml`: CodeQL code scanning on push/PR and weekly.
- `smoke.yml`: the same read-only live smoke daily (06:17 UTC) and on demand.
- `.github/dependabot.yml`: weekly npm and GitHub Actions update PRs (they must pass `ci`; nothing auto-merges).
- All actions are pinned to full commit SHAs.

## Branch protection (not enabled yet)

Requiring `ci / build-test` and `ci / gitleaks` to pass before merging into `main` needs repo admin rights. The automation token used on 2026-12-13 got `403 Resource not accessible by personal access token` for both classic branch protection and rulesets, so it is not on. To enable by hand: Settings → Rules → Rulesets → New branch ruleset → target the default branch → *Require status checks to pass* → add `build-test` and `gitleaks` (and optionally `analyze` from CodeQL) → also tick *Require a pull request before merging*.
