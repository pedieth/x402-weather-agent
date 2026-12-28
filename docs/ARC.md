# Arc USDC payments (Milestone 1, ready to switch on)

Status: **built and tested, off in production.** No Arc transaction has been sent and no faucet funds were requested. Turning it on is a config change plus one test payment (see "What switching on needs").

## What it does

With `ARC_PAYMENTS` set, every paid route (`/briefing`, `/market-brief`, `/signal/*`) lists one more x402 `exact` option: **USDC on Arc**, same price, settled through **Circle Facilitator Service**. Existing options (Base USDC first, then Celo USDC/USDT) keep their order and behaviour. Arc is listed only while Circle's `/supported` answers with the Arc `exact` kind (checked per network, cached 60 s), so an outage drops Arc from the 402 and the other networks keep selling.

| | Arc testnet | Arc mainnet |
|---|---|---|
| CAIP-2 | `eip155:5042002` | `eip155:5042` |
| RPC | https://rpc.testnet.arc.io | https://rpc.mainnet.arc.io |
| Explorer | https://explorer.testnet.arc.io | https://explorer.arc.io |
| USDC (ERC-20 view of native USDC, 6 decimals) | `0x3600000000000000000000000000000000000000` | same |
| EIP-712 domain | name `USDC`, version `2` | same |
| Facilitator | Circle Facilitator Service, `https://api.circle.com/v1/facilitator/x402` (keyless trial on testnet) | same, Circle API key |

Sources: [Arc docs: Connect to Arc](https://docs.arc.network/arc/references/connect-to-arc), [Circle Facilitator Service quickstart](https://developers.circle.com/facilitator-service/quickstart), [supported networks](https://developers.circle.com/facilitator-service/supported-networks). The USDC domain was read from the chain (`name()`, `version()`, `decimals()`), and matches the Arc entries in `@x402/evm`'s default asset table.

## How it is built

- `src/arc.ts`: network constants, `readArcConfig` (env parsing and safety checks), `arcAccept` (the 402 option), `circleSellerProof` (the EIP-712 `Facilitator-Seller-Proof` header Circle requires on every verify/settle, signed by the key that controls `payTo`, bound to the request body, valid 5 minutes) and `createArcFacilitator` (verify/settle/supported; a `settlement_pending` answer is treated as not paid, so no data is served on it).
- `src/facilitator.ts`: `routingFacilitator` sends each payment to the facilitator for its network (Celo, Base/CDP, Arc/Circle).
- `src/app.ts`: Arc is appended to the accepts of every paid route; `/health` and `/` list the Arc network when on.
- `scripts/arc-preflight.ts` (`npm run arc:preflight -- testnet`): read-only readiness check (RPC chain id, USDC domain/decimals, Circle `/supported`). Sends nothing.
- `test/arc.test.ts`: config safety, accept shape vs the SDK table, seller-proof signature and body binding, facilitator client (proof header, Arc-only kinds, pending = not paid, key never sent), routing, and a full paid request where a buyer signs an Arc USDC authorization and the (mock) Arc facilitator settles it.

## Configuration

| Env | Meaning |
|---|---|
| `ARC_PAYMENTS` | `testnet` or `mainnet`; anything else keeps Arc off |
| `ARC_PAY_TO` | address that receives USDC on Arc |
| `ARC_SELLER_PRIVATE_KEY` | key of `ARC_PAY_TO`; signs Circle seller proofs only, never sent or logged |
| `ARC_FACILITATOR_URL` | optional, default Circle Facilitator Service |
| `ARC_CIRCLE_API_KEY` | optional Bearer key (needed on mainnet / past the trial) |
| `ARC_RPC_URL` | optional RPC override for the preflight |

Safety rules enforced in code: `ARC_PAYMENTS=testnet` is **refused on a mainnet service** (faucet USDC must never buy real paid data), `mainnet` needs `X402_NETWORK=mainnet`, and with Circle the key must derive `ARC_PAY_TO`. A misconfiguration logs one line (no secrets) and leaves Arc off; nothing else changes.

## What switching on needs (needs the owner's OK)

1. A fresh EOA for `ARC_PAY_TO` (or a Circle developer-controlled wallet, Milestone 2). The agent's Altana smart wallet is a Celo contract account and cannot sign seller proofs.
2. Testnet: a staging instance (`X402_NETWORK=sepolia`, `ARC_PAYMENTS=testnet`, the two Arc env vars). Then **one test payment**: a buyer wallet funded with Arc testnet USDC from https://faucet.circle.com signs a $0.01 EIP-3009 authorization; Circle settles it, which is one `transferWithAuthorization` transaction on Arc testnet (gas paid by Circle). That transaction hash is the Milestone 1 evidence.
3. Mainnet: `ARC_PAYMENTS=mainnet` on the live service with a Circle API key; the first real buyer payment is the first Arc mainnet settlement. Optional extra: deploy `contracts/PredictionCommit.sol` on Arc and commit the daily scoreboard hash there (one deploy tx, then one small tx per day, gas in USDC).

## Buyer snippet (Arc)

```ts
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client((_v, accepts) => accepts.find((a) => a.network === "eip155:5042002") ?? accepts[0]);
client.register("eip155:*", new ExactEvmScheme(privateKeyToAccount(process.env.BUYER_PRIVATE_KEY as `0x${string}`)));
const pay = wrapFetchWithPayment(fetch, client);
console.log(await (await pay("https://<staging-host>/briefing?city=London")).json());
```
