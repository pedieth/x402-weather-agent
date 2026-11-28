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
- Mainnet faucets (FaucetDrops, checked 2026-11-28): codes PM2M4C (CELO) and QXO4ND (USD₮) accepted, but the faucet has NO manual address field — a wallet connection or social login is required before the drip button activates. Browser task could not claim alone (no wallet in cloud browser, no account created). User must connect a wallet (MetaMask/Rabby) or sign in socially in the browser, then claim; if claimed to their own wallet, forward the small amounts to the agent wallet. Faucets stay Active ~8d 21h from Nov 28. Faucet pages: CELO https://app.faucetdrops.io/faucet/celo-agentic-hackathons-celo-3585, USD₮ https://app.faucetdrops.io/faucet/celo-agentic-hackathons-usdt-c654. The code goes in the **"Drop Code"** field on the faucet detail page (scroll past My Balance / Drip Amount / Status / Starts / Ends) — NOT in the "DROP POINTS" panel (points only; it dims the page while open, close it with its X). The site also requires a PIN set first (NO_PIN_SET error otherwise). Drip button ("Connect Wallet to Drip") stays greyed out until a wallet is connected.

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
- x402 facilitator API key: CREATED by the user 2026-11-28, saved in project .env (never in the repo). Verified working on Sepolia testnet (settlements succeeded).
- Altana session grant: DONE on Sepolia (see Status 2026-11-28). Mainnet grant comes after the faucet funds arrive.

## Rules that apply
- Code written during the hackathon (from Nov 20) — this repo qualifies.
- Celo mainnet only for the submission; testnet references in the repo are fine.
- No self-trading: the agent must buy from third-party sellers, not from itself.

## Status — 2026-11-28 (payment loop passed, enrollment recon)
- PAYMENT LOOP TEST — PASSED (Sepolia): both buyer paths return 200 + briefing with onchain settlement.
  - Raw buyer (fresh plain EOA, funded 1 testnet USDC) → agent seller: 200, settlement tx 0x48d8b3b5982ddeb0880f37f0e7eec70c6221f1971ce1215cfc519183b2396107, block 42584112.
  - Session buyer (Altana session key) → seller with a different payTo: 200, settlement tx 0xf1998ce1f05fa03eba6603d59bf961acae4d7a003a4f0e4c6fd4ef84185c9c6e, block 42584139, payer = agent wallet.
  - Root causes found on the way: (1) raw ECDSA from the delegated admin key fails (invalid_exact_evm_payload_signature) — the wallet is EIP-7702 delegated, so payments MUST be signed via the session (ERC-1271 nested signing). (2) The facilitator refuses payer == payTo (self-payment, no value moved) — the first session attempt hit that; it is a business rule, not a bug. (3) The first session's key was created inline and never stored, so it was lost — re-granted via grant-session.ts with the key saved in .env; USDC checker approved (tx 0xa74d299505e9c9a67b12c316fe64e86643c03215155dfd4b8f7a7af5f6ead527).
- LOOPS ENROLLMENT (recon 2026-11-28): signed in as pedi (GitHub pedieth). Enrollment is profile-only (display name prefilled pedi; location/age/gender/socials optional) + an info step; ENROLL NOT pressed yet. **Attribution code assigned by loops.house: celo_94e8e232cbb1 — use THIS for mainnet, NOT the repo-derived celo_38c86e102605.** One agent wallet for the event (entered at submission); ERC-8004 on mainnet required before Dec 7, 09:00 GMT; testnet won't count. Altana track: NO direct EOA transactions; session keys + EIP-7702; demo must show the agent spending/receiving from its own wallet. Judging: smart wallet use 40%, technical maturity 30%, economic effectiveness 15%, docs 15%. Prize $1,000 total (track page: 1st $500+700XP, 2nd $300+450XP, 3rd $200+250XP — the main page said $750+25k XP, discrepancy noted).
- MAINNET COST (2026-11-28, verified from SDK + chain): the ERC-8004 registry itself is FREE (register/setAgentURI are nonpayable, gas only). The ~8.48 CELO is the Porto KeyStore FIRST-ACTION fee — the admin key's initial registration, charged once (read on-chain from the controller: getRegistrationFeeInWei = 8.482270697079791702 CELO; SDK sends fee+10% margin = ~9.33 CELO, margin refunded). The SESSION key's public KeyStore entry costs the SAME fee again by default, but grantSession accepts `register: false` to skip it (and the fee) — the account-level session authorization is unaffected. setup.ts now passes register:false. So the wallet must HOLD ~9.4 CELO at setup time (9.33 value + gas); net cost ~8.5 CELO + gas. User funded 0.7 CELO + 0.485 USDT (verified on-chain) — needs ~8.7 more CELO. Faucet's 0.25 CELO does NOT cover it. USDT 0.485 is plenty for demo buys (buy accepts USDT directly, $0.01/buy).
- DEMO BUY (buy marketplace, researched 2026-11-28): buy (usebuy.ai, gateway.usebuy.ai) is Celo's agent services marketplace; agents pay per request in USDC, USD₮ or USA₮ via x402. **The agent's USDT works directly** — a wallet holding only USD₮ pays with --token USDT, no swap needed; the gateway sponsors gas so buy payments need NO CELO. Prices: Chainstack Celo RPC $0.01 per payment (up to 2,000 calls), Cencori chat $0.01, /v1/* capabilities vary (e.g. X posts search $0.001 upstream). Paid buy calls count in our favour as real use. Facilitator settles 10 stablecoins incl. USDT. Plan: after mainnet setup, agent (via session) buys a buy route for $0.01 USDT — 0.485 USDT covers ~48 buys. Caveat: our buyer-session.ts uses fetchWithX402 with preferRail eip3009 — check how it picks among USDC/USDT offers in the 402 before the demo.
- NEXT: user presses ENROLL on loops.house (locks the attribution code); user claims mainnet faucets and forwards funds to the agent wallet; then mainnet ERC-8004 registration + session grant (with the enrollment code) + live demo + submit before Dec 7, 09:00 GMT.
