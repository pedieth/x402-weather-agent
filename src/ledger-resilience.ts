// Resilience helpers for /ledger: retry with exponential backoff, a JSON-RPC
// client that falls back across several public endpoints, and a last-good
// store (memory + optional disk file + a committed seed) so the ledger keeps
// showing both networks, marked "as of <time> UTC", when every upstream fails.
//
// Nothing here signs or sends a transaction; it only reads public chain data.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { LedgerEntry } from "./ledger.js";
import type { FundingEvent } from "./kit.js";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface RetryOptions {
  retries?: number; // extra attempts after the first (default 2)
  baseMs?: number; // first backoff delay (default 200 ms), doubled each time
  maxMs?: number; // cap per delay (default 2,000 ms)
  sleep?: (ms: number) => Promise<void>;
}

// Runs fn, retrying with exponential backoff (base, 2x base, 4x base ...).
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? 2;
  const base = opts.baseMs ?? 200;
  const max = opts.maxMs ?? 2000;
  const wait = opts.sleep ?? sleep;
  let last: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      last = e;
      if (attempt < retries) await wait(Math.min(max, base * 2 ** attempt));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

// Comma-separated env list with a default; blank entries dropped.
export function envList(value: string | undefined, fallback: string[]): string[] {
  const list = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : fallback;
}

export function envInt(value: string | undefined, fallback: number, min = 0): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

// A JSON-RPC client over several endpoints: each call tries the endpoints in
// order (starting from the last one that worked), and the whole round is
// retried with backoff. `acceptNull: false` treats a null result as a miss and
// moves on (some public nodes answer null for receipts they pruned).
export class RpcPool {
  private preferred = 0;
  constructor(
    readonly urls: string[],
    private opts: { fetch?: typeof fetch; timeoutMs?: number; retry?: RetryOptions } = {},
  ) {
    if (!urls.length) throw new Error("RpcPool needs at least one url");
  }

  get lastHost(): string {
    try {
      return new URL(this.urls[this.preferred]).host;
    } catch {
      return this.urls[this.preferred];
    }
  }

  async call<T = any>(method: string, params: unknown[], callOpts: { acceptNull?: boolean } = {}): Promise<T> {
    const f = this.opts.fetch ?? fetch;
    const timeoutMs = this.opts.timeoutMs ?? 8000;
    return withRetry(async () => {
      let lastErr: unknown = new Error("no endpoint answered");
      for (let k = 0; k < this.urls.length; k++) {
        const i = (this.preferred + k) % this.urls.length;
        try {
          const res = await f(this.urls[i], {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) throw new Error(`${method} answered HTTP ${res.status}`);
          const body: any = await res.json();
          if (body?.error) throw new Error(`${method}: ${String(body.error?.message ?? body.error).slice(0, 120)}`);
          if (body?.result == null && callOpts.acceptNull === false) throw new Error(`${method}: null result`);
          this.preferred = i;
          return body.result as T;
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr;
    }, this.opts.retry);
  }
}

// ---- last-good store ----

export interface NetworkSnapshot {
  wallet: string;
  asOf: string; // ISO time the data was last read in full
  scannedTo?: string; // last block covered (decimal string), for incremental scans
  buyer?: string; // Base only: buyer address the scan covers ("" = wallet only)
  entries: LedgerEntry[]; // full list, newest first
  // Celo only, since the demand classifier: transfers out of the agent wallet
  // that were not x402 purchases, and the first block they are recorded from.
  fundings?: FundingEvent[];
  fundingsFrom?: string;
}

export interface SnapshotFile {
  celo?: NetworkSnapshot;
  base?: NetworkSnapshot;
}

export const DEFAULT_SEED_FILE = resolve(process.cwd(), "data/ledger-seed.json");
export const DEFAULT_CACHE_FILE = resolve(process.cwd(), ".data/ledger-cache.json");

function readJson(path: string | null | undefined): SnapshotFile | null {
  if (!path) return null;
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return v && typeof v === "object" ? (v as SnapshotFile) : null;
  } catch {
    return null;
  }
}

const valid = (s: any): s is NetworkSnapshot => !!s && typeof s.wallet === "string" && typeof s.asOf === "string" && Array.isArray(s.entries) && !Number.isNaN(Date.parse(s.asOf));

// Keeps the newest good snapshot per network in memory and, when a file is
// configured, on disk. On first use it loads the disk file and the committed
// seed and keeps whichever is newer. Disk errors are ignored (read-only or
// ephemeral disks just mean memory only).
export class LastGoodStore {
  private mem: SnapshotFile = {};
  private loaded = false;
  constructor(private opts: { file?: string | null; seed?: string | SnapshotFile | null } = {}) {}

  private load() {
    if (this.loaded) return;
    this.loaded = true;
    const seed = typeof this.opts.seed === "string" ? readJson(this.opts.seed) : this.opts.seed ?? null;
    const disk = readJson(this.opts.file);
    for (const net of ["celo", "base"] as const) {
      const cands = [seed?.[net], disk?.[net]].filter(valid);
      cands.sort((a, b) => Date.parse(b.asOf) - Date.parse(a.asOf));
      if (cands[0]) this.mem[net] = cands[0];
    }
  }

  get(net: "celo" | "base", wallet?: string): NetworkSnapshot | null {
    this.load();
    const s = this.mem[net];
    if (!s) return null;
    if (wallet && s.wallet.toLowerCase() !== wallet.toLowerCase()) return null;
    return s;
  }

  put(net: "celo" | "base", snap: NetworkSnapshot) {
    this.load();
    this.mem[net] = snap;
    if (!this.opts.file) return;
    try {
      mkdirSync(dirname(this.opts.file), { recursive: true });
      const tmp = `${this.opts.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.mem));
      renameSync(tmp, this.opts.file);
    } catch {
      // memory only
    }
  }
}

// The process-wide store. LEDGER_CACHE_FILE=off keeps it in memory only;
// LEDGER_SEED_FILE=off skips the committed seed.
let defaultStore: LastGoodStore | null = null;
export function ledgerStore(): LastGoodStore {
  if (!defaultStore) {
    const file = process.env.LEDGER_CACHE_FILE === "off" ? null : process.env.LEDGER_CACHE_FILE || DEFAULT_CACHE_FILE;
    const seed = process.env.LEDGER_SEED_FILE === "off" ? null : process.env.LEDGER_SEED_FILE || DEFAULT_SEED_FILE;
    defaultStore = new LastGoodStore({ file, seed });
  }
  return defaultStore;
}
export function setLedgerStore(store: LastGoodStore | null) {
  defaultStore = store;
}

// "2026-12-23 08:15 UTC"
export function utcStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
