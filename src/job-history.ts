// Daily job history, persisted without a database or a token on the host.
//
// The daily x402 purchase result (with its delivery check) and the snapshot
// commit results live in the web process's memory, so a restart or a
// free-tier spin-down loses them (/status says "Results are kept in memory
// only"). The scheduled scoreboard job (.github/workflows/scoreboard.yml,
// step 6 of src/scoreboard-job.ts) already reads the live /stats and commits
// to the public scoreboard-data branch with the workflow's own GITHUB_TOKEN;
// it now also reads the live /status and merges `lastJob` and `commits` into
// scoreboard/stats/daily-jobs.json, one entry per UTC day. Same pattern as
// usage.json: public data only (tx hashes, statuses, URL-free errors), never
// a key, an IP or a request.
//
// Merge rules (the file is only ever improved, never downgraded):
//   job:     a "paid" or "failed" result, or one with a delivery check, is
//            never replaced by an "already-paid" (a later boot that only saw
//            the payment on chain) or "skipped" one for the same day.
//   commits: per chain and commit day, a committed/already-committed result
//            is never replaced by a failed one.
// Only the newest JOB_HISTORY_KEEP_DAYS days are kept.

export const JOB_HISTORY_KEEP_DAYS = 120;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;
const clip = (v: unknown, max: number): string | undefined => (typeof v === "string" ? v.slice(0, max) : undefined);
const isoOk = (v: unknown) => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));

export interface JobEntry {
  status: "paid" | "already-paid" | "failed" | "skipped";
  at: string;
  tx?: string;
  block?: number;
  cities?: number;
  delivery?: { status: "ok" | "failed" | "unchecked"; reason?: string; checkedAt?: string };
  error?: string;
  reason?: string;
  // One entry per network (the job pays once per network per UTC day).
  purchases?: PurchaseEntry[];
}
export interface PurchaseEntry {
  network: "celo" | "base";
  status: "paid" | "already-paid" | "failed" | "skipped";
  at?: string;
  tx?: string;
  block?: number;
  delivery?: { status: "ok" | "failed" | "unchecked"; reason?: string; checkedAt?: string };
  error?: string;
  reason?: string;
}
export interface CommitEntry {
  status: "committed" | "already-committed" | "no-snapshot" | "all-closed" | "too-late" | "failed";
  tx?: string;
  error?: string;
  at?: string;
}
export interface DayEntry {
  job?: JobEntry;
  commits?: { base?: CommitEntry; celo?: CommitEntry };
}
export interface JobHistoryFile {
  version: 1;
  updatedAt: string;
  days: Record<string, DayEntry>;
}

const JOB_STATUSES = new Set(["paid", "already-paid", "failed", "skipped"]);
const COMMIT_STATUSES = new Set(["committed", "already-committed", "no-snapshot", "all-closed", "too-late", "failed"]);
const DELIVERY_STATUSES = new Set(["ok", "failed", "unchecked"]);

// A job report as /status shows it -> the entry kept, or undefined.
export function parseJob(v: any): { date: string; entry: JobEntry } | undefined {
  if (!v || typeof v !== "object" || !DATE_RE.test(v.date ?? "") || !JOB_STATUSES.has(v.status) || !isoOk(v.at)) return undefined;
  const entry: JobEntry = { status: v.status, at: v.at };
  if (typeof v.tx === "string" && TX_RE.test(v.tx)) entry.tx = v.tx;
  if (Number.isSafeInteger(v.block) && v.block > 0) entry.block = v.block;
  if (Number.isSafeInteger(v.cities) && v.cities >= 0 && v.cities < 1000) entry.cities = v.cities;
  if (v.delivery && DELIVERY_STATUSES.has(v.delivery.status)) {
    entry.delivery = { status: v.delivery.status, ...(clip(v.delivery.reason, 200) ? { reason: clip(v.delivery.reason, 200) } : {}), ...(isoOk(v.delivery.checkedAt) ? { checkedAt: v.delivery.checkedAt } : {}) };
  }
  const error = clip(v.error, 200);
  if (error) entry.error = error;
  const reason = clip(v.reason, 200);
  if (reason) entry.reason = reason;
  if (Array.isArray(v.purchases)) {
    const purchases = v.purchases.slice(0, 4).map(parsePurchase).filter((p: PurchaseEntry | undefined): p is PurchaseEntry => !!p);
    if (purchases.length) entry.purchases = purchases;
  }
  return { date: v.date, entry };
}

