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

## Payments

Payments are made with the x402 protocol (or, from MiniPay, a plain transfer, see below) and settle onchain on Celo through the Celo x402 facilitator. There are no accounts, subscriptions or stored payment details. A settled payment is final.

## Failed calls and refunds

A payment is settled only after the briefing is ready. If the weather data cannot be fetched, the service answers HTTP 502 and does not settle the payment. If you paid for a call that did not return a 2xx response, open a GitHub issue with the transaction hash. If the payment settled and no briefing was delivered, it will be refunded manually to the paying address.

MiniPay payments at /minipay are plain transfers checked onchain, not x402 settlements, so they cannot wait for the briefing. If you paid from MiniPay and did not get a briefing, first retry from the page with the same transaction within 30 minutes. If that does not work, open a GitHub issue with the transaction hash and it will be refunded manually to the paying address.

## Data sources and licences

- US cities: US National Weather Service (api.weather.gov). Public domain.
- London, Toronto, Paris, Tokyo, Dubai and Istanbul, and a fallback for US cities: MET Norway Locationforecast 2.0 (api.met.no). Data from MET Norway, licensed under NLOD 2.0 and CC BY 4.0 (https://api.met.no/doc/License).
- Only sources whose terms allow commercial resale are used.

## No warranty

Forecasts are informational only. The service is provided as is, without any warranty of accuracy, completeness or availability. Do not use it for safety decisions; for weather warnings, follow your national weather service. The operator's liability for any call is limited to the amount paid for that call.

## Changes

These terms may change. The current version is published at `/terms` and in this file.
