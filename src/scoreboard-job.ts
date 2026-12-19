// Scoreboard job, run by .github/workflows/scoreboard.yml (not by the web
// service). Usage: tsx src/scoreboard-job.ts <dataDir>
//
//   <dataDir>/scoreboard/snapshots/<UTC day>.json   one snapshot per UTC day
//   <dataDir>/scoreboard/resolutions.json          marketId -> Resolution
//   <dataDir>/scoreboard/scoreboard.json           what /scoreboard serves
//   <dataDir>/scoreboard/settlement-history/...    daily settlement archive (src/settlement-archive.ts)
//   <dataDir>/scoreboard/stats/usage.json          free-route usage counts read from the live /stats (src/usage.ts)
//   <dataDir>/scoreboard/stats/daily-jobs.json     daily job and commit results read from the live /status (src/job-history.ts)
//
// Idempotent: a day's snapshot is written once (at or after 12:00 UTC, first
// run wins) and never rewritten; resolutions are only added; scoreboard.json is
// rebuilt from the files every run. A failure in one step leaves the files of
// the others as they were.
import fs from "node:fs";
import path from "node:path";
import { addDays, buildSignals, calibration, type SignalDeps } from "./signal.js";
import { GAMMA_API } from "./market.js";
import { USER_AGENT } from "./briefing.js";
import { runSettlementArchive, type ArchiveResult } from "./settlement-archive.js";
import { mergeUsage, parseLive, parseUsageFile } from "./usage.js";
import { mergeJobHistory, parseJobHistory } from "./job-history.js";
import type { Calibration } from "./model-v2.js";
import { buildScoreboard, makeSnapshot, resolutionFromEvent, snapshotMarkets, SNAPSHOT_HOUR_UTC, type Resolution, type Snapshot } from "./scoreboard.js";

export interface JobResult {
  snapshot: "written" | "exists" | "too-early" | "empty" | "failed";
  snapshotError?: string;
  resolvedNow: string[];
  pending: number;
  scored: number;
  archive?: Pick<ArchiveResult, "checked" | "waiting" | "errors"> & { archived: number; outOfReach: number };
  usage?: string;
  jobs?: string;
}

export const STATS_URL = process.env.STATS_URL ?? "https://x402-weather-agent.onrender.com/stats";

// Step 5: read the live service's counters and merge them into the saved file.
// Skips (never fails the job) when the service has no /stats yet or answers
// something unexpected. The free instance may be asleep: generous timeout.
export async function snapshotUsage(dir: string, deps: { fetch?: typeof fetch; now?: () => number; url?: string } = {}): Promise<string> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? Date.now)();
  const file = path.join(dir, "scoreboard", "stats", "usage.json");
  let body: any;
  try {
    const res = await doFetch(deps.url ?? STATS_URL, { headers: { accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(90_000) });
    if (!res.ok) return `skipped: /stats answered ${res.status}`;
    body = await res.json();
  } catch (e: any) {
    return `skipped: ${String(e?.message ?? e).slice(0, 120)}`;
  }
  const live = parseLive(body?.live);
  if (!live) return "skipped: /stats has no valid live block";
  let prev = null;
  if (fs.existsSync(file)) {
    prev = parseUsageFile(readJson<any>(file, null));
    // Never overwrite a file this code cannot read; a human should look.
    if (!prev) return "skipped: existing usage.json is malformed";
  }
  const next = mergeUsage(prev, live, now);
  const strip = (x: any) => JSON.stringify({ ...x, updatedAt: undefined });
  if (prev && strip(prev) === strip(next)) return "unchanged";
  writeJson(file, next);
  return "written";
}

export const STATUS_URL = process.env.STATUS_URL ?? "https://x402-weather-agent.onrender.com/status";

// Step 6: the daily job's and the commit job's latest results from the live
// /status, merged into stats/daily-jobs.json (src/job-history.ts) so they
// survive restarts. Skips (never fails the job) when /status is unreachable or
// answers something unexpected; never overwrites a file it cannot read.
export async function snapshotJobs(dir: string, deps: { fetch?: typeof fetch; now?: () => number; url?: string } = {}): Promise<string> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? Date.now)();
  const file = path.join(dir, "scoreboard", "stats", "daily-jobs.json");
  let body: any;
  try {
    const res = await doFetch(deps.url ?? STATUS_URL, { headers: { accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(90_000) });
    if (!res.ok) return `skipped: /status answered ${res.status}`;
    body = await res.json();
  } catch (e: any) {
    return `skipped: ${String(e?.message ?? e).slice(0, 120)}`;
  }
  if (!body || typeof body !== "object" || (!body.lastJob && !body.commits)) return "skipped: /status has no job or commit result";
  let prev = null;
  if (fs.existsSync(file)) {
    prev = parseJobHistory(readJson<any>(file, null));
    if (!prev) return "skipped: existing daily-jobs.json is malformed";
  }
  const next = mergeJobHistory(prev, body, now);
  if (prev && JSON.stringify(prev.days) === JSON.stringify(next.days)) return "unchanged";
  writeJson(file, next);
  return "written";
}

const readJson = <T>(file: string, fallback: T): T => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
};

const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1) + "\n");
  fs.renameSync(tmp, file);
};

