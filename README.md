# x402 Weather Agent

<p align="center">
  <img src="assets/logo.png" alt="x402 Weather Agent" width="120">
</p>

An agent that pays per request for weather data over [x402](https://x402.org) on Celo - and sells its briefing the same way.

Built for Celo's Agents Open for Business hackathon (Nov 20 - Dec 7, 2026), Altana Smart Agentic Wallets track. Live on Celo mainnet.

Demo video: https://youtu.be/CAu6qM8U3js  
Live demo: https://x402-weather-agent.onrender.com

## What it does

I built it to get a daily weather briefing for Polymarket weather markets. The agent does that job end to end and pays its own way:

1. **Buys** forecast data per request over x402, from its own Altana smart wallet - under a session key with a spend cap, a contract allowlist, and an expiry granted by its owner. No keys, no subscriptions.
2. **Sells** the finished briefing per request over x402 ($0.01 USDC or USDT), with a free London sample at `/sample` so buyers can see the shape first.
3. **Registers** itself on ERC-8004 so other agents can discover and rate it, and publishes discovery files (x402 manifest, agent card, `llms.txt`, OpenAPI) plus a free MCP endpoint.
4. **Works every day on its own**: once a day the hosted service pays a third-party x402 seller $0.01 USDT for fresh Celo chain data and builds its user's sixteen-city briefing. It checks the chain first so it never pays twice in a day, checks what the seller delivered, and the session cap bounds it regardless. A failed run retries after 30 minutes, so a refill fixes the same day. The job runs inside the web process, so `.github/workflows/wake.yml` wakes the free Render instance at 06:05, 06:40 and 07:15 UTC to cover the first run and its retries. When the session key has expired (or is within 10 minutes of it) the job is skipped, not retried, and `/status` says so until the owner renews the grant.
5. **Tags** its direct transactions with an ERC-8021 attribution suffix ([tagged tx](https://celoscan.io/tx/0x67cc686eed922428e382e1dcd32a7ef76374f0db062670765b1a0ef9ea59f1a4)). Relay transactions and x402 settlements cannot carry the tag yet; see [design notes](docs/DESIGN.md).

## Live on mainnet

- Agent wallet (Altana smart wallet): [`0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51`](https://celoscan.io/address/0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51)
- ERC-8004 agent ID: 10170 - [registration tx](https://celoscan.io/tx/0x8ea7d2dee86cecae4f861fb7c594e2e78f32e988dc1a04e63bc44573d4fd49d7)
- Session: granted to a saved session key, renewed to expire Sat 2027-03-13 08:15 UTC (unix 1804925716); spend caps $0.10/day USDC + $0.10/day USDT, 0.1 CELO/day gas.
- Attribution tag: `celo_94e8e232cbb1`
- Ledger: the landing page and [`/ledger`](https://x402-weather-agent.onrender.com/ledger) list every x402 and MiniPay payment in and out of the wallet, with totals.
- Delivery checks: after each x402 purchase the agent checks what it got back before using it: the daily block number must be a valid JSON-RPC answer for a block that exists on Celo and is less than 3 hours old. The result shows on each purchase in `/ledger` (`delivery: ok`, `failed` with a reason, or `unchecked`) and as counts on `/status`. Results are kept in memory, so purchases from before a restart show as `unchecked`. There is no escrow or automatic refund; this only records whether the seller delivered.

### Verified on mainnet (both sides, Nov 28 2026)

- Buy: the agent paid $0.01 USDT to [buy](https://usebuy.ai) for Chainstack Celo RPC data via its session - [settlement tx](https://celoscan.io/tx/0xcbfc92f3b31a00fd4a280641402ccf48bcc15ebe963b3cf7cf101b2bd133918b) (block 83971791), real RPC result returned.
- Sell: the seller sold a real NYC briefing for $0.01 USDT to a third-party buyer - [settlement tx](https://celoscan.io/tx/0x9a62bc14293a10b8cd84cfd5623feca76534ebc073031f9f944b12223336aa51) (block 83972164).

## Use it from an MCP client

`src/mcp.ts` is a small MCP server (stdio) for Claude Desktop, Cursor or any MCP client. It has two tools:

- `list_cities` - free: cities, price, network and pay-to address.
- `get_weather_briefing` - buys one briefing for $0.01 over x402 from the live service and returns it with the settlement tx. It pays from your own wallet (`BUYER_PRIVATE_KEY`, holding USDC or USDT on Celo), picks the token the wallet can cover, and refuses any price above `MAX_PAYMENT_USD` (default 0.01). The key only signs the payment locally. After paying, the tool checks the briefing (expected fields, the city asked for, generated in the last 3 hours) and returns the result as `delivery`; a failed check is returned as a tool error with the payment details, so the model does not rely on it.

```bash
git clone https://github.com/pedieth/x402-weather-agent && cd x402-weather-agent && npm install
```

Claude Desktop (`claude_desktop_config.json`), with the path to your clone:

```json
{
  "mcpServers": {
    "x402-weather": {
      "command": "/path/to/x402-weather-agent/node_modules/.bin/tsx",
      "args": ["/path/to/x402-weather-agent/src/mcp.ts"],
      "env": { "BUYER_PRIVATE_KEY": "0x..." }
    }
  }
}
```

Use a separate wallet with a small balance for this. Without `BUYER_PRIVATE_KEY` the server still starts and `list_cities` works. `WEATHER_AGENT_URL` points it at another deployment.

## Pay from MiniPay

[MiniPay](https://minipay.to) cannot sign the EIP-3009 authorization that x402 uses, so it gets its own page: [/minipay](https://x402-weather-agent.onrender.com/minipay). Open it inside MiniPay, pick a city and pay. The page sends a plain $0.01 USDT (or USDC) transfer to the agent wallet, then posts the transaction hash to `POST /minipay/briefing`, which checks it on Celo and returns the briefing.

A transfer unlocks one briefing if it is a successful direct `transfer` of at least $0.01 to the agent wallet, mined in the last 30 minutes, and not used before. Receipts are read from Forno with the Celo Blockscout API as a fallback. Used hashes are kept in memory, so a restart inside the 30-minute window could let one hash be used twice; at $0.01 that is accepted. MiniPay sales show in the ledger as "MiniPay transfer".

## Where agents can find it

- [agent402.tools](https://agent402.tools/celo): listed on the Celo x402 index, crawled from `/.well-known/x402`.
- ERC-8004: agent id 10170 on Celo mainnet, pointing at the live endpoint.
- On the service itself: `/.well-known/agent-card.json`, `/llms.txt`, `/openapi.json`, a free MCP endpoint at `POST /mcp`, and a free sample briefing at `/sample`.

## Public endpoints (for agents)

Base URL: https://x402-weather-agent.onrender.com (Celo mainnet, `eip155:42220`).

> Hosted on Render's free tier: after ~15 min idle the instance sleeps and the first request takes about 30-60 s while it wakes. Use a client timeout of at least 90 s for the first call; after that responses take well under a second.

| Route | Payment | What it returns |
|---|---|---|
| `GET /` | free | Landing page in a browser; JSON service info (network, price, `payTo`, routes, cities) for agents and curl. `?format=json` forces JSON |
| `GET /health` | free | `{"ok":true,...}` liveness probe, no upstream calls |
| `GET /sample` | free | Sample London briefing, same JSON shape as the paid briefing |
| `GET /terms` | free | Terms of service, support and refunds (HTML) |
| `GET /status` | free | Wallet balances, ERC-8004 identity and reputation, session limits and expiry (`expiresAt`, `hoursLeft`, and a `warning` within 72 hours of expiry or after it) and the last daily job (including its delivery check, after a failure the next retry time, and after a skip the reason), read from Celo (cached 60 s; session expiry is recomputed on every read) |
| `GET /ledger` | free | Every x402 and MiniPay sale and purchase the agent has made, with Celoscan tx hashes, delivery check results and totals received, spent and net, read from Celo token transfers (cached 5 min) |
| `GET /minipay` | $0.01 transfer | Page for the MiniPay wallet: pays with a plain USDT or USDC transfer instead of x402 (see [Pay from MiniPay](#pay-from-minipay)) |
| `POST /minipay/briefing` | free to call | Body `{"tx":"0x...","city":"NYC"}`. Checks the transfer onchain and returns the briefing, once per transaction. `404` if the transaction is not found, `402` if it is not a valid payment, `409` if already used, `410` if older than 30 minutes |
| `GET /.well-known/x402` | free | x402 discovery manifest for crawlers and indexes: the `/briefing` resource with the same `accepts` its 402 returns |
| `GET /.well-known/agent-card.json` | free | A2A-style agent card |
| `GET /llms.txt` | free | Agent-readable service summary |
| `GET /openapi.json` | free | OpenAPI schema |
| `POST /mcp` | free | MCP JSON-RPC endpoint with free tools (list-cities, sample-briefing, payment-info); the paid briefing itself is bought over x402 or through the stdio MCP server above |
| `GET /briefing?city=NYC` | x402, $0.01 (USDC `0xcebA9300f2b948710d2653dD7B07f33A8B32118C` or USDT `0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e`, scheme `exact`, EIP-3009) | JSON weather briefing for one city: current temperature, today's and tomorrow's high and low, chance of rain. Unknown cities get a free `400` before any payment is asked; a bare `/briefing` with no city returns the normal `402`, so crawlers can read the price. The 402 also carries the x402 Bazaar discovery extension (input and output schema) |

Cities (16, case-insensitive): `NYC, Chicago, Miami, Houston, LA, Boston, SF, Denver, Seattle, Atlanta, London, Toronto, Paris, Tokyo, Dubai, Istanbul`. US cities are in Fahrenheit; London, Toronto, Paris, Tokyo, Dubai and Istanbul are in Celsius. Forecasts are cached for 10 minutes, and never across the city's local midnight. Each upstream call times out after 8 seconds; an NWS forecast that is slow, failing or not updated for 12 hours falls back to MET Norway. The other cities have no second source (Open-Meteo's free API is non-commercial, so it is not used), so a MET Norway outage returns `502`, which is never settled.

Data sources: US cities come from the US National Weather Service (`api.weather.gov`, public domain), with MET Norway as a fallback. The other cities come from MET Norway Locationforecast 2.0 (`api.met.no`); data from MET Norway, licensed under [NLOD 2.0 and CC BY 4.0](https://api.met.no/doc/License), and those briefings carry an `attribution` field. MET Norway gives precipitation amounts (`precipMmToday`, `precipMmTomorrow`) rather than a chance of rain, so `precipChanceToday` and `precipChanceTomorrow` are only set for NWS data. Only sources whose terms allow commercial resale are used; CI enforces this.

Terms and support: `GET /terms` on the live service and [`docs/TERMS.md`](docs/TERMS.md). Support is through [GitHub issues](https://github.com/pedieth/x402-weather-agent/issues). Payments go to the agent wallet `0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51`; the Celo x402 facilitator (`https://api.x402.celo.org`) verifies and settles.

### How an agent buys a briefing

1. `GET /briefing?city=NYC` -> `402 Payment Required`. The base64 JSON in the `PAYMENT-REQUIRED` header lists the `accepts` options (network, asset, `amount: "10000"` = $0.01 at 6 decimals, `payTo`, EIP-712 domain in `extra`).
2. Sign an EIP-3009 `TransferWithAuthorization` for one option and retry the same URL with the `PAYMENT-SIGNATURE` header (any x402 v2 client does this for you).
3. -> `200` with the briefing JSON and a base64 `PAYMENT-RESPONSE` header carrying the settlement tx hash.

```bash
# free
curl --max-time 90 https://x402-weather-agent.onrender.com/health
# see the payment requirements
curl -si --max-time 90 "https://x402-weather-agent.onrender.com/briefing?city=NYC" | grep -i payment-required
# pay and fetch with the bundled x402 client (needs a funded BUYER_PRIVATE_KEY in .env)
X402_NETWORK=mainnet npx tsx src/buyer.ts "https://x402-weather-agent.onrender.com/briefing?city=NYC"
```

```ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
const client = new x402Client().register("eip155:*", new ExactEvmScheme(account));
const res = await wrapFetchWithPayment(fetch, client)("https://x402-weather-agent.onrender.com/briefing?city=NYC");
```

Hosting notes: start command `npm start` (= `tsx src/seller.ts`); the server binds `0.0.0.0` and `process.env.PORT`; health check path `/health`. Env: `X402_NETWORK=mainnet`, `SELLER_PAY_TO`, `X402_API_KEY`. Optional, for the daily job: `AGENT_SESSION_PRIVATE_KEY` (the session key only, never the admin key) and `AGENT_SESSION_EXPIRY` (unix seconds); `AGENT_JOB_HOUR` (UTC, default 6) and `AGENT_JOB=off` to disable. Behind a proxy the `resource` URL in the 402 response is built from `X-Forwarded-Proto` / `X-Forwarded-Host`; set `PUBLIC_BASE_URL` (for example `https://x402-weather-agent.onrender.com`) if your proxy does not send them.

## Tests

```bash
npm test        # offline: no secrets, no RPC, facilitator and weather APIs mocked
npm run build   # tsc --noEmit over src/ and test/
```

- `test/x402-payment.test.ts` - full x402 loop in-process: free routes answer without the facilitator, `402` challenge (USDC + USDT), the buyer signs a real EIP-3009 authorization that the mock facilitator recovers with EIP-712, verify -> settle -> `200` + `PAYMENT-RESPONSE`; rejected payments are not served or settled; unknown cities get a 400 before any 402; a bare `/briefing` returns 402 with the Bazaar extension; `/.well-known/x402` is free and its accepts match the 402; `/sample` is free and returns the London sample; an upstream failure returns 502 and is not settled; `/` serves HTML to browsers and JSON to agents; `/terms` is free; buyer spend caps refuse over-priced options.
- `test/agent-briefing.test.ts` - the agent's briefing builder: NWS for US cities with chance of rain and days grouped by the city's local date, all 16 cities covered, MET Norway in Celsius for London, Toronto, Paris, Tokyo, Dubai and Istanbul with attribution, MET Norway fallback for US cities converted to Fahrenheit, identifying User-Agent, cache, error paths; NWS highs from day periods and lows from night periods (tonight's low is never today's high), stale NWS forecast falls back, hung upstreams time out, no cached briefing across local midnight, NWS grid lookup cached.
- `test/data-sources.test.ts` - regression guard: fails if any file under `src/` uses Open-Meteo or a weather host outside the allowlist (`api.weather.gov`, `api.met.no`).
- `test/sepolia.test.ts` - default testnet config offers USDC only.
- `test/public-url.test.ts` - https `resource` URL behind a proxy.
- `test/agent-status.test.ts` - session rebuilt from env, status page and `/status`, a slow chain read never blocks the page, an expired session skips the daily job with no chain call or signing, expiry warning, wake schedule covers the job and its retries.
- `test/mcp.test.ts` - MCP handshake and tools, a paid call settles in the token the wallet holds, no wallet, unknown city or a price above the cap signs nothing, the stdio server keeps logs off stdout.
- `test/discovery.test.ts` - agent card, `llms.txt`, OpenAPI and the free MCP endpoint (list-cities, sample-briefing, payment-info).
- `test/ledger.test.ts` - only x402 settlements count as sales or purchases (relay fees, funding and self-transfers are left out), totals and net, Blockscout paging and cache, `/ledger` is free, a slow source never blocks the page, ERC-8004 reputation summary.

CI (`.github/workflows/ci.yml`) runs build, tests, and `npm audit --omit=dev` on every push and PR, and `main` only accepts changes through a pull request with green CI. `npm run smoke` checks the live deployment without paying (health, service info, the 402 challenge with USDC and USDT, https resource, unknown city 400); `.github/workflows/smoke.yml` runs it daily.

## Stack

- Celo mainnet (Sepolia testnet first) · x402 v2 (`@x402/hono`, `@x402/fetch`, `@x402/evm`)
- Altana smart wallets (`@altananetwork/sdk` + `viem`)
- ERC-8004 identity registry · `@celo/attribution-tags`

## Run it

```bash
npm install
# fill in .env (never commit it): AGENT_ADMIN_PRIVATE_KEY, AGENT_SESSION_PRIVATE_KEY,
# SELLER_PAY_TO, X402_API_KEY, BUYER_PRIVATE_KEY
# Mainnet setup: register ERC-8004 identity + grant the session
X402_NETWORK=mainnet npx tsx src/setup.ts
# Approve the session's signature checkers (USDC + USDT)
X402_NETWORK=mainnet npx tsx src/approve-checker.ts
# Sell briefings (binds 0.0.0.0:$PORT, default 3000)
X402_NETWORK=mainnet npm start
# Buy a briefing as a third-party buyer
X402_NETWORK=mainnet npx tsx src/buyer.ts http://localhost:3000/briefing?city=NYC
# Buy a buy route with the agent's session ($0.01 USDT)
X402_NETWORK=mainnet npx tsx src/buy-usdt.ts
```

`X402_NETWORK` defaults to testnet (Celo Sepolia); set it to `mainnet` for chain 42220. See [`docs/DESIGN.md`](docs/DESIGN.md) for the design decisions and what each script does.

## License

MIT
