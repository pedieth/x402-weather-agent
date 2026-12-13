# Terms of service and support

x402 Weather Agent. Last updated 2026-12-13. Also served at `GET /terms` on the live service.

## Operator

The x402 Weather Agent is operated by pedieth. Source code and documentation: https://github.com/pedieth/x402-weather-agent

## Support

Open an issue at https://github.com/pedieth/x402-weather-agent/issues. This is the only support channel.

## What you get per call

- One paid request to `GET /briefing?city=NAME` returns one JSON weather briefing for that city: current temperature, today's and tomorrow's high and low, and the chance of precipitation (US cities) or the forecast precipitation amount in mm (London, Toronto, Paris, Tokyo, Dubai and Istanbul), with the data source and any required attribution.
- The price is $0.01 in USDC or USDT on Celo mainnet, quoted in the HTTP 402 response before you pay.
- Unknown cities are rejected with a free HTTP 400 before any payment is requested.
- Forecasts may be served from a cache up to 10 minutes old.
- One paid request to `GET /market-brief?city=NAME` (or the `get_market_brief` MCP tool) returns one JSON brief for that city's Polymarket "Highest temperature" market of the current local day: the settlement station, the highest temperature observed there so far today in routine METAR reports, the forecast high at the station, the day's temperature brackets with their current prices, and which bracket each high falls in. The price is $0.03 in USDC or USDT on Celo mainnet. Cities without such a market are rejected with a free HTTP 400 before any payment is requested. Briefs may be served from a cache up to 2 minutes old. If one source is unavailable the brief is still delivered with that section empty and a warning; if both the market and the observations are unavailable the service answers HTTP 502 and does not settle the payment.
- The paid MCP tools `get_weather_briefing` ($0.01) and `get_market_brief` ($0.03) on `POST /mcp` return the same data as the HTTP endpoints, are paid with the x402 MCP transport, and are settled only when the tool succeeds.

## Market briefs are not financial advice

Market briefs are informational only and are not financial, investment or betting advice. Observations are provisional and can be corrected by their source; prices change continuously and may be stale by the time you read them. A market resolves on its own rules and resolution source, which the brief links; where the brief and the market's resolution differ, the market's rules govern. The x402 Weather Agent is not affiliated with Polymarket. Market data is read from Polymarket's public gamma API and is subject to Polymarket's terms of use (https://polymarket.com/tos); in line with those terms, market briefs may not be bought or used by capital market clients or market data distributors as defined there, nor resold to them. You are responsible for whether prediction markets are lawful where you are.

## Payments

Payments are made with the x402 protocol (or, from MiniPay, a plain transfer, see below) and settle onchain on Celo through the Celo x402 facilitator. There are no accounts, subscriptions or stored payment details. A settled payment is final.

## Failed calls and refunds

A payment is settled only after the briefing is ready. If the weather data cannot be fetched, the service answers HTTP 502 and does not settle the payment. If you paid for a call that did not return a 2xx response, open a GitHub issue with the transaction hash. If the payment settled and no briefing was delivered, it will be refunded manually to the paying address.

MiniPay payments at /minipay are plain transfers checked onchain, not x402 settlements, so they cannot wait for the briefing. If you paid from MiniPay and did not get a briefing, first retry from the page with the same transaction within 30 minutes. If that does not work, open a GitHub issue with the transaction hash and it will be refunded manually to the paying address.

## Data sources and licences

- US cities: US National Weather Service (api.weather.gov). Public domain.
- London, Toronto, Paris, Tokyo, Dubai and Istanbul, and a fallback for US cities: MET Norway Locationforecast 2.0 (api.met.no). Data from MET Norway, licensed under NLOD 2.0 and CC BY 4.0 (https://api.met.no/doc/License).
- Market briefs: observations from the NOAA Aviation Weather Center (aviationweather.gov), US government data in the public domain; market rules and prices from the Polymarket gamma API (see above); forecasts from the sources listed here.
- Only weather sources whose terms allow commercial resale are used.

## No warranty

Forecasts are informational only. The service is provided as is, without any warranty of accuracy, completeness or availability. Do not use it for safety decisions; for weather warnings, follow your national weather service. The operator's liability for any call is limited to the amount paid for that call.

## Changes

These terms may change. The current version is published at `/terms` and in this file.
