// Ledger honesty for /ledger and /status: which payments are real demand.
//
// Grant reviewers pointed out that most Celo activity was the agent's own
// scheduled purchases and that a "third-party" buyer had been funded by the
// agent minutes before it paid. Counting every x402 settlement as a sale
// overstates demand, so each ledger entry is classified with the agent kit's
// classifier (packages/celo-x402-agent-kit, classify.ts):
//
//   self-test          payer is the agent, its owner, or a declared test wallet
//   own-scheduled-job  the agent's daily purchase from the data seller
//   agent-funded       payer got stablecoins from the agent/owner within N days
//   independent        everything else (sales only), with fundingChecked
//                      saying whether the funding data covered the window
//
// Sources: data/demand-seed.json (funding events read from the chain, the
// known test buyer, and the block ranges they cover) plus the funding events
// the live Celo ledger scan records from then on.
//
// Environment:
//   LEDGER_FUNDING_WINDOW_DAYS   N, default 7
//   LEDGER_OWNER_ADDRESSES       owner EOAs (comma separated); also scanned for funding on Celo
//   LEDGER_SELF_TEST_ADDRESSES   extra wallets the owner controls (comma separated)
//   DEMAND_SEED_FILE             path, or off
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, type Address } from "viem";
import { SELLER_PAY_TO, BASE_PAY_TO } from "./config.js";
import { DATA_SELLER_PAY_TO } from "./agent-job.js";
import { configuredBaseBuyerAddress } from "./base-ledger.js";
import { classifyLedger, parseAddressList, type Classified, type DemandCounts, type FundingCoverage, type FundingEvent, type LedgerEntry as KitEntry, type PaymentClass } from "./kit.js";

export type { PaymentClass, DemandCounts };

export interface DemandSeed {
  windowDays?: number;
  selfTestAddresses?: { address: string; note?: string }[];
  coverage?: Record<string, FundingCoverage & { scope?: string }>;
  fundings?: FundingEvent[];
}

export const DEFAULT_DEMAND_SEED_FILE = resolve(process.cwd(), "data/demand-seed.json");

let seedCache: { path: string; seed: DemandSeed | null } | null = null;
export function readDemandSeed(path: string | undefined = process.env.DEMAND_SEED_FILE ?? DEFAULT_DEMAND_SEED_FILE): DemandSeed | null {
  if (!path || path === "off") return null;
  if (seedCache?.path === path) return seedCache.seed;
  let seed: DemandSeed | null = null;
  try {
    seed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    seed = null;
  }
  seedCache = { path, seed };
  return seed;
}

// Funding events the live Celo scan has recorded, and from which block.
export interface LiveFunding {
  fundings: FundingEvent[];
  fromBlock: number; // first block whose funding events are recorded
  scannedTo: number;
}

export interface DemandContext {
  seed?: DemandSeed | null;
  live?: LiveFunding | null;
  env?: Record<string, string | undefined>;
}

export function ownerAddresses(env: Record<string, string | undefined> = process.env): Address[] {
  return parseAddressList(env.LEDGER_OWNER_ADDRESSES).map((a) => getAddress(a));
}

export function windowDays(env: Record<string, string | undefined> = process.env, seed?: DemandSeed | null): number {
  const n = Number(env.LEDGER_FUNDING_WINDOW_DAYS);
  if (Number.isFinite(n) && n > 0 && n <= 365) return n;
  return seed?.windowDays ?? 7;
}

export interface DemandSummary {
  windowDays: number;
  // Headline: independent sales and how many of them had a complete funding check.
  independent: { sales: number; fundingChecked: number; fundingUnchecked: number; payers: number; earned: string };
  counts: DemandCounts;
  byNetwork: Record<string, DemandCounts>;
  rules: Record<PaymentClass, string>;
  coverage: Record<string, string>;
  note: string;
}

export const DEMAND_RULES: Record<PaymentClass, string> = {
  "self-test": "payer is the agent, an owner address or a declared test wallet; or an agent purchase outside its scheduled job",
  "own-scheduled-job": "the agent's own daily purchase from its data seller",
  "agent-funded": "a sale whose payer received stablecoins from the agent or owner addresses within the window before paying",
  independent: "a sale whose payer is none of the above; fundingChecked says whether funding data covered the whole window",
};

export function classifyDemand<E extends KitEntry>(entries: E[], ctx: DemandContext = {}) {
  const env = ctx.env ?? process.env;
  const seed = ctx.seed === undefined ? readDemandSeed() : ctx.seed;
  const days = windowDays(env, seed);
  const baseBuyer = configuredBaseBuyerAddress(env as NodeJS.ProcessEnv);
  const coverage: Record<string, FundingCoverage> = {};
  for (const [net, c] of Object.entries(seed?.coverage ?? {})) coverage[net] = { ranges: [...c.ranges], checkedPayers: c.checkedPayers };
  if (ctx.live && ctx.live.scannedTo >= ctx.live.fromBlock) {
    (coverage.celo ??= { ranges: [] }).ranges.push({ fromBlock: ctx.live.fromBlock, toBlock: ctx.live.scannedTo });
  }
  const result = classifyLedger(entries, {
    agentAddresses: [SELLER_PAY_TO, BASE_PAY_TO, ...(baseBuyer ? [baseBuyer] : [])],
    ownerAddresses: ownerAddresses(env),
    selfTestAddresses: [...(seed?.selfTestAddresses ?? []).map((s) => s.address), ...parseAddressList(env.LEDGER_SELF_TEST_ADDRESSES)],
    scheduledSellers: [DATA_SELLER_PAY_TO],
    fundings: [...(seed?.fundings ?? []), ...(ctx.live?.fundings ?? []).map((f) => ({ ...f, network: f.network ?? "celo" }))],
    windowDays: days,
    coverage,
    defaultNetwork: "celo",
  });
  const c = result.counts;
  const summary: DemandSummary = {
    windowDays: days,
    independent: { sales: c.independent, fundingChecked: c.independentFundingChecked, fundingUnchecked: c.independentFundingUnchecked, payers: c.independentPayers, earned: c.independentEarned },
    counts: c,
    byNetwork: result.byNetwork,
    rules: DEMAND_RULES,
    coverage: Object.fromEntries(Object.entries(coverage).map(([net, cv]) => [net, cv.ranges.map((r) => `blocks ${r.fromBlock}-${r.toBlock ?? "now"}`).join(", ")])),
    note: `Each payment is classified: self-test, own scheduled job, agent-funded (payer funded by the agent or owner within ${days} days), or independent. Funding is read from direct stablecoin transfers out of the agent's addresses${ownerAddresses(env).length ? " and the owner addresses" : ""}; funding through an intermediary wallet or in native gas is not detected, so an independent payer is "not funded by us", not proof of an unrelated customer.`,
  };
  return { entries: result.entries as Classified<E>[], summary };
}