export function loadSnapshots(dir: string): Snapshot[] {
  const sdir = path.join(dir, "scoreboard", "snapshots");
  if (!fs.existsSync(sdir)) return [];
  return fs
    .readdirSync(sdir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort()
    .map((f) => readJson<Snapshot | null>(path.join(sdir, f), null))
    .filter((s): s is Snapshot => !!s && Array.isArray(s.markets));
}

export async function runScoreboardJob(dir: string, deps: SignalDeps & { calibration?: Calibration } = {}): Promise<JobResult> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? Date.now)();
  const day = new Date(now).toISOString().slice(0, 10);
  const snapFile = path.join(dir, "scoreboard", "snapshots", `${day}.json`);
  const result: JobResult = { snapshot: "exists", resolvedNow: [], pending: 0, scored: 0 };

  // 1. Today's snapshot, once.
  let snapshots = loadSnapshots(dir);
  if (fs.existsSync(snapFile)) result.snapshot = "exists";
  else if (new Date(now).getUTCHours() < SNAPSHOT_HOUR_UTC) result.snapshot = "too-early";
  else {
    try {
      // The snapshot must be the model /signal serves: refuse to take one
      // without the per-station calibration (until 2026-12-19 the workflow
      // checked the data branch out over data/, and every snapshot silently
      // ran uncalibrated).
      const cal = deps.calibration ?? calibration();
      const stations = Object.keys(cal.stations ?? {}).length;
      if (!stations) throw new Error("data/calibration.json was not loaded (no stations); not taking an uncalibrated snapshot");
      const signals = await buildSignals({ fetch: doFetch, now: () => now });
      const already = new Set(snapshots.flatMap((s) => s.markets.map((m) => m.marketId)));
      const markets = snapshotMarkets(signals.markets, now, already, addDays(day, 1));
      if (!markets.length) result.snapshot = "empty";
      else {
        writeJson(snapFile, makeSnapshot(markets, now, { generatedAt: cal.generatedAt, window: cal.window, stations }));
        result.snapshot = "written";
        snapshots = loadSnapshots(dir);
      }
    } catch (e: any) {
      result.snapshot = "failed";
      result.snapshotError = String(e?.message ?? e).slice(0, 200);
    }
  }

  // 2. Resolutions for snapshotted markets whose local day is over.
  const resFile = path.join(dir, "scoreboard", "resolutions.json");
  const resolutions = readJson<Record<string, Resolution>>(resFile, {});
  const due = snapshots.flatMap((s) => s.markets).filter((m) => !resolutions[m.marketId] && Date.parse(m.closesAt) <= now);
  for (let i = 0; i < due.length; i += 20) {
    const batch = due.slice(i, i + 20);
    try {
      const qs = batch.map((m) => `slug=${encodeURIComponent(m.marketId)}`).join("&");
      const res = await doFetch(`${GAMMA_API}/events?${qs}`, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`gamma answered ${res.status}`);
      const list: any[] = await res.json();
      for (const e of Array.isArray(list) ? list : []) {
        const r = resolutionFromEvent(e, now);
        if (r && batch.some((m) => m.marketId === e.slug)) {
          resolutions[e.slug] = r;
          result.resolvedNow.push(e.slug);
        }
      }
    } catch (e: any) {
      console.error(`resolution check failed: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }
  if (result.resolvedNow.length) writeJson(resFile, resolutions);

  // 3. The scoreboard, rebuilt from the files.
  // Written only when something other than updatedAt changed, so a run with
  // nothing new makes no commit.
  const sb = buildScoreboard(snapshots, resolutions, now);
  const sbFile = path.join(dir, "scoreboard", "scoreboard.json");
  const strip = (x: any) => JSON.stringify({ ...x, updatedAt: undefined });
  const prev = readJson<any>(sbFile, null);
  if (!prev || strip(prev) !== strip(sb)) writeJson(sbFile, sb);
  result.pending = sb.pending.length;
  result.scored = sb.totals.markets;

  // 4. Settlement archive: resolved markets of the last days, once each.
  // Its own errors never fail the job.
  try {
    const a = await runSettlementArchive(dir, { fetch: doFetch, now: () => now });
    result.archive = { checked: a.checked, archived: a.archived.length, waiting: a.waiting, outOfReach: a.outOfReach.length, errors: a.errors };
  } catch (e: any) {
    result.archive = { checked: 0, archived: 0, waiting: [], outOfReach: 0, errors: [String(e?.message ?? e).slice(0, 200)] };
  }

  // 5. Usage counters from the live service.
  try {
    result.usage = await snapshotUsage(dir, { fetch: doFetch, now: () => now });
  } catch (e: any) {
    result.usage = `failed: ${String(e?.message ?? e).slice(0, 120)}`;
  }

  // 6. Daily job and commit results from the live service.
  try {
    result.jobs = await snapshotJobs(dir, { fetch: doFetch, now: () => now });
  } catch (e: any) {
    result.jobs = `failed: ${String(e?.message ?? e).slice(0, 120)}`;
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("scoreboard-job.ts")) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: tsx src/scoreboard-job.ts <dataDir>");
    process.exit(2);
  }
  runScoreboardJob(dir)
    .then((r) => {
      console.log(JSON.stringify(r));
      process.exit(r.snapshot === "failed" ? 1 : 0);
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
