# Submission packet — Celo "Agents Open for Business" (loops.house)

Prepared 2026-11-28. Copy these values into the submission form after ENROLL.
Deadline: Dec 7, 2026, 09:00 GMT. Track: **Altana Smart Agentic Wallets**.

## Form (verified by browser recon 2026-11-28 ~17:13 Tehran)

- URL: https://www.loops.house/agents-open-for-business/playground/submit
  (hackathon page → ENTER HACKATHON SPACE → SUBMIT in Playground sidebar)
- **Step 1** (all 4 required, NEXT disabled until complete; no track dropdown):
  LOGO * (upload), PROJECT NAME *, TAGLINE * (max 250 chars), DESCRIPTION *.
- **Step 2 / TEAM / REVIEW** tabs are locked until Step 1 is done — fields
  NOT yet verified. Preview page shows sections: Tagline, Description, Links,
  Built with, Tracks, Team → Links / Built with / Tracks are likely Step 2.
- No Demo URL or Walkthrough Video field in Step 1; required/optional status
  unknown until Step 2 is seen. No wallet field in Step 1; hackathon page says
  "Add your agent's wallet to your entry" and prizes go to "the payout wallet
  you register" — wallet fields are somewhere in the later steps.
- Tracks (hackathon page): Stablecoin Corridors | Textile FX; Online & Onchain
  Checkout | Agent Vault; Verified Agent Payments | Self Agent ID;
  **Smart Agentic Wallets | Altana** (ours). "Enter as many tracks as you
  want; a project can win in up to two tracks."

## Form fields

- **Project name:** x402-weather-agent
- **Description:** A weather agent that pays per request for the data it needs
  over x402 from its own Altana smart wallet, and sells daily weather briefings
  for $0.01 per request. It buys real data (e.g. Chainstack Celo RPC via buy)
  with a session key its owner granted — spend-capped, contract allowlist,
  expiring — and delivers a daily Polymarket weather briefing to its user.
- **Repository URL:** https://github.com/pedieth/x402-weather-agent
- **Demo URL:** TBD — seller needs a public host (currently localhost-only for tests).
- **Walkthrough Video URL:** TBD — not produced yet.
- **X / founder:** @Pedi_eth (pedi)
- **Team:** pedi (solo)
- **ERC-8004 Agent ID (mainnet):** 10170
- **Registry TX:** 0x8ea7d2dee86cecae4f861fb7c594e2e78f32e988dc1a04e63bc44573d4fd49d7
- **setAgentURI TX:** 0x568c220730b72a5e2fd2fb50d141090439405aa7928bbc5a93ddf66d89c9768f
- **ERC-8021 Attribution Tag:** celo_94e8e232cbb1 (the loops.house enrollment code)
- **Altana Smart Wallet + x402 PayTo:** 0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51
- **Payout wallet (user's):** 0x05cf03eEEAa89B5F4f43faeA05264322B471Ec21

## On-chain evidence (Celo mainnet, chain 42220)

- Buy-side demo (~17:00 Tehran Nov 28): agent paid $0.01 USDT to buy
  (Chainstack Celo RPC) via its session.
  Settlement tx: 0xcbfc92f3b31a00fd4a280641402ccf48bcc15ebe963b3cf7cf101b2bd133918b
  (block 83971791), real RPC result returned.
- Sell-side demo (~17:05 Tehran Nov 28): seller sold a real NYC briefing for
  $0.01 USDT to a third-party buyer (0x576099D18f380677E341C1915bcD7d7791e11Ee0).
  Settlement tx: 0x9a62bc14293a10b8cd84cfd5623feca76534ebc073031f9f944b12223336aa51
  (block 83972164, success).
- Session: granted to a saved session key, expires 2026-12-05T13:24:31Z;
  spend caps $0.10/day USDC + $0.10/day USDT, 0.1 CELO/day gas.
- Balances after demos: 2.634 CELO + 0.4263 USDT in the agent wallet.

## Still open before submitting

1. ENROLL on loops.house (user step, in progress).
2. Public demo URL — decide hosting for the seller (Altare VPS is the
   standing option; seller needs only X402_API_KEY + SELLER_PAY_TO, no keys).
3. Walkthrough video — check whether the form requires it; produce if needed.
