// Free-route usage counter (GET /stats).
//
// Counts requests per free route (/settlement, /settlement/today,
// /settlement/cities, /settlement/history, /weather, /sample), MCP calls by
// tool name, and 429 answers per route. Privacy: no IP address is stored or
// logged. The only per-client state is today's set of salted hashes used to
// count distinct clients: sha256(random salt + client address), truncated, the
// salt made fresh in memory each UTC day and never written anywhere. At the end
// of the day the set is dropped and only its size is kept. Hashes are never
// exposed, persisted, or comparable across days or restarts.
//
// Persistence (Render's disk is wiped on every deploy and restart): the
// scheduled scoreboard job (.github/workflows/scoreboard.yml, src/scoreboard-job.ts)
// fetches GET /stats and merges its `live` block into
// scoreboard/stats/usage.json on the public scoreboard-data branch, with the
// workflow's own GITHUB_TOKEN. No token or database on the web service. The
// file keeps finished boots in `closed` and the latest boot in `current`
// (keyed by a random bootId), so a snapshot taken twice in one boot never
// double-counts, and a restart moves the old boot into `closed`. On boot the
// service reads the file back (raw.githubusercontent.com) and shows
// file + since-boot. Requests between the last snapshot and a restart are lost;
// /stats says when the last snapshot was taken.

import { createHash, randomBytes } from "node:crypto";
import { CLIENT_OTHER, CLIENT_PREFIX, MAX_CLIENT_NAMES, isAttributionKey, summarizeAttribution, type AttributionSummary } from "./attribution.js";

export type Counts = Record<string, number>;
export interface DayUsage {
  requests: Counts;
  uniqueClients: number; // distinct clients that day (approximate across restarts)
}
export interface UsageBlock {
  totals: Counts;
  days: Record<string, DayUsage>; // UTC date -> usage
}
export interface UsageLive extends UsageBlock {
  bootId: string;
  bootedAt: string;
}
export interface UsageFile {
  version: 1;
  since: string; // first boot ever counted
  updatedAt: string;
  closed: UsageBlock; // all finished boots, summed
  current: UsageLive | null; // the boot seen by the latest snapshot
}

export const USAGE_KEEP_DAYS = 90;
export const USAGE_MAX_UNIQUES_PER_DAY = 100_000;
export const USAGE_SHOWN_DAYS = 30;
const KEY_RE = /^[a-z0-9][a-z0-9:_/.-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_KEYS = 200;

export const RATE_LIMITED_PREFIX = "429:";
// MCP tools/call with a name the server does not know: "unknown_tool:<name>",
// the name sanitized (lowercase, [a-z0-9_.-], at most 40 characters) and
// capped at MAX_UNKNOWN_TOOL_NAMES distinct names (the rest are counted as
// "unknown_tool:_other"), so clients cannot grow the counters without bound
// or push the saved file past MAX_KEYS. Shown in /stats as unknownTools, not
// as requests (each such call is already counted once as mcp:unknown_tool).
export const UNKNOWN_TOOL_PREFIX = "unknown_tool:";
export const MAX_UNKNOWN_TOOL_NAMES = 25;
export const UNKNOWN_TOOL_OTHER = `${UNKNOWN_TOOL_PREFIX}_other`;
export function sanitizeToolName(name: unknown): string {
  const s = String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 40);
  return s || "_empty";
}
export const unknownToolKey = (name: unknown) => `${UNKNOWN_TOOL_PREFIX}${sanitizeToolName(name)}`;

// Folds unknown-tool names beyond the cap (smallest counts first) into
// "unknown_tool:_other". Other keys are untouched.
function capPrefixed(c: Counts, prefix: string, otherKey: string, max: number): Counts {
  const named = Object.entries(c).filter(([k]) => k.startsWith(prefix) && k !== otherKey);
  if (named.length <= max) return c;
  const keep = new Set(named.sort(([ka, a], [kb, b]) => b - a || ka.localeCompare(kb)).slice(0, max).map(([k]) => k));
  const out: Counts = {};
  for (const [k, v] of Object.entries(c)) {
    if (k.startsWith(prefix) && k !== otherKey && !keep.has(k)) out[otherKey] = (out[otherKey] ?? 0) + v;
    else out[k] = (out[k] ?? 0) + v;
  }
  return out;
}
export function capUnknownTools(c: Counts, max = MAX_UNKNOWN_TOOL_NAMES): Counts {
  return capPrefixed(c, UNKNOWN_TOOL_PREFIX, UNKNOWN_TOOL_OTHER, max);
}
// Same cap for MCP client names (src/attribution.ts), so the saved file stays small.
export function capClientNames(c: Counts, max = MAX_CLIENT_NAMES): Counts {
  return capPrefixed(c, CLIENT_PREFIX, CLIENT_OTHER, max);
}
const capAll = (c: Counts) => capClientNames(capUnknownTools(c));

