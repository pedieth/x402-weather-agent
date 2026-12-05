// Live, read-only view of the agent: wallet balances and ERC-8004 identity read
// from Celo, the session grant's limits, and the result of the last daily job.
// Reads are cached for a minute so the landing page stays fast.
import { createPublicClient, http, erc20Abi, formatUnits, formatEther, type Address } from "viem";
import { celo, celoSepolia } from "viem/chains";
import { getErc8004Agent, decodeErc8004AgentUri } from "@altananetwork/sdk";
import { IS_MAINNET, RPC_URL, NETWORK_CONFIG, USDC, USDT, SELLER_PAY_TO } from "./config.js";
import { sessionInfo, type SessionInfo } from "./agent-session.js";
import { lastJob, type JobReport } from "./agent-job.js";

export const AGENT_ID = IS_MAINNET ? 10170n : 1212n;

export interface AgentStatus {
  checkedAt: string;
  wallet: Address;
  balances: { CELO: string; USDT: string; USDC: string } | null;
  identity: { agentId: string; owner: Address; ownedByWallet: boolean; endpoint?: string } | null;
  session: SessionInfo | null;
  lastJob: JobReport | null;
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

export async function getAgentStatus(): Promise<AgentStatus> {
  if (cached && Date.now() - cached.at < TTL_MS) return { ...cached.value, lastJob: lastJob() };
  const wallet = SELLER_PAY_TO;
  const [balances, identity] = await Promise.all([
    readBalances(wallet).catch(() => null),
    readIdentity(wallet).catch(() => null),
  ]);
  const expiry = Number(process.env.AGENT_SESSION_EXPIRY);
  const value: AgentStatus = {
    checkedAt: new Date().toISOString(),
    wallet,
    balances,
    identity,
    session: Number.isFinite(expiry) && expiry > 0 ? sessionInfo(expiry) : null,
    lastJob: lastJob(),
  };
  cached = { at: Date.now(), value };
  return value;
}
