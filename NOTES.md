# x402 Weather Agent — Celo "Agents Open for Business" hackathon

## Status
- 2026-11-28: project scaffolded, deps installed (viem, @x402/fetch, @x402/evm, @x402/core, @altananetwork/sdk, @celo/attribution-tags, tsx).
- Track: **Altana Smart Agentic Wallets** ($1,000 + XP). One project may win in up to 2 tracks; focus on this one.
- Deadline: **Mon Dec 7, 2026, 09:00 GMT**. Winners Dec 11.
- Named user: pedi. Real job: daily Polymarket weather briefing (same job as the paper-trade test).

## Design
- Agent sells a weather briefing per request over x402 (seller: Hono + @x402/hono, $0.01 USDC, Celo mainnet facilitator api.x402.celo.org; Sepolia first: api.x402.sepolia.celo.org).
- Agent buys its data inputs per request over x402 from third-party sellers (buyer: @x402/fetch + @x402/evm, spend controls, max $0.05/payment). Buyer needs no facilitator API key and no native gas on the hosted facilitator.
- Agent identity: ERC-8004 Identity Registry (mainnet 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432; Sepolia 0x8004A818BFB912233c491871b3d84c89A494BD9e). Registration file is JSON hosted anywhere (HTTPS/IPFS/data URI); register first, then update file with the agent ID from the Registered event.
- Agent wallet: Altana smart wallet (SDK supports CELO chain 42220 and CELO_SEPOLIA 11142220). Admin key grants the agent a session key with spend cap, contract allowlist, expiry — recorded onchain in the Keystore. Agent executes only inside the grant; revocable in one call.
- Attribution: every tx the agent sends carries an ERC-8021 suffix via @celo/attribution-tags, code derived from the GitHub repo (codeFromRepo). x402 payments do not carry tags yet — the agent registers its PayTo address at sign-up instead.
- Judging (25% each): quality of execution, value proposition, traction with tagged onchain activity, named user with a real job done.

## Networks / tokens
- Celo mainnet: eip155:42220. USDC 0xcebA9300f2b948710d2653dD7B07f33A8B32118C (6 dec, EIP-3009, name "USDC", version "2"). USDT 0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e (name "Tether USD", version "1").
- Celo Sepolia: eip155:11142220. USDC 0x01C5C0122039549AD1493B8220cABEdD739BC44E. Testnet USDC: Circle faucet. Testnet CELO: Celo faucet.
- x402 amounts are strings in the token's base units ($0.01 USDC = "10000"). Price objects must name asset + EIP-712 domain explicitly (bare "$0.01" 500s on Celo).
- Buyer spend controls: default cap "$1" per payment on USDC/USDT/USAT; set maxAmountPerPayment explicitly for anything above.

## Open items (need the user)
- EVM payout wallet address (prizes paid in CELO to the registered wallet).
- Repo name confirmation: proposed `x402-weather-agent` under pedieth (public repo required at registration).
- Follow @Celo and @CeloDevs on X.
- Later: create the x402 facilitator API key on x402.celo.org (human step: connect wallet, sign, GitHub sign-in for mainnet free credits) — needed for the seller side only.
- Later: Altana session grant (admin key grants the agent's session key with spend cap).

## Rules that apply
- Code written during the hackathon (from Nov 20) — this repo qualifies.
- Celo mainnet only for the submission; testnet references in the repo are fine.
- No self-trading: the agent must buy from third-party sellers, not from itself.
