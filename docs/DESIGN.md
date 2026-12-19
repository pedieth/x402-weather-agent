# Design notes

Engineering decisions behind the agent, and the problems that shaped them.

## Wallet and session

- The agent's wallet is an Altana smart wallet (EIP-7702 delegated). The owner's admin key never signs payments. It grants the agent a session key with a contract allowlist, a daily spend cap per token ($0.10 USDC, $0.10 USDT, 0.1 CELO for gas), and an expiry. The grant is recorded onchain and can be revoked in one call.
- Payments are signed through the session (ERC-1271 nested signing). A raw ECDSA signature from the delegated admin key is rejected by the facilitator (`invalid_exact_evm_payload_signature`), so the session path is the only correct one.
- USDC and USDT are approved once as signature checkers for the session (`src/approve-checker.ts`), so each token's EIP-3009 flow accepts the session's signatures.
- `grantSession` is called with `register: false`. Registering the session key in the public KeyStore charges the KeyStore fee a second time and is not needed for the account-level authorization.

## Buying (agent as client)

- The agent holds USDT. The default `@x402/fetch` selector takes the first offer in a 402 without checking balance, which picks USDC on most sellers. `src/buy-usdt.ts` and the buyer client filter offers to USDT first and enforce a per-payment cap before signing.
- First paid purchase: Chainstack Celo RPC through the buy marketplace for $0.01 USDT ([tx](https://celoscan.io/tx/0xcbfc92f3b31a00fd4a280641402ccf48bcc15ebe963b3cf7cf101b2bd133918b)).

## Daily job (agent working for its user)

- `src/agent-job.ts` runs inside the hosted service. Once per UTC day, after `AGENT_JOB_HOUR`, the agent pays $0.01 USDT over x402 to Chainstack Celo RPC on the buy marketplace for the current block (and, with the Base buyer key set, makes the same $0.01 purchase on Base in USDC: one purchase on each network per UTC day), then builds the briefing for all sixteen cities.
- Before paying it scans the day's USDT transfers from its wallet to that seller (in 5,000-block windows, the public RPC limit). If one exists it records it and does not pay again, so a restart or redeploy cannot double-spend. It refuses any price above $0.02, and the session's onchain cap of $0.10 a day bounds the worst case.
- The server holds only the session key, which can do nothing outside the grant. The session's stored half (wallet, public key, permissions, expiry) contains no secret, so it is rebuilt from `AGENT_SESSION_PRIVATE_KEY` and `AGENT_SESSION_EXPIRY` (`src/agent-session.ts`).
- The same job keeps the ERC-8004 record's service endpoint on the live URL, through the session's ERC-8004 permission. It reads the record first and writes only when it differs.
- `GET /status` and the landing page show wallet balances and the identity owner read from Celo, the session's limits and expiry, and the last run.

## Ledger and reputation

- `GET /ledger` and the landing page show what the agent has earned and spent. x402 "exact" payments settle as EIP-3009 `transferWithAuthorization` calls, so a sale is a USDC or USDT transfer into the wallet made by that method and a purchase is one out of it. Relay fees, funding a test buyer and transfers to itself are not trade and are left out.
- The transfers come from the Celo Blockscout API, which returns the wallet's whole history in one request. Scanning logs over the public RPC would take hundreds of 5,000-block `getLogs` calls, too slow for a page view, and Render's disk does not survive a restart, so a local log would lose history. The result is cached for five minutes, a failed read serves the last good copy, and the page gives it four seconds before rendering without it.
- The status section reads the agent's summary from the official ERC-8004 Reputation Registry on Celo (`0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`, from erc-8004/erc-8004-contracts).
- The agent does not write feedback after its daily purchase. Its seller (the buy gateway's pay-to address) has no ERC-8004 identity, so there is no agent id to rate, and the session's call allowlist does not include the Reputation Registry. Widening it would mean a new grant from the owner's admin key for a write that has no target today.

## Selling (agent as server)

- Hono app with `@x402/hono`. The 402 offers USDC and, on mainnet, USDT, both with explicit asset addresses and EIP-712 domains (a bare `"$0.01"` price fails on Celo).
- The Celo x402 facilitator verifies and settles. It refuses payer equal to payTo, so the agent never buys from itself.
- `/` and `/health` are registered before the payment middleware and never call the facilitator.
- Behind a TLS proxy the app reports the public https URL as the x402 `resource`, from `X-Forwarded-Proto` and `X-Forwarded-Host`, with `PUBLIC_BASE_URL` as a fallback.
- `/terms` (terms of service, support and refunds) is free as well, with the same text in `docs/TERMS.md`.

## Data sources

- The briefing is sold, so upstream terms must allow commercial resale. The Open-Meteo free API is non-commercial, so it was replaced.
- US cities: US National Weather Service (`api.weather.gov`, public domain), points then forecast. Highs, lows and the chance of rain are taken per day from the forecast periods, grouped by the local date in each period's `startTime`; the current temperature comes from the hourly forecast when it is available.
- London, Toronto, Paris, Tokyo, Dubai and Istanbul, and the fallback for US cities when NWS fails: MET Norway Locationforecast 2.0 compact (`api.met.no`), NLOD 2.0 and CC BY 4.0. Hourly air temperatures are grouped by the city's local date using its IANA time zone, and converted to Fahrenheit for US cities. The compact product has no precipitation probability, so these briefings carry precipitation amounts in mm instead, plus the required attribution.
- Both upstreams get an identifying User-Agent with a contact URL, as MET Norway requires. Results are cached for 10 minutes per city.
- Only sources whose terms allow commercial resale are used; CI enforces this. `test/data-sources.test.ts` fails if any file under `src/` mentions Open-Meteo or a weather host outside the allowlist.

## MCP server

- `src/mcp.ts` lets an MCP client buy briefings without writing x402 code. It speaks JSON-RPC over stdio directly instead of pulling in an MCP SDK, which keeps the service's dependency tree and audit surface unchanged; it only needs `initialize`, `tools/list` and `tools/call`.
- It pays from the caller's own key, never the agent's. Before paying it reads the wallet's USDC and USDT balances and picks an offer it can cover, since the default x402 selector takes the first offer without a balance check. A per-call cap (default $0.01) is enforced before signing.
- It does not import `src/config.ts`, so it needs no seller settings and does not read a `.env` from wherever the client starts it.

## Identity and attribution

- ERC-8004 identity: agent ID 10170 on Celo mainnet, owned by the agent wallet. Registering is free apart from gas; the one-time cost at setup was the Porto KeyStore first-action fee (about 8.5 CELO).
- ERC-8021 attribution: Altana relay transactions and x402 settlements do not carry the tag bytes in their outer calldata. To make activity attributable, `src/tagged-ping.ts` sends a direct transaction with the tag appended, and `src/verify-tag.ts` checks it ([tagged tx](https://celoscan.io/tx/0x67cc686eed922428e382e1dcd32a7ef76374f0db062670765b1a0ef9ea59f1a4)).

## Scripts

| Script | Purpose |
|---|---|
| `src/setup.ts` | Create the smart wallet, register ERC-8004, grant the session |
| `src/grant-session.ts` | Grant a new session key and store it locally |
| `src/approve-checker.ts` | Approve USDC and USDT as session signature checkers |
| `src/seller.ts` | Run the paid briefing API |
| `src/buyer.ts` | Pay for a briefing as a third-party buyer |
| `src/buy-usdt.ts` | Agent buys a data route with its session, in USDT |
| `src/buyer-session.ts` | Generic session-signed x402 payer |
| `src/fund-buyer.ts` | Fund a test buyer from the agent wallet (relayed transfer) |
| `src/smoke.ts` | Check the live deployment without paying |
| `src/mcp.ts` | MCP server (stdio): free city list, paid briefing from the caller's own wallet |
| `src/tagged-ping.ts`, `src/verify-tag.ts` | Send and verify an ERC-8021 tagged transaction |
