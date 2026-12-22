// Weather Agent vs Market scoreboard: daily snapshots of the agent's and the
// market's probabilities, taken before the markets resolve, scored with the
// Brier score once Polymarket resolves them.
//
// Storage: the Render free instance has no durable disk, so snapshots live on
// the `scoreboard-data` branch of this repository. A scheduled GitHub Actions
// workflow (.github/workflows/scoreboard.yml) runs src/scoreboard-job.ts,
// which takes the day's snapshot, records resolutions and rebuilds
// scoreboard/scoreboard.json, then commits with the workflow's own
// GITHUB_TOKEN. The web service only reads the public raw files, so it needs
// no token and no new environment variable.
//
// Snapshot time: server time (the workflow runner's clock, UTC) at the moment
// the snapshot was taken, stored as `takenAt`. Every market in a snapshot has
// its local day still ahead or in progress (closesAt > takenAt), so no outcome
// was known when its probabilities were recorded.
//
// Not financial advice. Not affiliated with Polymarket.
import { createHash } from "node:crypto";
import { brierScore, round4, SIGNAL_DISCLAIMER, MODEL_ID, type MarketSignal } from "./signal.js";
import { parseBracket, unreadableOutcomes } from "./market.js";

export const DATA_BRANCH = "scoreboard-data";
export const RAW_BASE = `https://raw.githubusercontent.com/pedieth/x402-weather-agent/${DATA_BRANCH}/scoreboard`;
export const SNAPSHOT_HOUR_UTC = 12;

export interface SnapshotOutcome {
  label: string;
  agent: number;
  market: number;
  yesPrice: number | null;
}

export interface SnapshotMarket {
  marketId: string;
  city: string;
  date: string;
  unit: string;
  closesAt: string;
  leadHours: number;
  observedHigh: number | null;
  outcomes: SnapshotOutcome[];
  // Each source's raw forecast high (market unit) behind the probabilities,
  // so the per-station calibration can later be refit on the live inputs.
  // Not part of predictionsHash. Absent in snapshots before model v2.
  forecastSources?: Record<string, number>;
}

export interface Snapshot {
  version: 1;
  day: string; // UTC date the snapshot was taken
  takenAt: string; // ISO, server time (UTC)
  timeSource: "server";
  model: string;
  markets: SnapshotMarket[];
  predictionsHash: string; // sha256 of the canonical predictions, for audit
  disclaimer: string;
  // The per-station calibration the model ran with (data/calibration.json).
  // Absent in snapshots before 2026-12-19: those ran without it (the workflow
  // checked the data branch out over the repo's data/ directory).
  calibration?: { generatedAt: string; window: { start: string; end: string }; stations: number };
}

export interface Resolution {
  winner: string | null; // winning outcome label; null when resolved without a single winner
  resolvedAt: string;
  status: "resolved" | "void";
}

// Canonical form of a snapshot's predictions: markets sorted by id, outcomes in
// ladder order, probabilities at 4 dp. Hashing it lets anyone check a
// snapshot file was not edited after the fact (git history shows when it was
// committed).
export function canonicalPredictions(markets: SnapshotMarket[]): string {
  const rows = [...markets]
    .sort((a, b) => (a.marketId < b.marketId ? -1 : a.marketId > b.marketId ? 1 : 0))
    .map((m) => ({ id: m.marketId, o: m.outcomes.map((o) => [o.label, round4(o.agent), round4(o.market)]) }));
  return JSON.stringify(rows);
}

export const predictionsHash = (markets: SnapshotMarket[]) => "sha256:" + createHash("sha256").update(canonicalPredictions(markets)).digest("hex");

// Snapshot rows from live signals. Markets without a complete market price or
// whose local day has ended are left out, as are markets already in an earlier
// snapshot (one snapshot per market, the first one taken). With maxDate,
// markets dated after it are left for a later day's snapshot, so each market
// is snapshotted about a day ahead rather than as early as it is listed.
export function snapshotMarkets(signals: MarketSignal[], now: number, already: Set<string> = new Set(), maxDate?: string): SnapshotMarket[] {
  const out: SnapshotMarket[] = [];
  for (const s of signals) {
    if (already.has(s.marketId)) continue;
    if (maxDate && s.date > maxDate) continue;
    if (Date.parse(s.closesAt) <= now) continue;
    if (s.outcomes.some((o) => o.marketProbability === null)) continue;
    out.push({
      marketId: s.marketId,
      city: s.city,
      date: s.date,
      unit: s.unit,
      closesAt: s.closesAt,
      leadHours: s.leadHours,
      observedHigh: s.observedHigh,
      ...(s.forecast?.sources && Object.keys(s.forecast.sources).length ? { forecastSources: s.forecast.sources } : {}),
      outcomes: s.outcomes.map((o) => ({ label: o.label, agent: o.agentProbability, market: o.marketProbability!, yesPrice: o.yesPrice })),
    });
  }
  return out;
}

