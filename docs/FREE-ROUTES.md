# Free routes: Settlement Checker and any-city weather

Two free, rate-limited services that need no wallet, no account and no API key. They exist so that any agent can try the service and get real value before paying for anything.

Limits: 30 requests a minute per client across `/settlement*` and `/weather`, then `429` with `retry-after: 60`. Responses carry `cache-control` (60 s for settlement, 5 min for weather). Not financial advice. Not affiliated with Polymarket.

## Settlement Checker

Facts, not forecasts, about every Polymarket "Highest temperature in &lt;city&gt; on &lt;date&gt;" market: which station and rules it settles on, what the station has already observed in its local day, and what that rules out.

| Route | What it returns |
|---|---|
| `GET /settlement/today` | Every market whose date is today in its station's local time (49 on 2026-12-15) |
| `GET /settlement?city=London` | One market. `city` is the city as Polymarket names it, an alias (`NYC`, `LA`, `SF`, `new york`, `Seoul`), or the station id (`EGLC`). `&date=YYYY-MM-DD` picks another day (default: the station's local today; past days work while aviationweather.gov still has the reports, about 15 days) |
| `GET /settlement?market=<event slug>` | One market by its gamma event slug |
| `GET /settlement/cities` | Every city with an active market: station, unit, time zone, open dates, and `stale: true` for cities whose only open markets are old (Jinan and Zhengzhou, May 2026) |
| MCP `get_settlement_status` | The same; no `city` = all of today's markets |
| MCP `list_temperature_markets` | Same as `/settlement/cities` |

```sh
curl -s "https://x402-weather-agent.onrender.com/settlement/today" | jq '.markets[] | {city, max: .observed.maxMarketValue, unit: .settlement.unit, hoursLeft: .localDay.hoursLeft, fav: .favourite.label, dead: (.deadBrackets|length), risks: [.risks[].code]}'
curl -s "https://x402-weather-agent.onrender.com/settlement?city=NYC"
curl -s "https://x402-weather-agent.onrender.com/settlement?city=London&date=2026-12-14"
curl -s "https://x402-weather-agent.onrender.com/settlement/cities"
```

### Coverage

Markets are discovered on every request (cached 3 minutes) from the gamma API (`/events?tag_slug=weather&active=true&closed=false`, paged), so a city Polymarket adds is covered without a code change. On 2026-12-15 that was **51 cities with an open market, 49 of them with a market for the current day**:

- **48 settle on an airport METAR** (aviationweather.gov): Amsterdam EHAM, Ankara LTAC, Atlanta KATL, Austin KAUS, Beijing ZBAA, Buenos Aires SAEZ, Busan RKPK, Cape Town FACT, Chengdu ZUUU, Chicago KORD, Chongqing ZUCK, Dallas KDAL, Denver KDEN, Guangzhou ZGGG, Helsinki EFHK, Houston KHOU, Istanbul LTFM, Jeddah OEJN, Karachi OPKC, Kuala Lumpur WMKK, London EGLC, Los Angeles KLAX, Lucknow VILK, Madrid LEMD, Manila RPLL, Mexico City MMMX, Miami KMIA, Milan LIMC, Moscow UUWW, Munich EDDM, NYC KLGA, Panama City MPMG, Paris LFPB, Qingdao ZSQD, San Francisco KSFO, Sao Paulo SBGR, Seattle KSEA, Seoul RKSI (Incheon), Shanghai ZSPD, Shenzhen ZGSZ, Singapore WSSS, Taipei RCSS, Tel Aviv LLBG, Tokyo RJTT, Toronto CYYZ, Warsaw EPWA, Wellington NZWN, Wuhan ZHHH.
- **Hong Kong** settles on the Hong Kong Observatory's daily maximum, read here from HKO open data.
- **Jinan ZSJN and Zhengzhou ZHCC** only have old (May 2026) markets open, which settle on Weather Underground; they are listed but marked stale.

The station is always read from the market's own rules (the `ids=` of its aviationweather.gov resolution source); `src/settlement-stations.ts` only adds name, coordinates and time zone. For all 138 METAR events open on 2026-12-15, the station named in the rules text matched the resolution source and the station table (checked in `test/settlement.test.ts` against the recorded gamma data). A station not in the table still works: its position comes from the METAR rows and its time zone from the nearest GeoNames place. A rules text that names a different station than its source gets a `station_conflict` risk.

### Checked against Polymarket's own resolutions

`scripts/validate-settlement.ts` builds the report for every city on finished days and compares the bracket holding the observed max with the winner Polymarket resolved. On 2026-12-13 and 2026-12-14 it matched **96 of 96 METAR markets**. The two Hong Kong markets have no reading for past days (the HKO feed used is live-only), which the report says.

```sh
npx tsx scripts/validate-settlement.ts 2026-12-13 2026-12-14
```

### How the observed max is read (METAR markets)

Exactly as the rules text says:

- Only routine reports count; a report whose line begins with `SPECI` (or whose `metarType` is SPECI) is skipped.
- The hourly T-group remark (`T01720156` = 17.2 °C) is used when present, else the whole-degree body temperature (`17/13`).
- A report counts when its time, in the station's local time zone (daylight saving included), falls on the market date. Local days are computed per time zone, so they are 23 or 25 hours long on DST change days.
- °F markets convert the tenths-of-°C value with °F = °C × 9/5 + 32; then the value is rounded to a whole degree, `.5` rounding up (integer arithmetic on tenths, so 18.3 °C = 64.94 °F = 65 °F exactly as the rules' examples).
- The final value can only go up during the day, so every bracket entirely below the rounded max is `dead`. After the local day ends, every bracket except the one holding the max is `dead` (subject to corrections before resolution).

Hong Kong: the rules give the value to 0.1 °C and do not say how it maps to whole-degree brackets. `maxMarketValue` is the truncated whole degree, and a bracket is only `dead` when it is ruled out under both truncation and rounding.

### Response

`/settlement` returns `{ report, sources, disclaimer }`; `/settlement/today` returns `{ generatedAt, count, coverage, markets: [report...], skipped, sources, disclaimer }`. The full JSON Schema is `components.schemas.SettlementReport` in `/openapi.json`. A real NYC report from 2026-12-15 about 09:45 UTC, with the bracket list trimmed:

```json
{
  "marketId": "highest-temperature-in-nyc-on-december-15-2026",
  "city": "NYC",
  "date": "2026-12-15",
  "phase": "in_progress",
  "settlement": {
    "type": "metar",
    "station": { "id": "KLGA", "name": "New York/La Guardia Arpt", "lat": 40.77945, "lon": -73.88027, "timezone": "America/New_York", "timezoneSource": "station table" },
    "resolutionSource": "https://aviationweather.gov/api/data/metar?ids=KLGA&format=raw&date=2026-12-16T08:00:00Z&hours=30",
    "unit": "F",
    "rules": { "type": "metar", "unit": "F", "rounding": "Rounded to the nearest whole °F, a value ending in exactly .5 rounds up", "conversion": "°F = °C × 9/5 + 32 from the tenths-of-°C reading, then rounded", "roundingStated": true, "value": "..." }
  },
  "localDay": { "start": "2026-12-15T05:00:00.000Z", "end": "2026-12-16T05:00:00.000Z", "timezone": "America/New_York", "hoursLeft": 19.2 },
  "observed": {
    "maxCelsius": 16.7, "maxMarketValue": 62, "maxAt": "2026-12-15T05:51:00.000Z", "maxAtLocal": "2026-12-15T00:51",
    "maxPrecision": "tenths (T-group)", "reportsCounted": 4,
    "lastObservationAt": "2026-12-15T08:51:00.000Z", "lastObservationAgeMinutes": 54, "latestCelsius": 15.6,
    "source": "aviationweather.gov METAR for KLGA (routine reports, SPECI excluded)"
  },
  "brackets": [
    { "label": "60-61°F", "low": 60, "high": 61, "yesPrice": 0.0005, "impliedProbability": 0.0005, "status": "dead", "deadReason": "observed max so far already 62°F" },
    { "label": "62-63°F", "low": 62, "high": 63, "yesPrice": 0.55, "bestBid": 0.53, "bestAsk": 0.57, "impliedProbability": 0.5363, "status": "contains_observed_max" },
    { "label": "64-65°F", "low": 64, "high": 65, "yesPrice": 0.43, "bestBid": 0.41, "bestAsk": 0.45, "impliedProbability": 0.4193, "status": "alive" }
  ],
  "deadBrackets": ["55°F or below", "56-57°F", "58-59°F", "60-61°F"],
  "observedBracket": "62-63°F",
  "favourite": { "label": "62-63°F", "yesPrice": 0.55, "impliedProbability": 0.5363, "isDead": false },
  "freshness": { "generatedAt": "2026-12-15T09:45:00.000Z", "observationsFetchedAt": "2026-12-15T09:45:00.000Z", "lastObservationAgeMinutes": 54, "stale": false },
  "risks": [],
  "market": { "active": true, "closed": false, "volume": 17012.22, "liquidity": 30841.15 }
}
```

### Risk codes

| Code | Meaning |
|---|---|
| `rounding_edge` | The max is 0.1 °C from a rounding boundary: a correction down by 0.1 °C would change the counted whole degree |
| `whole_degree_reading` | °F market whose max so far came from a report without the tenths remark |
| `observation_gap` | More than 75 minutes between two routine reports today |
| `stale_observations` | The latest report is more than 75 minutes old (30 for HKO) while the day is in progress |
| `no_observations` | Nothing qualifying yet, or the source could not be read (the note says which) |
| `fallback_source` | aviationweather.gov did not answer for the station; the Iowa Environmental Mesonet archive (routine reports only) was used |
| `hko_provisional`, `rounding_unstated` | Hong Kong: live HKO reading vs the Daily Extract the market settles on; tenths-to-bracket mapping not stated |
| `wunderground_source` | Market settles on Weather Underground; the METAR max is only a proxy |
| `station_conflict`, `station_changed` | The rules text names another station than the source, or the station differs from earlier markets for the city |
| `awaiting_resolution`, `late_in_day`, `market_closed` | Day over and not yet resolved; under an hour left; market closed |
| `favourite_ruled_out`, `dead_bracket_priced` | The market's favourite, or a bracket trading at 2¢ or more, is already ruled out by the observations read here |
| `unknown_rules` | The rules could not be read |

### Sources, caching, failure handling

- Polymarket gamma API: market list 3 min, one event 3 min. Pages above 50 events are served gzip-only, which `fetch` handles.
- aviationweather.gov METAR JSON: 5 min cache, `hours` sized to the oldest local day asked for. The source answers at most 400 rows per request (newest first), so stations are chunked to stay under it (4 per request at 30 h, 1 at 168 h) and a chunk that still comes back with 400 rows is split again; at most 4 requests at a time.
- Iowa Environmental Mesonet: fallback per station, at most 3 per request (it rate-limits).
- Hong Kong Observatory `latest_since_midnight_maxmin.csv`: 5 min.
- Every upstream call has the service-wide 8 s timeout (`WEATHER_UPSTREAM_TIMEOUT_MS`). Concurrent identical requests share one upstream fetch, failed fetches are not cached, and `/settlement/today` is cached whole for 2 minutes. The seller warms the market list at start-up.
- No Open-Meteo anywhere in the service (CI guard).

## Settlement alerts

`GET /settlement/alerts?since=<ISO time>` (MCP `get_settlement_alerts`) lists what changed in today's markets (station-local today) since a time: the default is one hour ago, and older values are clamped to 36 hours. Stateless: the events are derived from the same cached reports as `/settlement/today`, each with the time it happened, and nothing is stored. Poll with `since` = the previous answer's `until`; ids are stable, so a repeated event can be dropped.

| type | at | meaning |
|---|---|---|
| `bracket_ruled_out` | first reading above the bracket | the observed max has passed the bracket |
| `favourite_ruled_out` | same | as above, for the market's current favourite |
| `rounding_edge` | when the max was observed | the max so far is 0.1 °C from a rounding boundary |
| `stale_observations` | last routine report + 75 min | no routine report for 75 minutes while the day is in progress |
| `no_observations` | local day start + 75 min | no qualifying reading yet |
| `late_in_day` | local day end - 1 h | less than an hour of the local day left |

Each dead bracket in `/settlement` and `/settlement/today` also carries `deadAt`, the time the observations first ruled it out. Free, 30 requests a minute per client, counted in `/stats` as `settlement/alerts`. Not financial advice.

## Settlement archive

`GET /settlement/history` is a public record of every resolved Polymarket highest-temperature market, written once per market after it resolves: the bracket Polymarket resolved (the official result), the station's max for that market's local day as read by this service (the same reading as `/settlement`: routine METARs at the resolution station, SPECI excluded, T-group tenths, the market's rounding), the bracket that max falls in, and whether the two agree.

| Route | What it returns |
|---|---|
| `GET /settlement/history` | Index: archived dates (count, agree, disagree, no reading) and cities |
| `GET /settlement/history?date=2026-12-14` | Every archived market of that date (the station's local date) |
| `GET /settlement/history?city=London` | Every archived market of that city, newest first (city name, alias or station id) |
| `GET /settlement/history?city=London&date=2026-12-14` | One market |
| MCP `get_settlement_history` | The same (`city`, `date`, both or neither) |

```sh
curl -s "https://x402-weather-agent.onrender.com/settlement/history" | jq '.dates[:7]'
curl -s "https://x402-weather-agent.onrender.com/settlement/history?city=NYC" | jq '.markets[] | {date, winner, max: .observed.maxMarketValue, agrees: .agreesWithWinner}'
```

A record (NYC, 2026-12-14, from the first local run):

```json
{
  "marketId": "highest-temperature-in-nyc-on-december-14-2026", "city": "NYC", "citySlug": "nyc", "date": "2026-12-14",
  "settlementType": "metar", "station": "KLGA", "unit": "F",
  "winner": "62-63°F", "resolution": "resolved",
  "observed": { "maxCelsius": 17.2, "maxMarketValue": 63, "maxAtLocal": "2026-12-14T10:51", "precision": "tenths (T-group)", "reportsCounted": 24, "source": "aviationweather.gov METAR for KLGA (routine reports, SPECI excluded)" },
  "observedBracket": "62-63°F", "agreesWithWinner": true, "risks": []
}
```

How it is kept: the scheduled scoreboard job (`.github/workflows/scoreboard.yml`, `src/scoreboard-job.ts` step 4) checks the market dates of today and the 6 days before for every city, asks gamma which are resolved, reads their observations, and commits `scoreboard/settlement-history/<date>.json`, `cities/<slug>.json` and `index.json` to the public [`scoreboard-data`](https://github.com/pedieth/x402-weather-agent/tree/scoreboard-data/scoreboard/settlement-history) branch with the workflow's own `GITHUB_TOKEN`. The web service only reads those files (raw.githubusercontent.com, cached 10 minutes). Records are never rewritten. A resolved market whose observations cannot be read yet is retried next run while its local day started less than 160 hours ago (the reach of one METAR request); after that it is left out rather than stored without a reading. Hong Kong settles on the Observatory's Daily Extract, which is not read here, so its records have the winner and `observed: null`.

First local run (2026-12-15 ~11:30 UTC, market dates Dec 9-15): 276 resolved markets archived. For all 270 METAR markets the bracket holding the station max equalled Polymarket's winner (0 disagreements); the 6 Hong Kong records have the winner only. 18 Dec 9 markets were already beyond the 160-hour reach and were left out.

## Usage stats

`GET /stats` counts requests per free route (`settlement`, `settlement/today`, `settlement/cities`, `settlement/history`, `weather`, `sample`), MCP calls by tool name (`mcp:get_settlement_status`, `mcp:get_weather`, ..., `mcp:initialize`, `mcp:tools/list`, `mcp:other`), 429 answers per route (`rateLimited`), and distinct clients per UTC day. `/health`, `/stats`, pages and paid routes are not counted.

- Privacy: no IP address is stored or logged. Distinct clients are counted with `sha256(salt + address)` truncated, in memory, with a fresh random salt each UTC day that is never written; at the end of the day the set is dropped and only its size kept. A client seen before and after a restart on the same day counts twice, so `uniqueClients` is approximate.
- Persistence: Render's disk is wiped on every deploy and restart, and the service holds no token. The scheduled scoreboard job (step 5) reads `GET /stats` and merges its `live` block into `scoreboard/stats/usage.json` on the `scoreboard-data` branch: finished boots are summed in `closed`, the latest boot (random `bootId`) sits in `current` and is replaced, not added, when read again, so repeated snapshots never double-count. On boot the service reads that file back and shows saved + since-boot totals. Requests made between the last snapshot and a restart are lost; `persistence.lastSnapshotAt` says when the last save was. Running the scoreboard workflow by hand (Actions → scoreboard → Run workflow) just before a deploy saves the counts first.
- The job runs on the scoreboard schedule (5 crons a day), but GitHub starts scheduled runs late or skips them, so snapshots can be hours apart.
- `since` is the first boot ever counted; `sinceBoot` is this process only; `days` is the last 30 UTC days; the answer is cached 30 seconds.

```sh
curl -s "https://x402-weather-agent.onrender.com/stats" | jq '{since, totals, persistence: .persistence.lastSnapshotAt, today: .days[0]}'
```

## Any-city weather

| Route | What it returns |
|---|---|
| `GET /weather?city=Lagos` | Two-day forecast for any place name. Narrow with a country or US state: `Paris,FR`, `Paris, Texas`, `Springfield,IL`. Non-Latin names of large cities work (`تهران`) |
| `GET /weather?lat=-33.92&lon=18.42` | The same for a point |
| `&unit=C` or `&unit=F` | Default: °F for US places (and a few others that use it), °C elsewhere |
| MCP `get_weather` | The same |
| `GET /briefing?city=<any city>` | The paid x402 route now takes any city too (same data, no free rate limit) |

```sh
curl -s "https://x402-weather-agent.onrender.com/weather?city=Lagos"
curl -s "https://x402-weather-agent.onrender.com/weather?city=Springfield,IL"
curl -s "https://x402-weather-agent.onrender.com/weather?lat=35.69&lon=51.39&unit=C"
```

The response is the briefing shape (`currentTemp`, `todayMax`, `todayMin`, `tomorrowMax`, `tomorrowMin`, `precipChance*` from NWS or `precipMm*` from MET Norway, `source`, `attribution`) plus `location` (`name`, `admin1`, `country`, `lat`, `lon`, `timezone`, `matchedBy`, and `alternatives` when other places share the name).

- Place lookup: GeoNames `cities5000` (every place with 5,000+ people, 64,773 rows, CC BY 4.0), bundled as `data/geonames-cities.tsv.gz` and rebuilt with `scripts/build-geonames.py`. No geocoding service is called.
- Forecast: MET Norway Locationforecast 2.0 with the service's identifying User-Agent (CC BY 4.0, attribution in every response); the US National Weather Service first for °F places, falling back to MET Norway.
- Caching: per ~1 km grid cell (2 decimals) and unit for 10 minutes, never across the place's local midnight, at most 3,000 entries. At most 4 fresh upstream fetches run at a time, so a burst of new places queues instead of hammering MET Norway.
