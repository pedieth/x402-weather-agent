// ERC-8004 registration file for agent 10170, served at
// /.well-known/agent-registration.json so the on-chain agentURI can point at a
// stable HTTPS URL instead of a large data: URI. Field set follows the
// registration-v1 shape in EIP-8004 and docs.celo.org/build/agents/8004.
// The existing "briefing" and "source" services are kept so anything that
// already reads them keeps working.
import { CHAIN_ID, IS_MAINNET, BUILDER_CODE } from "./config.js";

export const AGENT_ID = IS_MAINNET ? 10170 : 1212;
export const IDENTITY_REGISTRY = IS_MAINNET ? "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" : "0x8004A818BFB912233c491871b3d84c89A494BD9e";
export const REGISTRATION_PATH = "/.well-known/agent-registration.json";
export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const A2A_PROTOCOL_VERSION = "0.3.0";

export function registrationFile(origin: string) {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "x402 Weather Agent",
    description:
      "Weather and Polymarket temperature-market data for agents. Free: a settlement checker for every Polymarket highest-temperature market (station, rules, observed max, ruled-out brackets, settlement risks) and two-day weather for any city. Paid per request over x402, all in USDC on Base first, or USDC or USDT on Celo (the paid MCP tools settle on Celo): weather briefing for any city ($0.01), market brief at the station each market settles on ($0.03), and agent vs market probabilities ($0.05 all markets, $0.02 one). The agent's probabilities are experimental; a free public Brier-score scoreboard at /scoreboard compares them with the market. Not financial advice; not affiliated with Polymarket. Buys data the same way from an Altana smart wallet under a capped session key.",
    image: `${origin}/logo.png`,
    services: [
      { name: "web", endpoint: origin },
      { name: "MCP", endpoint: `${origin}/mcp`, version: MCP_PROTOCOL_VERSION },
      { name: "A2A", endpoint: `${origin}/.well-known/agent-card.json`, version: A2A_PROTOCOL_VERSION },
      { name: "briefing", endpoint: origin, version: "1.0.0" },
      { name: "weather-market-signal", endpoint: `${origin}/signal/weather-markets`, version: "1.0.0" },
      { name: "scoreboard", endpoint: `${origin}/scoreboard`, version: "1.0.0" },
      { name: "source", endpoint: "https://github.com/pedieth/x402-weather-agent", version: "1.0.0" },
    ],
    x402Support: true,
    active: true,
    supportedTrust: ["reputation"],
    registrations: [{ agentId: AGENT_ID, agentRegistry: `eip155:${CHAIN_ID}:${IDENTITY_REGISTRY}` }],
    // ERC-8021 attribution code carried by the agent's own transactions and
    // declared in its 402 responses (x402 builder-code extension).
    attribution: { standard: "ERC-8021", code: BUILDER_CODE },
  };
}
