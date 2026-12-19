// Live, read-only view of the agent: wallet balances and ERC-8004 identity read
// from Celo, the session grant's limits, and the result of the last daily job.
// Reads are cached for a minute so the landing page stays fast.
import { createPublicClient, http, erc20Abi, formatUnits, formatEther, parseAbi, type Address } from "viem";
import { celo, celoSepolia } from "viem/chains";
import { getErc8004Agent, decodeErc8004AgentUri } from "@altananetwork/sdk";
import { IS_MAINNET, RPC_URL, NETWORK_CONFIG, USDC, USDT, SELLER_PAY_TO } from "./config.js";
import { sessionInfo, type SessionInfo } from "./agent-session.js";
import { lastJob, type JobReport } from "./agent-job.js";
import { deliveryCounts } from "./delivery.js";
import { baseBalances } from "./base-ledger.js";
import { commitJobStatus } from "./commit.js";
import { RAW_BASE } from "./scoreboard.js";

export const JOB_HISTORY_URL = `${RAW_BASE}/stats/daily-jobs.json`;

export const AGENT_ID = IS_MAINNET ? 10170n : 1212n;

// ERC-8004 Reputation Registry, same address on every mainnet and on every testnet
// (github.com/erc-8004/erc-8004-contracts). Read only: the agent does not rate itself.
export const REPUTATION_REGISTRY: Address = IS_MAINNET
  ? "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63"
  : "0x8004B663056A597Dffe9eCcC1965A193B7388713";
const reputationAbi = parseAbi([
  "function getClients(uint256 agentId) view returns (address[])",
  "function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)",
]);

export interface Reputation {
  registry: Address;
  clients: number;
  feedback: number;
  average: string | null; // mean feedback value across all clients, null when there is none
}

export interface AgentStatus {
  checkedAt: string;
  wallet: Address;
  balances: { CELO: string; USDT: string; USDC: string } | null;
  identity: { agentId: string; owner: Address; ownedByWallet: boolean; endpoint?: string } | null;
  reputation: Reputation | null;
  session: SessionInfo | null;
  lastJob: JobReport | null;
  // Buyer-side delivery checks on the agent's own purchases since the last restart.
  deliveries: ReturnType<typeof deliveryCounts>;
  // The daily snapshot-hash commit job's latest result per chain (status,
  // day, a URL-free error when it failed); null when the job is off.
  commits?: ReturnType<typeof commitJobStatus>;
  // Where earlier days' job and commit results are kept (written by the
  // scheduled scoreboard workflow from this route; src/job-history.ts).
  history?: string;
  // The Base wallet x402 payments on Base settle to (null when unreadable).
  base?: { network: "eip155:8453"; wallet: Address; balances: { ETH: string; USDC: string } } | null;
}

const client = createPublicClient({ chain: IS_MAINNET ? celo : celoSepolia, transport: http(RPC_URL, { timeout: 8000 }) });

const TTL_MS = 60_000;
let cached: { at: number; value: AgentStatus } | null = null;

async function readBalances(wallet: Address) {
  const [celoBal, usdt, usdc] = await Promise.all([
    client.getBalance({ address: wallet }),
    client.readContract({ address: USDT, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
    client.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
  ]);
  const round = (s: string, d: number) => Number(s).toFixed(d);
  return { CELO: round(formatEther(celoBal), 4), USDT: round(formatUnits(usdt, 6), 4), USDC: round(formatUnits(usdc, 6), 4) };
}

async function readIdentity(wallet: Address) {
  const { owner, agentUri } = await getErc8004Agent(NETWORK_CONFIG, AGENT_ID);
  let endpoint: string | undefined;
  try {
    endpoint = (decodeErc8004AgentUri(agentUri) as any)?.services?.[0]?.endpoint;
  } catch {}
  return { agentId: AGENT_ID.toString(), owner, ownedByWallet: owner.toLowerCase() === wallet.toLowerCase(), endpoint };
}

export async function readReputation(read = client.readContract.bind(client) as (args: any) => Promise<any>): Promise<Reputation> {
  const clients = (await read({ address: REPUTATION_REGISTRY, abi: reputationAbi, functionName: "getClients", args: [AGENT_ID] })) as Address[];
  if (!clients.length) return { registry: REPUTATION_REGISTRY, clients: 0, feedback: 0, average: null };
  const [count, value, decimals] = (await read({ address: REPUTATION_REGISTRY, abi: reputationAbi, functionName: "getSummary", args: [AGENT_ID, clients, "", ""] })) as [bigint, bigint, number];
  return {
    registry: REPUTATION_REGISTRY,
    clients: clients.length,
    feedback: Number(count),
    average: Number(count) > 0 ? formatUnits(value, decimals) : null,
  };
}

export async function getAgentStatus(): Promise<AgentStatus> {
  // Session expiry, the last job and deliveries are recomputed on every read so
  // the one-minute chain cache never shows a session as active after it lapsed.
  const expiryNow = Number(process.env.AGENT_SESSION_EXPIRY);
  const sessionNow = () => (Number.isFinite(expiryNow) && expiryNow > 0 ? sessionInfo(expiryNow) : null);
  if (cached && Date.now() - cached.at < TTL_MS) return { ...cached.value, session: sessionNow(), lastJob: lastJob(), deliveries: deliveryCounts(), commits: commitJobStatus(), history: JOB_HISTORY_URL };
  const wallet = SELLER_PAY_TO;
  const [balances, identity, reputation, base] = await Promise.all([
    readBalances(wallet).catch(() => null),
    readIdentity(wallet).catch(() => null),
    readReputation().catch(() => null),
    IS_MAINNET ? baseBalances().then((b) => ({ network: "eip155:8453" as const, wallet: b.wallet, balances: { ETH: b.ETH, USDC: b.USDC } })).catch(() => null) : Promise.resolve(null),
  ]);
  const value: AgentStatus = {
    checkedAt: new Date().toISOString(),
    wallet,
    balances,
    identity,
    reputation,
    session: sessionNow(),
    lastJob: lastJob(),
    deliveries: deliveryCounts(),
    commits: commitJobStatus(),
    history: JOB_HISTORY_URL,
    base,
  };
  cached = { at: Date.now(), value };
  return value;
}
