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
