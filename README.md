# x402 Weather Agent

An agent that pays per request for weather data over [x402](https://x402.org) on Celo — and sells its briefing the same way.

Built for Celo's **Agents Open for Business** hackathon (Nov 20 – Dec 7, 2026), **Altana Smart Agentic Wallets** track.

## What it does

A real person (pedi) needs a daily weather briefing to trade Polymarket weather markets. This agent does that job end to end, paying its own way:

1. **Buys** forecast data per request over x402, from its own Altana smart wallet — under a session key with a spend cap, an allowlist, and an expiry granted by its owner. No keys, no subscriptions.
2. **Sells** the finished briefing per request over x402 ($0.01 USDC).
3. **Registers** itself on ERC-8004 so other agents can discover and rate it.
4. **Tags** every transaction it sends with an ERC-8021 attribution suffix.

## Stack

- Celo mainnet (Sepolia testnet first) · x402 v2 (`@x402/hono`, `@x402/fetch`, `@x402/evm`)
- Altana smart wallets (`@altananetwork/sdk` + `viem`)
- ERC-8004 identity registry · `@celo/attribution-tags`

## Status

Work in progress — testnet first, mainnet before the Dec 7 deadline.