export const emptyBlock = (): UsageBlock => ({ totals: {}, days: {} });

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function addCounts(a: Counts, b: Counts): Counts {
  const out: Counts = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
  return out;
}
function maxCounts(a: Counts, b: Counts): Counts {
  const out: Counts = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] ?? 0, v);
  return out;
}
const sortKeys = (c: Counts): Counts => Object.fromEntries(Object.entries(c).sort(([a], [b]) => a.localeCompare(b)));

function trimDays(days: Record<string, DayUsage>, keep = USAGE_KEEP_DAYS): Record<string, DayUsage> {
  const dates = Object.keys(days).sort();
  const kept = dates.slice(Math.max(0, dates.length - keep));
  return Object.fromEntries(kept.map((d) => [d, { requests: sortKeys(days[d].requests), uniqueClients: days[d].uniqueClients }]));
}

export function addBlocks(a: UsageBlock, b: UsageBlock): UsageBlock {
  const days: Record<string, DayUsage> = {};
  for (const src of [a.days, b.days]) {
    for (const [d, u] of Object.entries(src)) {
      const cur = days[d] ?? { requests: {}, uniqueClients: 0 };
      days[d] = { requests: addCounts(cur.requests, u.requests), uniqueClients: cur.uniqueClients + u.uniqueClients };
    }
  }
  for (const d of Object.keys(days)) days[d] = { requests: capAll(days[d].requests), uniqueClients: days[d].uniqueClients };
  return { totals: sortKeys(capAll(addCounts(a.totals, b.totals))), days: trimDays(days) };
}

// Same boot seen twice: counters only grow, so take the larger of each.
function maxBlocks(a: UsageBlock, b: UsageBlock): UsageBlock {
  const days: Record<string, DayUsage> = { ...a.days };
  for (const [d, u] of Object.entries(b.days)) {
    const cur = days[d];
    days[d] = cur ? { requests: maxCounts(cur.requests, u.requests), uniqueClients: Math.max(cur.uniqueClients, u.uniqueClients) } : u;
  }
  return { totals: sortKeys(maxCounts(a.totals, b.totals)), days: trimDays(days) };
}

// ------------------------------------------------------------ validation
// Both the job (reading the live service) and the service (reading the file
// back) parse untrusted JSON with these; anything malformed is rejected whole.

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function parseCounts(v: unknown): Counts | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_KEYS) return undefined;
  const out: Counts = {};
  for (const [k, n] of entries) {
    if (!KEY_RE.test(k) || !isCount(n)) return undefined;
    out[k] = n;
  }
  return out;
}
function parseBlock(v: any): UsageBlock | undefined {
  if (!v || typeof v !== "object") return undefined;
  const totals = parseCounts(v.totals);
  if (!totals || !v.days || typeof v.days !== "object" || Array.isArray(v.days)) return undefined;
  const days: Record<string, DayUsage> = {};
  const entries = Object.entries(v.days as Record<string, any>);
  if (entries.length > 400) return undefined;
  for (const [d, u] of entries) {
    const requests = parseCounts(u?.requests);
    if (!DATE_RE.test(d) || !requests || !isCount(u?.uniqueClients)) return undefined;
    days[d] = { requests, uniqueClients: u.uniqueClients };
  }
  return { totals, days };
}
const isIso = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));
export function parseLive(v: any): UsageLive | undefined {
  const block = parseBlock(v);
  if (!block || typeof v.bootId !== "string" || !/^[a-f0-9]{16,64}$/.test(v.bootId) || !isIso(v.bootedAt)) return undefined;
  return { bootId: v.bootId, bootedAt: v.bootedAt, ...block };
}
export function parseUsageFile(v: any): UsageFile | undefined {
  if (!v || typeof v !== "object" || v.version !== 1 || !isIso(v.since) || !isIso(v.updatedAt)) return undefined;
  const closed = parseBlock(v.closed);
  if (!closed) return undefined;
  let current: UsageLive | null = null;
  if (v.current !== null) {
    const c = parseLive(v.current);
    if (!c) return undefined;
    current = c;
  }
  return { version: 1, since: v.since, updatedAt: v.updatedAt, closed, current };
}

// Merge one reading of the live service into the persisted file (pure).
export function mergeUsage(prev: UsageFile | null, live: UsageLive, now: number): UsageFile {
  const updatedAt = new Date(now).toISOString();
  if (!prev) return { version: 1, since: live.bootedAt, updatedAt, closed: emptyBlock(), current: { ...live, ...addBlocks(emptyBlock(), live) } };
  const since = Date.parse(live.bootedAt) < Date.parse(prev.since) ? live.bootedAt : prev.since;
  if (prev.current && prev.current.bootId === live.bootId) {
    return { version: 1, since, updatedAt, closed: prev.closed, current: { bootId: live.bootId, bootedAt: live.bootedAt, ...maxBlocks(prev.current, live) } };
  }
  const closed = prev.current ? addBlocks(prev.closed, prev.current) : prev.closed;
  return { version: 1, since, updatedAt, closed, current: { bootId: live.bootId, bootedAt: live.bootedAt, ...addBlocks(emptyBlock(), live) } };
}

