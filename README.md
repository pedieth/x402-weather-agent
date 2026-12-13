# scoreboard-data

Data for https://x402-weather-agent.onrender.com/scoreboard (Weather Agent vs Market).
Written only by `.github/workflows/scoreboard.yml` on `main`. Do not edit or force-push:
the history is the audit trail for when each snapshot was taken.

- `scoreboard/snapshots/<UTC day>.json`: one snapshot per day, server time (`takenAt`), with a sha256 of the canonical predictions
- `scoreboard/resolutions.json`: Polymarket resolutions
- `scoreboard/scoreboard.json`: what /scoreboard serves

Not financial advice. Not affiliated with Polymarket.