export function makeSnapshot(markets: SnapshotMarket[], now: number, calibration?: Snapshot["calibration"]): Snapshot {
  return {
    version: 1,
    day: new Date(now).toISOString().slice(0, 10),
    takenAt: new Date(now).toISOString(),
    timeSource: "server",
    model: MODEL_ID,
    markets,
    predictionsHash: predictionsHash(markets),
    disclaimer: SIGNAL_DISCLAIMER,
    ...(calibration ? { calibration } : {}),
  };
}

// Whether a snapshot's model ran with its calibration: true/false for models
// that use data/calibration.json (v2 and later), undefined for v1 (none).
export function snapshotCalibrated(snap: { model?: string; calibration?: unknown }): boolean | undefined {
  if (!snap.model || snap.model.startsWith("station-blend-gauss-v1")) return undefined;
  return !!snap.calibration;
}

// The winning outcome of a resolved gamma event: closed, and exactly one
// outcome market whose YES price settled at 1 (all others at 0). Undefined
// while unresolved.
export function resolutionFromEvent(event: any, now: number): Resolution | undefined {
  if (!event || event.closed !== true) return undefined;
  const markets: any[] = Array.isArray(event.markets) ? event.markets : [];
  if (!markets.length) return undefined;
  const yes = (m: any): number | null => {
    let outcomes: unknown = m?.outcomes;
    let prices: unknown = m?.outcomePrices;
    try {
      if (typeof outcomes === "string") outcomes = JSON.parse(outcomes);
      if (typeof prices === "string") prices = JSON.parse(prices);
    } catch {
      return null;
    }
    if (!Array.isArray(outcomes) || !Array.isArray(prices)) return null;
    const i = outcomes.findIndex((o) => String(o).toLowerCase() === "yes");
    const p = Number(prices[i >= 0 ? i : 0]);
    return Number.isFinite(p) ? p : null;
  };
  // An outcome title this code cannot read: wait (never record a false
  // "void" because the real winner was among the unread outcomes).
  if (unreadableOutcomes(event).length) return undefined;
  const priced = markets.filter((m) => parseBracket(m?.groupItemTitle ?? "")).map((m) => ({ label: String(m.groupItemTitle), p: yes(m), closed: m?.closed === true }));
  if (!priced.length || priced.some((m) => m.p === null || !m.closed)) return undefined;
  const winners = priced.filter((m) => m.p! >= 0.99);
  const settled = priced.every((m) => m.p! >= 0.99 || m.p! <= 0.01);
  if (!settled) return undefined;
  const at = new Date(now).toISOString();
  if (winners.length === 1) return { winner: winners[0].label, resolvedAt: at, status: "resolved" };
  return { winner: null, resolvedAt: at, status: "void" };
}

export interface ScoredMarket {
  marketId: string;
  city: string;
  date: string;
  snapshotDay: string;
  takenAt: string;
  leadHours: number;
  winner: string;
  agentProbability: number; // on the winning outcome
  marketProbability: number;
  agentBrier: number;
  marketBrier: number;
  agentFavorite: string; // outcome the agent rated most likely
  marketFavorite: string;
  better: "agent" | "market" | "tie";
  model?: string; // model that made the snapshot
  // false: a calibrated model whose snapshot ran without data/calibration.json.
  calibrated?: boolean;
}

export interface DayScore {
  date: string; // market date
  markets: number;
  agentBrier: number; // mean
  marketBrier: number;
  agentWins: number; // markets where the agent's Brier was lower
  marketWins: number;
}

export interface Scoreboard {
  updatedAt: string;
  model: string; // the model live when the board was built; rows carry the model that made them
  scoring: string;
  totals: { markets: number; agentBrier: number | null; marketBrier: number | null; agentWins: number; marketWins: number; ties: number; agentFavoriteHits: number; marketFavoriteHits: number };
  // Totals per model that made the snapshots (a model change starts a new row).
  // calibrated: false = that model's snapshots ran without data/calibration.json
  // (scored separately from the same model run with it).
  byModel?: { model: string; calibrated?: boolean; markets: number; agentBrier: number; marketBrier: number; agentWins: number; marketWins: number }[];
  days: DayScore[]; // newest first
  resolved: ScoredMarket[]; // newest first
  pending: { marketId: string; date: string; snapshotDay: string; closesAt: string }[];
  // Snapshotted markets that resolved but cannot be scored, listed so none
  // drops off the board silently: void (no single winner) or a winner missing
  // from the snapshot's outcome ladder (e.g. the 2026-12-18 snapshot read only
  // the two tails of 9 US ladders, before the bracket-title fix in #51).
  excluded?: { marketId: string; date: string; snapshotDay: string; winner: string | null; reason: "void" | "winner_not_in_snapshot" }[];
  snapshots: { day: string; takenAt: string; markets: number; predictionsHash: string; file: string; commitHash?: string; commitTx?: string | null; celoscan?: string | null }[];
  timeSource: string;
  storage: string;
  disclaimer: string;
}

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const argmax = (xs: number[]) => xs.reduce((best, x, i) => (x > xs[best] ? i : best), 0);