// What the file holds that is not part of the given boot.
export function persistedBase(file: UsageFile | null, bootId: string): UsageBlock {
  if (!file) return emptyBlock();
  return file.current && file.current.bootId !== bootId ? addBlocks(file.closed, file.current) : file.closed;
}

// ------------------------------------------------------------ counter

export class UsageCounter {
  readonly bootId: string;
  readonly bootedAt: string;
  private totals: Counts = {};
  private days: Record<string, DayUsage> = {};
  private uniqDay = "";
  private salt: Buffer = Buffer.alloc(0);
  private seen = new Set<string>();

  constructor(private readonly now: () => number = Date.now, opts: { bootId?: string; maxUniques?: number } = {}) {
    this.bootId = opts.bootId ?? randomBytes(12).toString("hex");
    this.bootedAt = new Date(now()).toISOString();
    this.maxUniques = opts.maxUniques ?? USAGE_MAX_UNIQUES_PER_DAY;
  }
  private readonly maxUniques: number;

  // key: a route key from the fixed set the app uses. client: the request's
  // client address, hashed on the spot and never kept in the clear.
  record(key: string, client?: string): void {
    if (!KEY_RE.test(key)) return;
    if (key.startsWith(UNKNOWN_TOOL_PREFIX) && !(key in this.totals) && Object.keys(this.totals).filter((k) => k.startsWith(UNKNOWN_TOOL_PREFIX) && k !== UNKNOWN_TOOL_OTHER).length >= MAX_UNKNOWN_TOOL_NAMES) key = UNKNOWN_TOOL_OTHER;
    if (key.startsWith(CLIENT_PREFIX) && !(key in this.totals) && Object.keys(this.totals).filter((k) => k.startsWith(CLIENT_PREFIX) && k !== CLIENT_OTHER).length >= MAX_CLIENT_NAMES) key = CLIENT_OTHER;
    const t = this.now();
    const day = utcDay(t);
    if (day !== this.uniqDay) {
      this.uniqDay = day;
      this.salt = randomBytes(16);
      this.seen = new Set();
    }
    if (!(key in this.totals) && Object.keys(this.totals).length >= MAX_KEYS) return;
    this.totals[key] = (this.totals[key] ?? 0) + 1;
    const d = (this.days[day] ??= { requests: {}, uniqueClients: 0 });
    d.requests[key] = (d.requests[key] ?? 0) + 1;
    if (client && this.seen.size < this.maxUniques) {
      const h = createHash("sha256").update(this.salt).update(client).digest("hex").slice(0, 16);
      if (!this.seen.has(h)) {
        this.seen.add(h);
        d.uniqueClients = this.seen.size;
      }
    }
    if (Object.keys(this.days).length > USAGE_KEEP_DAYS + 5) this.days = trimDays(this.days);
  }

  live(): UsageLive {
    return { bootId: this.bootId, bootedAt: this.bootedAt, totals: sortKeys({ ...this.totals }), days: trimDays(this.days) };
  }
}

// ------------------------------------------------------------ /stats view

export interface UsageSummary {
  requests: number;
  byRoute: Counts;
  rateLimited: Counts;
  // Unknown MCP tool names clients called (sanitized), with counts.
  unknownTools: Counts;
  // Per-directory attribution (src/attribution.ts); not counted in requests.
  attribution: AttributionSummary;
}
export function summarize(c: Counts): UsageSummary {
  const byRoute: Counts = {};
  const rateLimited: Counts = {};
  const unknownTools: Counts = {};
  let requests = 0;
  for (const [k, n] of Object.entries(c)) {
    if (isAttributionKey(k)) continue;
    if (k.startsWith(RATE_LIMITED_PREFIX)) rateLimited[k.slice(RATE_LIMITED_PREFIX.length)] = n;
    else if (k.startsWith(UNKNOWN_TOOL_PREFIX)) unknownTools[k.slice(UNKNOWN_TOOL_PREFIX.length)] = n;
    else {
      byRoute[k] = n;
      requests += n;
    }
  }
  return { requests, byRoute: sortKeys(byRoute), rateLimited: sortKeys(rateLimited), unknownTools: sortKeys(unknownTools), attribution: summarizeAttribution(c) };
}

export type UsageLoader = () => Promise<UsageFile | null>; // null = no file yet

export interface UsageStatsOptions {
  counter?: UsageCounter;
  load?: UsageLoader; // reads the persisted file; omitted = memory only
  fileUrl?: string; // where the file can be seen (for the response)
  now?: () => number;
}