const PURCHASE_NETWORKS = new Set(["celo", "base"]);
function parsePurchase(v: any): PurchaseEntry | undefined {
  if (!v || typeof v !== "object" || !PURCHASE_NETWORKS.has(v.network) || !JOB_STATUSES.has(v.status)) return undefined;
  const p: PurchaseEntry = { network: v.network, status: v.status };
  if (isoOk(v.at)) p.at = v.at;
  if (typeof v.tx === "string" && TX_RE.test(v.tx)) p.tx = v.tx;
  if (Number.isSafeInteger(v.block) && v.block > 0) p.block = v.block;
  if (v.delivery && DELIVERY_STATUSES.has(v.delivery.status)) {
    p.delivery = { status: v.delivery.status, ...(clip(v.delivery.reason, 200) ? { reason: clip(v.delivery.reason, 200) } : {}), ...(isoOk(v.delivery.checkedAt) ? { checkedAt: v.delivery.checkedAt } : {}) };
  }
  const error = clip(v.error, 200);
  if (error) p.error = error;
  const reason = clip(v.reason, 200);
  if (reason) p.reason = reason;
  return p;
}

export function parseCommit(v: any): { day: string; entry: CommitEntry } | undefined {
  if (!v || typeof v !== "object" || !DATE_RE.test(v.day ?? "") || !COMMIT_STATUSES.has(v.status)) return undefined;
  const entry: CommitEntry = { status: v.status };
  if (typeof v.tx === "string" && TX_RE.test(v.tx)) entry.tx = v.tx;
  const error = clip(v.error, 200);
  if (error) entry.error = error;
  if (isoOk(v.at)) entry.at = v.at;
  return { day: v.day, entry };
}

const jobRank = (j: JobEntry) => (j.status === "paid" || j.status === "failed" || j.delivery ? 2 : 1);
const commitDone = (c: CommitEntry) => c.status === "committed" || c.status === "already-committed";

export function parseJobHistory(v: any): JobHistoryFile | undefined {
  if (!v || typeof v !== "object" || v.version !== 1 || !isoOk(v.updatedAt) || !v.days || typeof v.days !== "object" || Array.isArray(v.days)) return undefined;
  const days: Record<string, DayEntry> = {};
  const entries = Object.entries(v.days as Record<string, any>);
  if (entries.length > JOB_HISTORY_KEEP_DAYS + 10) return undefined;
  for (const [d, e] of entries) {
    if (!DATE_RE.test(d) || !e || typeof e !== "object") return undefined;
    const out: DayEntry = {};
    if (e.job !== undefined) {
      const j = parseJob({ ...e.job, date: d });
      if (!j) return undefined;
      out.job = j.entry;
    }
    if (e.commits !== undefined) {
      out.commits = {};
      for (const chain of ["base", "celo"] as const) {
        if (e.commits?.[chain] === undefined) continue;
        const c = parseCommit({ ...e.commits[chain], day: d });
        if (!c) return undefined;
        out.commits[chain] = c.entry;
      }
    }
    days[d] = out;
  }
  return { version: 1, updatedAt: v.updatedAt, days };
}

// Merge what /status shows now into the file (pure).
export function mergeJobHistory(prev: JobHistoryFile | null, status: any, now: number): JobHistoryFile {
  const days: Record<string, DayEntry> = structuredClone(prev?.days ?? {});
  const job = parseJob(status?.lastJob);
  if (job) {
    const cur = days[job.date]?.job;
    if (!cur || jobRank(job.entry) >= jobRank(cur)) (days[job.date] ??= {}).job = job.entry;
  }
  for (const chain of ["base", "celo"] as const) {
    const c = parseCommit(status?.commits?.[chain]);
    if (!c) continue;
    const day = (days[c.day] ??= {});
    const cur = day.commits?.[chain];
    if (cur && commitDone(cur) && !commitDone(c.entry)) continue;
    day.commits = { ...(day.commits ?? {}), [chain]: c.entry };
  }
  const kept = Object.keys(days).sort().slice(-JOB_HISTORY_KEEP_DAYS);
  return { version: 1, updatedAt: new Date(now).toISOString(), days: Object.fromEntries(kept.map((d) => [d, days[d]])) };
}