export function scoreMarket(m: SnapshotMarket, snap: Pick<Snapshot, "day" | "takenAt"> & { model?: string; calibration?: Snapshot["calibration"] }, winner: string): ScoredMarket | undefined {
  const idx = m.outcomes.findIndex((o) => o.label === winner);
  if (idx < 0) return undefined;
  const agent = m.outcomes.map((o) => o.agent);
  const market = m.outcomes.map((o) => o.market);
  const a = brierScore(agent, idx);
  const k = brierScore(market, idx);
  return {
    marketId: m.marketId,
    city: m.city,
    date: m.date,
    snapshotDay: snap.day,
    takenAt: snap.takenAt,
    leadHours: m.leadHours,
    winner,
    agentProbability: agent[idx],
    marketProbability: market[idx],
    agentBrier: r4(a),
    marketBrier: r4(k),
    agentFavorite: m.outcomes[argmax(agent)].label,
    marketFavorite: m.outcomes[argmax(market)].label,
    better: Math.abs(a - k) < 1e-9 ? "tie" : a < k ? "agent" : "market",
    ...(snap.model ? { model: snap.model } : {}),
    ...(snapshotCalibrated(snap) !== undefined ? { calibrated: snapshotCalibrated(snap) } : {}),
  };
}

export function buildScoreboard(snapshots: Snapshot[], resolutions: Record<string, Resolution>, now: number): Scoreboard {
  const resolved: ScoredMarket[] = [];
  const pending: Scoreboard["pending"] = [];
  const excluded: NonNullable<Scoreboard["excluded"]> = [];
  for (const s of snapshots) {
    for (const m of s.markets) {
      const r = resolutions[m.marketId];
      if (!r) {
        pending.push({ marketId: m.marketId, date: m.date, snapshotDay: s.day, closesAt: m.closesAt });
        continue;
      }
      if (r.status !== "resolved" || !r.winner) {
        excluded.push({ marketId: m.marketId, date: m.date, snapshotDay: s.day, winner: r.winner ?? null, reason: "void" });
        continue;
      }
      const scored = scoreMarket(m, s, r.winner);
      if (scored) resolved.push(scored);
      else excluded.push({ marketId: m.marketId, date: m.date, snapshotDay: s.day, winner: r.winner, reason: "winner_not_in_snapshot" });
    }
  }
  resolved.sort((a, b) => (a.date === b.date ? a.marketId.localeCompare(b.marketId) : a.date < b.date ? 1 : -1));
  const byDay = new Map<string, ScoredMarket[]>();
  for (const r of resolved) byDay.set(r.date, [...(byDay.get(r.date) ?? []), r]);
  const mean = (xs: number[]) => (xs.length ? r4(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const days: DayScore[] = [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([date, rs]) => ({
      date,
      markets: rs.length,
      agentBrier: mean(rs.map((r) => r.agentBrier))!,
      marketBrier: mean(rs.map((r) => r.marketBrier))!,
      agentWins: rs.filter((r) => r.better === "agent").length,
      marketWins: rs.filter((r) => r.better === "market").length,
    }));
  return {
    updatedAt: new Date(now).toISOString(),
    model: MODEL_ID,
    scoring:
      "Multi-category Brier score per market: sum over outcomes of (p - o)^2, 0 is perfect, 2 is worst; lower is better. Market probability = YES prices normalised to sum 1, at the same snapshot time as the agent's.",
    totals: {
      markets: resolved.length,
      agentBrier: mean(resolved.map((r) => r.agentBrier)),
      marketBrier: mean(resolved.map((r) => r.marketBrier)),
      agentWins: resolved.filter((r) => r.better === "agent").length,
      marketWins: resolved.filter((r) => r.better === "market").length,
      ties: resolved.filter((r) => r.better === "tie").length,
      agentFavoriteHits: resolved.filter((r) => r.agentFavorite === r.winner).length,
      marketFavoriteHits: resolved.filter((r) => r.marketFavorite === r.winner).length,
    },
    byModel: [...new Set(resolved.map((r) => `${r.model ?? "unknown"}|${r.calibrated ?? ""}`))].sort().map((key) => {
      const rs = resolved.filter((r) => `${r.model ?? "unknown"}|${r.calibrated ?? ""}` === key);
      const model = rs[0].model ?? "unknown";
      return {
        model,
        ...(rs[0].calibrated !== undefined ? { calibrated: rs[0].calibrated } : {}),
        markets: rs.length,
        agentBrier: mean(rs.map((r) => r.agentBrier))!,
        marketBrier: mean(rs.map((r) => r.marketBrier))!,
        agentWins: rs.filter((r) => r.better === "agent").length,
        marketWins: rs.filter((r) => r.better === "market").length,
      };
    }),
    days,
    resolved,
    pending: pending.sort((a, b) => a.closesAt.localeCompare(b.closesAt)),
    excluded: excluded.sort((a, b) => (a.date === b.date ? a.marketId.localeCompare(b.marketId) : a.date < b.date ? 1 : -1)),
    snapshots: snapshots
      .map((s) => ({ day: s.day, takenAt: s.takenAt, markets: s.markets.length, predictionsHash: s.predictionsHash, file: `snapshots/${s.day}.json` }))
      .sort((a, b) => (a.day < b.day ? 1 : -1)),
    timeSource: "server time (UTC, GitHub Actions runner clock) when each snapshot was taken",
    storage: `git branch ${DATA_BRANCH} of github.com/pedieth/x402-weather-agent (scoreboard/)`,
    disclaimer: SIGNAL_DISCLAIMER,
  };
}

// "Yesterday's result": the most recent market date with results, if it is
// yesterday or earlier in UTC.
export function yesterdayResult(sb: Scoreboard, now: number) {
  const y = new Date(now - 86400_000).toISOString().slice(0, 10);
  const day = sb.days.find((d) => d.date === y) ?? null;
  return {
    date: y,
    day,
    markets: sb.resolved.filter((r) => r.date === y),
    note: day ? undefined : `no resolved markets dated ${y} yet (markets resolve a few hours after their local day ends)`,
  };
}

export function emptyScoreboard(now: number): Scoreboard {
  return buildScoreboard([], {}, now);
}

// ---------------------------------------------------------------- server side

export interface ScoreboardRead {
  scoreboard: Scoreboard;
  source: string;
  fetchedAt: string;
  stale: boolean;
  note?: string;
}

export const SCOREBOARD_CACHE_MS = 5 * 60_000;
let sbCache: { at: number; value: ScoreboardRead } | null = null;
let sbInflight: Promise<ScoreboardRead> | null = null;
export function resetScoreboardCache() {
  sbCache = null;
  sbInflight = null;
}

// Reads scoreboard.json from the data branch. Cached for five minutes; a failed
// read serves the last good copy (stale: true), or an empty scoreboard with a
// note before the first snapshot exists. Never throws.
export async function readScoreboard(deps: { fetch?: typeof fetch; now?: () => number } = {}): Promise<ScoreboardRead> {
  const now = (deps.now ?? Date.now)();
  if (sbCache && now - sbCache.at < SCOREBOARD_CACHE_MS) return sbCache.value;
  if (sbInflight) return sbInflight;
  const url = `${RAW_BASE}/scoreboard.json`;
  sbInflight = (async (): Promise<ScoreboardRead> => {
    try {
      const res = await (deps.fetch ?? fetch)(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) });
      if (res.status === 404) {
        const value: ScoreboardRead = { scoreboard: emptyScoreboard(now), source: url, fetchedAt: new Date(now).toISOString(), stale: false, note: "No snapshot has been taken yet. The first one is taken at the next scheduled run (daily from 12:00 UTC)." };
        sbCache = { at: now, value };
        return value;
      }
      if (!res.ok) throw new Error(`data branch answered ${res.status}`);
      const body: any = await res.json();
      if (!body || !Array.isArray(body.resolved) || !body.totals) throw new Error("scoreboard.json has an unexpected shape");
      const value: ScoreboardRead = { scoreboard: body as Scoreboard, source: url, fetchedAt: new Date(now).toISOString(), stale: false };
      sbCache = { at: now, value };
      return value;
    } catch (e: any) {
      if (sbCache) return { ...sbCache.value, stale: true, note: `could not refresh (${String(e?.message ?? e).slice(0, 100)}); showing the last copy read` };
      return { scoreboard: emptyScoreboard(now), source: url, fetchedAt: new Date(now).toISOString(), stale: true, note: `scoreboard data unavailable right now (${String(e?.message ?? e).slice(0, 100)})` };
    }
  })();
  const p = sbInflight;
  // Cleared after settling, and only if no newer read replaced it.
  p.finally(() => {
    if (sbInflight === p) sbInflight = null;
  });
  return p;
}
