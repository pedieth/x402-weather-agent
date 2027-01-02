// Ledger honesty: who actually paid.
//
// A raw count of x402 settlements overstates demand when the agent pays
// itself, when its own scheduled job is most of the traffic, or when a
// "third-party" buyer was funded by the agent minutes before it bought.
// Every ledger entry gets exactly one class:
//
//   self-test          the payer is the agent, its owner, or a declared test
//                      wallet; or an agent purchase outside its scheduled job
//                      (a manual run)
//   own-scheduled-job  a purchase the agent's own scheduled job made
//   agent-funded       a sale whose payer received funds from the agent or
//                      owner addresses within `windowDays` before paying
//   independent        a sale whose payer is none of the above
//
// Purchases are never independent: they are the agent spending, not demand.
// An independent sale also says whether its funding check was complete
// (`fundingChecked`): the funding data must cover the window before the
// payment on that network, or the payer must have been checked by hand.
import type { Address } from "viem";
import type { FundingEvent, LedgerEntry } from "./ledger.js";

export type PaymentClass = "self-test" | "own-scheduled-job" | "agent-funded" | "independent";

export const PAYMENT_CLASSES: readonly PaymentClass[] = ["self-test", "own-scheduled-job", "agent-funded", "independent"];

export interface FundingCoverage {
  // Block ranges over which the funding events are complete (toBlock
  // omitted = up to now). Touching or overlapping ranges are merged.
  ranges: { fromBlock: number; toBlock?: number }[];
  // Payers whose funding was checked by hand over their whole window.
  checkedPayers?: string[];
}

// True when [from, to] lies inside one merged coverage range.
export function coversBlocks(cov: FundingCoverage | undefined, from: number, to: number): boolean {
  if (!cov) return false;
  const rs = [...cov.ranges].sort((a, b) => a.fromBlock - b.fromBlock);
  const merged: { fromBlock: number; toBlock: number }[] = [];
  for (const r of rs) {
    const end = r.toBlock ?? Number.MAX_SAFE_INTEGER;
    const last = merged[merged.length - 1];
    if (last && r.fromBlock <= last.toBlock + 1) last.toBlock = Math.max(last.toBlock, end);
    else merged.push({ fromBlock: r.fromBlock, toBlock: end });
  }
  return merged.some((r) => r.fromBlock <= from && to <= r.toBlock);
}

export interface ClassifyOptions {
  agentAddresses: string[];
  ownerAddresses?: string[];
  selfTestAddresses?: string[];
  // Sellers the agent's own scheduled job pays.
  scheduledSellers?: string[];
  fundings?: FundingEvent[];
  windowDays?: number; // default 7
  // Per network; entries without a network are `defaultNetwork`.
  blocksPerDay?: Record<string, number>;
  coverage?: Record<string, FundingCoverage>;
  defaultNetwork?: string; // default "celo"
}

export type Classified<E extends LedgerEntry = LedgerEntry> = E & {
  class: PaymentClass;
  classReason: string;
  fundingChecked?: boolean;
};

export const DEFAULT_WINDOW_DAYS = 7;
export const DEFAULT_BLOCKS_PER_DAY: Record<string, number> = { celo: 86_400, base: 43_200 };

const lc = (xs: string[] | undefined) => new Set((xs ?? []).map((x) => x.toLowerCase()));

