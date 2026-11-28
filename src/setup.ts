// One-time setup: create the Altana smart wallet, register the ERC-8004 agent
// identity (two-phase), and grant the agent a scoped session key.
// Network: Celo Sepolia by default, mainnet with X402_NETWORK=mainnet.
// Run: npx tsx src/setup.ts   (needs AGENT_ADMIN_PRIVATE_KEY in .env)
// Outputs: agent[-mainnet].json + agent-id[-mainnet].json (public, commit these),
// .session-sepolia/mainnet.json (secret, never commit).
import {
  createClient,
  signerFromPrivateKey,
  registerErc8004Agent,
  setErc8004AgentUri,
  encodeErc8004AgentUri,
  withErc8004Registration,
  erc8004AgentCount,
  erc8004RegisterPermissions,
  serializeSession,
  type Erc8004RegistrationFile,
} from "@altananetwork/sdk";
import { generatePrivateKey } from "viem/accounts";
import fs from "fs";
import {
  NETWORK_CONFIG,
  CHAIN_ID,
  USDC,
  USDT,
  SESSION_FILE,
  IS_MAINNET,
} from "./config.js";

function loadEnv(): Record<string, string> {
  return Object.fromEntries(
    fs
      .readFileSync(".env", "utf8")
      .trim()
      .split("\n")
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)];
      }),
  );
}

const env = loadEnv();
const CELO_CODE = "celo_94e8e232cbb1"; // attribution code assigned by loops.house at enrollment (NOT the repo-derived one) — must tag every mainnet tx
const AGENT_FILE = IS_MAINNET ? "agent-mainnet.json" : "agent.json";
const AGENT_ID_FILE = IS_MAINNET ? "agent-id-mainnet.json" : "agent-id.json";
console.log("network chain:", CHAIN_ID, "| attribution code:", CELO_CODE);

const client = createClient({
  chains: [NETWORK_CONFIG],
  appCode: CELO_CODE,
  agentIdentity: false, // we register ERC-8004 ourselves below, with our own record
});
const admin = signerFromPrivateKey(env.AGENT_ADMIN_PRIVATE_KEY as `0x${string}`);
const wallet = await client.createWallet({ signer: admin });
console.log("wallet:", wallet.address);
console.log("funded admin:", env.AGENT_ADMIN_ADDRESS);

// --- ERC-8004 identity (two-phase) ---
let agentId: bigint;
const existing = fs.existsSync(AGENT_ID_FILE)
  ? JSON.parse(fs.readFileSync(AGENT_ID_FILE, "utf8"))
  : null;
const count = await erc8004AgentCount(NETWORK_CONFIG, wallet.address);
console.log("existing ERC-8004 identities:", count.toString());

if (existing?.agentId) {
  agentId = BigInt(existing.agentId);
  console.log("reusing agentId:", agentId.toString());
} else {
  const file: Erc8004RegistrationFile = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "x402 Weather Agent",
    description:
      "Pays per request for weather data over x402 on Celo and sells daily weather briefings. Built for Celo Agents Open for Business.",
    services: [
      {
        name: "briefing",
        endpoint: "https://github.com/pedieth/x402-weather-agent",
        version: "0.1.0",
      },
    ],
    registrations: [],
  };
  const uri1 = encodeErc8004AgentUri(file);
  const res = await registerErc8004Agent(wallet, admin, { agentUri: uri1 }, { network: NETWORK_CONFIG });
  agentId = res.agentId;
  console.log("minted agentId:", agentId.toString(), "tx:", res.transactionHash);
  const file2 = withErc8004Registration(file, agentId, CHAIN_ID);
  const uri2 = encodeErc8004AgentUri(file2);
  const res2 = await setErc8004AgentUri(wallet, admin, { agentId, agentUri: uri2 }, { network: NETWORK_CONFIG });
  console.log("setAgentURI tx:", res2.transactionHash);
  fs.writeFileSync(AGENT_FILE, JSON.stringify(file2, null, 2) + "\n");
  fs.writeFileSync(
    AGENT_ID_FILE,
    JSON.stringify({ chainId: CHAIN_ID, agentId: agentId.toString() }, null, 2) + "\n",
  );
}

// --- Session grant: the agent's key, scoped and expiring ---
// The session key is saved to .env — deserializeSession needs the signer,
// and a key created inline and never stored is lost forever (happened once).
let sessionKey = env.AGENT_SESSION_PRIVATE_KEY as `0x${string}` | undefined;
if (!sessionKey) {
  sessionKey = generatePrivateKey();
  fs.appendFileSync(".env", `\nAGENT_SESSION_PRIVATE_KEY=${sessionKey}\n`);
}
const session = await client.grantSession({
  wallet,
  signer: admin,
  sessionSigner: signerFromPrivateKey(sessionKey as `0x${string}`),
  // register: false — skip the session key's PUBLIC KeyStore entry (and its
  // ~8.5 CELO fee). The account-level session authorization is unaffected and
  // the key can be registered later with registerSessionKey. The admin key's
  // own first-action registration (~8.5 CELO) is unavoidable.
  register: false,
  permissions: {
    calls: [...erc8004RegisterPermissions(CHAIN_ID), { to: USDC }, { to: USDT }],
    spend: [
      { token: USDC, limit: 100000n, period: "day" }, // $0.10/day in USDC
      { token: USDT, limit: 100000n, period: "day" }, // $0.10/day in USDT (the agent holds USDT)
      { limit: 100000000000000000n, period: "day" }, // 0.1 CELO/day native (gas)
    ],
  },
  expiry: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60, // 7 days
});
fs.writeFileSync(SESSION_FILE, JSON.stringify(serializeSession(session)), { mode: 0o600 });
console.log("session granted, expires:", new Date(session.expiry * 1000).toISOString());
console.log("session public key:", session.publicKey);
console.log("done. agentId:", agentId.toString());
