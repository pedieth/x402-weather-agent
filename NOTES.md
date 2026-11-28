# x402 Weather Agent — Celo "Agents Open for Business" hackathon

## Status — 2026-11-28 (Sepolia testnet)
- Repo live: https://github.com/pedieth/x402-weather-agent (public, main). First snapshot pushed (commit d734f767).
- Agent dev wallet funded: 1 CELO + 20 testnet USDC on Celo Sepolia (verified on-chain).
- ERC-8004 identity MINTED on Sepolia: **agentId 1212**, owner = agent wallet. Register tx 0xa9a4e0cd75bd161fb9c6ad160e2dba05cbb1d1fb26db3fc2f328107bb2cfd074; setAgentURI tx 0x856a1be95c45d605addb03dd641a8e8dbbf54c48d83dc9fb45c75922b5dd9574. Record verified on-chain via getErc8004Agent (data URI decodes, registration eip155:11142220).
- Note: the first setup run minted an identity but failed at grantSession ("Keystore: account already has keys" — relay race on first Keystore registration); the re-run succeeded and minted a second identity (1212, the canonical one in agent.json). The wallet therefore holds 2 identities; harmless for the demo.
- Altana session GRANTED (7 days, expires Dec 5, 2026): calls scoped to ERC-8004 register/setAgentURI selectors + USDC; spend caps $0.10 USDC/day + 0.1 CELO/day. Session key saved locally (.session.json, never commit).
- ATTRIBUTION: Altana relay transactions do NOT carry the ERC-8021 tag bytes in their outer calldata (verified: no tag bytes in the register tx input; verifyTx returned null). Fix proven: a DIRECT tx via viem withAttribution carries the tag — tagged-ping tx 0x2324098c7ee8ffd35d3c23e1a7ed34fa35c2cea2a27bfb732472d116ab75a49e, block 42583628, verifyTx → {codes: ["celo_38c86e102605"], schemaId: 0}. Attribution code: celo_38c86e102605.
- SELLER SMOKE TEST (2026-11-28): seller starts, GET / returns service info, GET /briefing returns a correct HTTP 402 with x402 v2 payment requirements ($0.01 USDC, Sepolia, payTo = agent wallet). Works WITHOUT the API key — the 402 challenge needs no settlement. Full payment loop still needs X402_API_KEY from the user.
- Open-Meteo RATE LIMIT (2026-11-28): this VM's shared IP hit the 10k/day quota (Retry-After ~12h). Fix: buildBriefing now retries 429s with backoff and falls back to NWS for US cities. Verified: NYC briefing builds (current 40.1°F, today max 48.2°F). The Polymarket weather bot is unaffected — it runs on the Altare VPS (different IP).
- NEXT: x402 seller/buyer loop test on Sepolia — blocked on X402_API_KEY from the user (dashboard: x402.celo.org, connect wallet, Create API key). Then: mainnet faucets (CELO code PM2M4C, USD₮ code QXO4ND), mainnet wallet + session + registration, loops.house registration, live demo, submit before Dec 7, 09:00 GMT.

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
