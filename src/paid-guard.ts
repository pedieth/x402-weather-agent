// Durable "already paid today" record for the daily Base data purchase.
//
// The onchain check (paidTodayBase, scanning Base from the first block of the
// UTC day) is the authority and is fail-safe: if Base cannot be read the run
// fails without paying and retries later. This guard is a second, cheaper
// line in front of it, so a restart can never pay the seller twice in one UTC
// day even if the chain scan were ever wrong again (2026-12-24: a block-time
// assumption made the scan cover ~1.5 h and a restart paid twice).
//
// Two records, either one blocks a purchase:
// 1. A small JSON file (AGENT_STATE_FILE, default in the OS temp dir) written
//    right after a Base purchase or a found payment. It survives a process
//    restart on the same disk; on hosts without a persistent disk (Render
//    free tier) it lasts until the instance is replaced.
// 2. The public daily job history on the scoreboard-data branch
//    (scoreboard/stats/daily-jobs.json, written by the scheduled scoreboard
//    workflow from the live /status). It survives redeploys and spin-downs;
//    it lags by up to a few hours, which the chain scan covers.
// A record that cannot be read never blocks anything and never allows a
// payment by itself: the chain check still runs and still fails safe.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RAW_BASE } from "./scoreboard.js";

export interface PaidRecord {
  tx: string;
  block: number;
  at?: string;
}

export interface PaidDayGuard {
  // The recorded payment for this UTC day (YYYY-MM-DD), or null.
  paidOn(date: string): Promise<PaidRecord | null>;
  // Remember that this UTC day is paid. Never throws.
  record(date: string, p: PaidRecord): void;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;

export const DEFAULT_STATE_FILE = join(tmpdir(), "x402-weather-agent-paid-days.json");

// File-backed record (plus memory, so a failed write still guards this process).
export function fileDayGuard(file: string = process.env.AGENT_STATE_FILE || DEFAULT_STATE_FILE, network = "base"): PaidDayGuard {
  const mem = new Map<string, PaidRecord>();
  const readAll = (): any => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) ?? {};
    } catch {
      return {};
    }
  };
  return {
    async paidOn(date) {
      const hit = mem.get(date);
      if (hit) return hit;
      const r = readAll()?.[network];
      if (r && r.date === date && typeof r.tx === "string") return { tx: r.tx, block: Number(r.block) || 0, at: typeof r.at === "string" ? r.at : undefined };
      return null;
    },
    record(date, p) {
      if (!DATE_RE.test(date)) return;
      mem.set(date, p);
      try {
        const all = readAll();
        all[network] = { date, tx: p.tx, block: p.block, ...(p.at ? { at: p.at } : {}) };
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
        renameSync(tmp, file);
      } catch {}
    },
  };
}

// The Base purchase recorded for `date` in the public daily job history, or
// null when there is none or the file cannot be read (never throws).
export async function dataBranchPaidOn(
  date: string,
  network = "base",
  opts: { fetch?: typeof fetch; url?: string; timeoutMs?: number } = {},
): Promise<PaidRecord | null> {
  if (!DATE_RE.test(date)) return null;
  try {
    const doFetch = opts.fetch ?? fetch;
    const url = opts.url ?? `${RAW_BASE}/stats/daily-jobs.json`;
    const res = await doFetch(`${url}?t=${Date.now()}`, { signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000) });
    if (!res.ok) return null;
    return paidOnFromHistory(await res.json(), date, network);
  } catch {
    return null;
  }
}

// Pure: the paid purchase for `network` on `date` in a daily-jobs.json body.
export function paidOnFromHistory(body: any, date: string, network = "base"): PaidRecord | null {
  const purchases = body?.days?.[date]?.job?.purchases;
  if (!Array.isArray(purchases)) return null;
  for (const p of purchases) {
    if (p?.network !== network) continue;
    if (p?.status !== "paid" && p?.status !== "already-paid") continue;
    if (typeof p?.tx !== "string" || !TX_RE.test(p.tx)) continue;
    return { tx: p.tx, block: Number(p.block) || 0, at: typeof p.at === "string" ? p.at : undefined };
  }
  return null;
}

// The production guard: the local file first, then the public history.
export function productionBaseGuard(file?: string): PaidDayGuard {
  const local = fileDayGuard(file, "base");
  return {
    async paidOn(date) {
      return (await local.paidOn(date)) ?? (await dataBranchPaidOn(date, "base"));
    },
    record: (date, p) => local.record(date, p),
  };
}