export const USAGE_RETRY_MS = 5 * 60_000;
export const USAGE_VIEW_CACHE_MS = 30_000;

export class UsageStats {
  readonly counter: UsageCounter;
  private file: UsageFile | null = null;
  private loaded = false;
  private lastAttempt = -Infinity;
  private loading: Promise<void> | null = null;
  private view: { at: number; value: unknown } | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: UsageStatsOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.counter = opts.counter ?? new UsageCounter(this.now);
  }

  record(key: string, client?: string) {
    this.counter.record(key, client);
  }

  // Reads the persisted totals once; retried at most every 5 minutes until it
  // works. Never throws.
  loadPersisted(): Promise<void> {
    if (!this.opts.load || this.loaded) return Promise.resolve();
    if (this.loading) return this.loading;
    if (this.now() - this.lastAttempt < USAGE_RETRY_MS) return Promise.resolve();
    this.lastAttempt = this.now();
    this.loading = this.opts
      .load()
      .then((f) => {
        this.file = f;
        this.loaded = true;
        this.view = null;
      })
      .catch((e) => console.error(`usage: could not read persisted stats (${String(e?.message ?? e).slice(0, 120)}); showing since-boot counts`))
      .finally(() => (this.loading = null));
    return this.loading;
  }

  async stats(): Promise<unknown> {
    await this.loadPersisted();
    const t = this.now();
    if (this.view && t - this.view.at < USAGE_VIEW_CACHE_MS) return this.view.value;
    const live = this.counter.live();
    const base = persistedBase(this.loaded ? this.file : null, live.bootId);
    const all = addBlocks(base, live);
    const dates = Object.keys(all.days).sort().reverse().slice(0, USAGE_SHOWN_DAYS);
    const persisted = !!this.opts.load;
    const value = {
      service: "x402-weather-agent",
      generatedAt: new Date(t).toISOString(),
      since: this.loaded && this.file ? this.file.since : live.bootedAt,
      bootedAt: live.bootedAt,
      totals: summarize(all.totals),
      sinceBoot: summarize(live.totals),
      days: dates.map((d) => ({ date: d, ...summarize(all.days[d].requests), uniqueClients: all.days[d].uniqueClients })),
      persistence: {
        mode: persisted ? "data-branch" : "memory",
        loaded: persisted ? this.loaded : false,
        lastSnapshotAt: this.loaded && this.file ? this.file.updatedAt : null,
        file: this.opts.fileUrl ?? null,
        note: persisted
          ? this.loaded && !this.file
            ? "No snapshot has been saved yet; totals cover this process since it booted. The scheduled scoreboard job saves them to the public scoreboard-data branch."
            : this.loaded
            ? "Totals = the counts saved on the public scoreboard-data branch by the scheduled scoreboard job, plus this process since it booted. Requests made between the last snapshot and a restart are not counted."
            : "The saved counts could not be read yet, so totals cover only this process since it booted; retried every 5 minutes."
          : "In-memory counts since the process booted; they reset on every deploy or restart.",
      },
      counted: "Free routes: /settlement, /settlement/today, /settlement/cities, /settlement/history, /weather, /sample; MCP calls by tool name (mcp:<tool>, plus mcp:initialize, mcp:tools/list, mcp:other); rateLimited = 429 answers per route; unknownTools = tool names clients called that this server does not have (sanitized, at most 40 characters and 25 names, the rest under _other; not added to requests). /health, /stats, pages and paid routes are not counted. attribution = per-directory counts from tagged links (?ref=<tag>): MCP initialize and tools/call by ref, landing visits by ref, User-Agent family and MCP client name on initialize, Referer host mapped to a directory; not added to requests (see GET /stats/sources). Days are UTC.",
      privacy: "No IP addresses are stored or logged, and attribution keeps only bucket names (ref tag, User-Agent family, client name, Referer directory), never a full User-Agent, Referer URL or path. uniqueClients counts distinct clients per UTC day using salted hashes held in memory for that day only (fresh random salt each day, never written); only the count is kept. A client seen before and after a restart on the same day is counted twice, so it is approximate.",
      // Raw counters of this process, read by the snapshot job.
      live,
    };
    this.view = { at: t, value };
    return value;
  }
}

// Reads the persisted file over HTTPS. 404 = no file yet (null); anything else
// that is not a valid file throws, so the caller retries later.
export function httpUsageLoader(url: string, doFetch: typeof fetch = fetch): UsageLoader {
  return async () => {
    const res = await doFetch(url, { headers: { accept: "application/json", "cache-control": "no-cache" }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`answered ${res.status}`);
    const file = parseUsageFile(await res.json());
    if (!file) throw new Error("persisted stats file is malformed");
    return file;
  };
}
