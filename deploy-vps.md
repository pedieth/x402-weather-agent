# Deploy the seller publicly (Altare VPS) — for the Demo URL

The submission form's Step 2 may ask for a Demo URL. This is the plan to put
the seller on the public internet using the Altare VPS we already have
(`weather-bot`, Stockholm, server ID fb948020). Do this only if Step 2 asks
for a demo link — a repo URL alone may be enough.

## What the seller needs on the VPS

- Node.js 24 + npm (the project already runs on Node 24 locally).
- The repo cloned (public): `https://github.com/pedieth/x402-weather-agent`.
- A `.env` with only two values (the seller signs nothing — no private keys):
  - `X402_API_KEY` — the facilitator key (in the local `.env`; pass it at
    deploy time, never commit it).
  - `SELLER_PAY_TO=0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51`
- `X402_NETWORK=mainnet`, port 3000.

## Steps (via the Altare console)

1. Open the console, go to the `weather-bot` server terminal.
2. `git clone https://github.com/pedieth/x402-weather-agent && cd x402-weather-agent`
3. Install Node 24 (check `node -v` first; the VPS image may already have it
   — the weather bot runs Python, so Node may need installing).
4. `npm install` (deps: hono, @x402/*, viem, @altananetwork/sdk — same as local).
5. Create `.env` with the two values above.
6. Start it detached: `X402_NETWORK=mainnet PORT=3000 nohup npx tsx src/seller.ts > seller.log 2>&1 &`
   (or pm2/systemd if available — keep it running across reboots).
7. Verify from outside: `curl https://<vps-public-ip>:3000/` should return
   the service JSON, and `/briefing?city=NYC` should return HTTP 402 with a
   payment challenge.
8. **Check the port is actually reachable from the internet.** Altare free
   servers may sit behind NAT/firewall — if port 3000 is not reachable, the
   VPS cannot be the demo host and we need another host (Render/Railway/Fly
   free tier, or the repo + tx evidence as the demo instead).

## Notes

- The seller's briefing builder calls Open-Meteo (with NWS fallback for US
  cities) — outbound HTTPS from the VPS is all it needs.
- Never put `AGENT_ADMIN_PRIVATE_KEY` or `AGENT_SESSION_PRIVATE_KEY` on the
  VPS — the seller does not need them.
- The demo URL to submit is then `http://<vps-public-ip>:3000/briefing?city=NYC`
  (or the domain if one is pointed at it).
