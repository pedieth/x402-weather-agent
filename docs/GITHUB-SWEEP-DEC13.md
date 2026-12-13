# GitHub tools sweep 2026-12-13

Adopted (patterns, zero new dependencies):
- x402 Bazaar-style discovery: GET /.well-known/x402 manifest with accepts.
- A2A agent card: GET /.well-known/agent-card.json.
- llms.txt service summary and OpenAPI schema for agent/tool discovery.
- MCP JSON-RPC endpoint POST /mcp with free tools only (list-cities, sample-briefing, payment-info). No paid bypass.
- MET Norway fallback for US cities when NWS fails (correction, audit 2026-12-13: MET Norway is the only source for the non-US cities, so a MET outage still stops those sales with an unsettled 502; Open-Meteo is excluded because its free API is non-commercial).
- In-memory rate limit (60/min/IP) on /sample and /mcp.

Skipped with reasons:
- Self-hosted facilitators (qntx/facilitator, x402-sovereign): Celo facilitator already works, self-hosting adds key custody and ops risk.
- Uptime Kuma / Checkmate: needs another always-on host; Render free tier sleep is the real issue and a self-hosted monitor does not fix it. External free ping service would be the route, needs account signup.
- Agent marketplace SDKs (Agent402 AGPL, daydreams, aixyz): heavy frameworks, license or rewrite cost, no proven traffic.
- ERC-8004 SDKs (agent0-ts, qntx/erc8004): already registered agent 10170; no new capability needed now.
- Weather MCP servers: we are the seller; wrapping someone else's free weather MCP adds a dependency for data we already fetch directly.
- hono-rate-limiter package: pattern adopted in 10 lines instead of a new dependency.
- Analytics packages: on-chain ledger/status already show sales; no cookies or trackers wanted.
