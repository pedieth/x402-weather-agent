# celo-x402-agent-kit

The reusable parts of an agent that **sells and buys per request over x402 on Celo**, extracted from the [x402 Weather Agent](https://github.com/pedieth/x402-weather-agent), which runs on them in production. Nothing here is weather-specific.

| Module | What it gives you |
| --- | --- |
| `session-wallet` | A **capped session-key buyer wallet**: the call allowlist and per-token daily caps for an Altana smart-wallet session (enforced on-chain), rebuilt from two env values, expiry warnings for a status page, and a second code-level `DailyBudget` that stops before signing. |
| `buyer` | `payX402()`: 402 -> keep only allowed assets -> refuse above `maxAmount` and the daily budget -> sign with the session key -> retry -> read the settlement tx -> run a delivery check. Errors say whether anything signed left the process. |
| `delivery` | **Delivery checks after purchase**: JSON shape and freshness, JSON-RPC block number that must exist on-chain and be recent, and a bounded log of results by tx. |
| `ledger` | **On-chain ledger reader** over plain JSON-RPC: x402 sales and purchases (EIP-3009 `AuthorizationUsed`), MiniPay plain-transfer sales, and every other outflow kept as a funding event. Window scan that resumes and never leaves a gap. |
| `classify` | **Demand honesty**: each payment is `self-test`, `own-scheduled-job`, `agent-funded` (payer funded by the agent or owner within N days) or `independent`, with a flag saying whether the funding data covered the window. |
| `discovery` | **Discovery files** from one spec: ERC-8004 registration (`x402Support: true`), A2A agent card, x402 v2 manifest, `llms.txt`, OpenAPI 3.1. |
| `mcp-paid` | **Paid MCP tools**: a tool that answers the x402 `PaymentRequired` when unpaid (via `@x402/mcp`), settles only on success, with an optional per-client free tier (`FreeQuota`) and per-caller limits. |
| `minipay` | **MiniPay fallback**: verify a plain ERC-20 `transfer()` (MiniPay cannot sign EIP-3009) and redeem each tx once, with RPC + Blockscout readers. |
| `self-agent` | **Self Agent ID** (optional): verify calling agents' proof-of-human signatures with `@selfxyz/agent-sdk`, a Hono middleware, and quota helpers (more free calls for verified agents, counted per human). |
| `celo` | Celo mainnet/Sepolia constants: chain ids, RPCs, the Celo x402 facilitators, USDC/USDT addresses and their EIP-712 domains, `celoAccepts()` route config. |

## Install

```bash
npm install celo-x402-agent-kit viem
# as needed:
npm install @altananetwork/sdk        # session-key buying (payX402, loadSession)
npm install @x402/mcp @x402/core      # paid MCP tools
npm install @selfxyz/agent-sdk        # Self Agent ID verification (BUSL-1.1)
```

Inside this repository the app imports the kit from source (`src/kit.ts`), so nothing needs building. `npm run kit:build` emits `dist/` with type declarations; `npm run kit:test` runs its tests.

## Example: sell one endpoint, buy one endpoint

[`examples/quote-agent.ts`](examples/quote-agent.ts) (under 80 lines):

```bash
# sell GET /quote for $0.001 on Celo Sepolia, with all discovery files
PAY_TO=0x... X402_API_KEY=... npx tsx examples/quote-agent.ts sell
# buy it from a capped session key (never an owner key)
WALLET=0x... AGENT_SESSION_PRIVATE_KEY=0x... AGENT_SESSION_EXPIRY=1790000000 \
  npx tsx examples/quote-agent.ts buy http://localhost:3000/quote
```

The buyer refuses any price above $0.01 before signing, keeps its own $0.05/day budget on top of the on-chain cap, and checks that the answer has a `quote` and a fresh `generatedAt`.

## Snippets

```ts
import { payX402, DailyBudget, checkJsonShape, usd, CELO_NETWORKS } from "celo-x402-agent-kit";

const r = await payX402({
  session,                                   // from loadSession(...)
  url: "https://seller.example/data",
  assets: [CELO_NETWORKS.mainnet.usdt!.address],
  maxAmount: usd("0.02"),
  budget: new DailyBudget({ [CELO_NETWORKS.mainnet.usdt!.address.toLowerCase()]: usd("0.10") }),
  check: (body) => checkJsonShape(body, { required: ["result"] }),
});
```

```ts
import { rpcLedgerReader, jsonRpc, scanLedger, classifyLedger, CELO_NETWORKS } from "celo-x402-agent-kit";

const net = CELO_NETWORKS.mainnet;
const tokens = [{ symbol: "USDC", address: net.usdc.address }, { symbol: "USDT", address: net.usdt!.address }];
const reader = rpcLedgerReader({ call: jsonRpc(net.rpcUrl), tokens });
const state = { wallet: AGENT, scannedTo: START_BLOCK - 1n, entries: [], fundings: [] };
await scanLedger(reader, state, { tokens, plainTransferPrice: "10000" });
const { counts } = classifyLedger(state.entries, {
  agentAddresses: [AGENT], scheduledSellers: [DATA_SELLER], fundings: state.fundings,
  coverage: { celo: { ranges: [{ fromBlock: Number(START_BLOCK) }] } },
});
console.log(counts.independent, "independent sales");
```

```ts
import { createSelfVerifier, selfAgentMiddleware } from "celo-x402-agent-kit";

const verifier = createSelfVerifier({ network: "mainnet", sybilLimit: 0 });
app.use("/mcp", selfAgentMiddleware(verifier));       // never blocks; sets c.get("selfAgent")
```

## What it does not do

- It moves no money on its own: buying happens only when you call `payX402` with a session you granted.
- The classifier detects funding by direct stablecoin transfers from the addresses you list. Funding through an intermediary wallet or in native gas is not detected, so `independent` means "not funded by us", not proof of an unrelated customer.
- Replay protection and rate limits in `RedeemedStore`, `FreeQuota` and the Self verifier are per process.

## License

MIT (this package). `@selfxyz/agent-sdk` is an optional peer dependency under BUSL-1.1.
