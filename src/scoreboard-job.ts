// Scoreboard job, run by .github/workflows/scoreboard.yml (not by the web
// service). Usage: tsx src/scoreboard-job.ts <dataDir>
//
//   <dataDir>/scoreboard/snapshots/<UTC day>.json   one snapshot per UTC day
//   <dataDir>/scoreboard/resolutions.json          marketId -> Resolution
//   <dataDir>/scoreboard/scoreboard.json           what /scoreboard serves
//
// Idempotent: a day's snapshot is written once (at or after 12:00 UTC, first
// run wins) and never rewritten; resolutions are only added; scoreboard.json is
// rebuilt from the files every run. A failure in one step leaves the files of
// the others as they were.
import fs from "node:fs";
import path from "node:path";
import { addDays, buildSignals, type SignalDeps } from "./signal.js";
import { GAMMA_API } from "./market.js";
import { USER_AGENT } from "./briefing.js";
import { buildScoreboard, makeSnapshot, resolutionFromEvent, snapshotMarkets, SNAPSHOT_HOUR_UTC, type Resolution, type Snapshot } from "./scoreboard.js";

export interface JobResult {
  snapshot: "written" | "exists" | "too-early" | "empty" | "failed";
  snapshotError?: string;
  resolvedNow: string[];
  pending: number;
  scored: number;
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

export async function runScoreboardJob(dir: string, deps: SignalDeps = {}): Promise<JobResult> {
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
      const signals = await buildSignals({ fetch: doFetch, now: () => now });
      const already = new Set(snapshots.flatMap((s) => s.markets.map((m) => m.marketId)));
      const markets = snapshotMarkets(signals.markets, now, already, addDays(day, 1));
      if (!markets.length) result.snapshot = "empty";
      else {
        writeJson(snapFile, makeSnapshot(markets, now));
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
