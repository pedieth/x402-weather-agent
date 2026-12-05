// Sends one DIRECT (non-relay) transaction carrying the ERC-8021 attribution
// tag, so the submission has a verifiably tagged on-chain transaction.
// The Altana relay's outer transactions do not carry the tag bytes, so this
// re-asserts the agent URI straight from the admin key with the tag appended.
// Run: npx tsx src/tagged-ping.ts   (needs AGENT_ADMIN_PRIVATE_KEY in .env)
import { createWalletClient, http, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { celo, celoSepolia } from "viem/chains";
import { withAttribution } from "@celo/attribution-tags";
import { encodeErc8004AgentUri } from "@altananetwork/sdk";
import { IS_MAINNET, RPC_URL } from "./config.js";
import fs from "fs";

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
const REGISTRY = getAddress(
  IS_MAINNET
    ? "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"
    : "0x8004A818BFB912233c491871b3d84c89A494BD9e",
);
const REGISTRY_ABI = [
  {
    name: "setAgentURI",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "agentId", type: "uint256" },
      { name: "newAgentURI", type: "string" },
    ],
    outputs: [],
  },
] as const;

const code = "celo_94e8e232cbb1"; // attribution code assigned at hackathon enrollment
const account = privateKeyToAccount(env.AGENT_ADMIN_PRIVATE_KEY as `0x${string}`);
const client = createWalletClient({
  account,
  chain: IS_MAINNET ? celo : celoSepolia,
  transport: http(RPC_URL),
}).extend(withAttribution(code));

const agentId = BigInt(
  JSON.parse(fs.readFileSync(IS_MAINNET ? "agent-id-mainnet.json" : "agent-id.json", "utf8")).agentId,
);
const file = JSON.parse(fs.readFileSync(IS_MAINNET ? "agent-mainnet.json" : "agent.json", "utf8"));
const agentUri = encodeErc8004AgentUri(file);

const hash = await client.writeContract({
  address: REGISTRY,
  abi: REGISTRY_ABI,
  functionName: "setAgentURI",
  args: [agentId, agentUri],
});
console.log("tagged tx:", hash);
console.log("code:", code);