export function createClassifier(opts: ClassifyOptions) {
  const agent = lc(opts.agentAddresses);
  const owner = lc(opts.ownerAddresses);
  const tests = lc(opts.selfTestAddresses);
  const scheduled = lc(opts.scheduledSellers);
  const funders = new Set([...agent, ...owner]);
  const windowDays = opts.windowDays ?? DEFAULT_WINDOW_DAYS;
  const bpd = { ...DEFAULT_BLOCKS_PER_DAY, ...(opts.blocksPerDay ?? {}) };
  const defNet = opts.defaultNetwork ?? "celo";
  // Funding events into each payer, by network.
  const into = new Map<string, FundingEvent[]>();
  for (const f of opts.fundings ?? []) {
    if (!funders.has(f.from.toLowerCase())) continue;
    const k = `${f.network ?? defNet}:${f.to.toLowerCase()}`;
    (into.get(k) ?? into.set(k, []).get(k)!).push(f);
  }

  return function classify<E extends LedgerEntry>(e: E): Classified<E> {
    const net = e.network ?? defNet;
    const cp = e.counterparty.toLowerCase();
    if (e.kind === "purchase") {
      if (scheduled.has(cp)) return { ...e, class: "own-scheduled-job", classReason: "the agent's own scheduled purchase" };
      if (agent.has(cp) || owner.has(cp)) return { ...e, class: "self-test", classReason: "the agent paid its own or its owner's address" };
      return { ...e, class: "self-test", classReason: "an agent purchase outside its scheduled job (manual run)" };
    }
    if (agent.has(cp)) return { ...e, class: "self-test", classReason: "payer is the agent wallet" };
    if (owner.has(cp)) return { ...e, class: "self-test", classReason: "payer is an owner address" };
    if (tests.has(cp)) return { ...e, class: "self-test", classReason: "payer is a declared test wallet" };
    const window = Math.round(windowDays * (bpd[net] ?? bpd[defNet] ?? 86_400));
    const hit = (into.get(`${net}:${cp}`) ?? []).find((f) => f.block <= e.block && e.block - f.block <= window);
    if (hit) {
      const by = agent.has(hit.from.toLowerCase()) ? "the agent" : "an owner address";
      return { ...e, class: "agent-funded", classReason: `payer was funded by ${by} ${Math.max(0, e.block - hit.block)} blocks before paying (tx ${hit.tx})` };
    }
    const cov = opts.coverage?.[net];
    const checked = !!cov && ((cov.checkedPayers ?? []).some((p) => p.toLowerCase() === cp) || coversBlocks(cov, e.block - window, e.block));
    return {
      ...e,
      class: "independent",
      classReason: checked
        ? `no funding from the agent or owner in the ${windowDays} days before paying`
        : `no funding from the agent or owner found, but funding data does not cover the ${windowDays} days before this payment on ${net}`,
      fundingChecked: checked,
    };
  };
}

export interface DemandCounts {
  total: number;
  selfTest: number;
  ownScheduledJob: number;
  agentFunded: number;
  independent: number;
  // Of the independent sales: funding check complete / not complete.
  independentFundingChecked: number;
  independentFundingUnchecked: number;
  independentPayers: number;
  independentEarned: string;
}

export function countClasses(entries: Classified[]): DemandCounts {
  const ind = entries.filter((e) => e.class === "independent");
  const earned = ind.reduce((s, e) => s + BigInt(Math.round(Number(e.amount) * 1e6)), 0n);
  return {
    total: entries.length,
    selfTest: entries.filter((e) => e.class === "self-test").length,
    ownScheduledJob: entries.filter((e) => e.class === "own-scheduled-job").length,
    agentFunded: entries.filter((e) => e.class === "agent-funded").length,
    independent: ind.length,
    independentFundingChecked: ind.filter((e) => e.fundingChecked).length,
    independentFundingUnchecked: ind.filter((e) => !e.fundingChecked).length,
    independentPayers: new Set(ind.map((e) => e.counterparty.toLowerCase())).size,
    independentEarned: (Number(earned) / 1e6).toFixed(2),
  };
}

export function classifyLedger<E extends LedgerEntry>(entries: E[], opts: ClassifyOptions) {
  const classify = createClassifier(opts);
  const out = entries.map(classify);
  const byNetwork: Record<string, DemandCounts> = {};
  const nets = [...new Set(out.map((e) => e.network ?? opts.defaultNetwork ?? "celo"))];
  for (const n of nets) byNetwork[n] = countClasses(out.filter((e) => (e.network ?? opts.defaultNetwork ?? "celo") === n));
  return { entries: out, counts: countClasses(out), byNetwork, windowDays: opts.windowDays ?? DEFAULT_WINDOW_DAYS };
}

export function parseAddressList(raw: string | undefined): Address[] {
  return String(raw ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^0x[0-9a-fA-F]{40}$/.test(s)) as Address[];
}
