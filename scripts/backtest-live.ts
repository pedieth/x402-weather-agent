// Backtest on the service's own resolved markets (scoreboard-data branch):
// the probabilities recorded in each snapshot, v2 replayed with its
// calibration, v4 (src/model-v4.ts: live per-station bias + spread check),
// the market, and agent/market blends.
//
//   npx tsx scripts/backtest-live.ts <dataDir> [--write] [--json out.json]
//
// <dataDir> is a checkout of the scoreboard-data branch (the directory that
// holds scoreboard/). --write rebuilds data/live-bias.json from every
// resolved market (asOf = the day after the newest market date).
//
// Inputs per market: the snapshot's outcome ladder, agent and market
// probabilities, and (v2 snapshots) each source's raw forecast high; the
// winner and the station's observed max from scoreboard/settlement-history
// (Polymarket's resolution and the METAR max for that local day). v1
// snapshots kept no forecast inputs: their raw forecast mean is recovered
// from the recorded v1 probabilities (v1 is an equal-weight mixture around the
// raw highs with a fixed sigma, so the fit is exact to the recorded 4 dp; rows
// whose fit is off by more than 0.01 are dropped). v1 rows only feed the bias
// fit; scoring uses rows that carry their own forecast inputs.
//
// No lookahead (time-ordered): a market scored from a snapshot taken on UTC
// day S uses only residuals of markets dated before S, i.e. local days that
// had ended when the snapshot was taken. Leave-one-day-out is reported too
// (it uses later days, so it is optimistic).
//
// Nothing here runs in the live service and nothing here touches the network.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CITIES, localDate, type Unit } from "../src/briefing.js";
import { parseBracket } from "../src/market.js";
import { SETTLEMENT_STATIONS } from "../src/stations.js";
import { brierScore, localDayEnd, normalize, SIGMA_C, US_CITIES } from "../src/signal.js";
import { calibrationFor, loadCalibration, maxBucketProbabilities, v2Probabilities, type Calibration, type Outcome, type SourceInput } from "../src/model-v2.js";
import { blendProbabilities, fitLiveBias, liveBiasFor, v4Probabilities, type BlendKind, type LiveResidual } from "../src/model-v4.js";

export interface LiveRow {
  marketId: string;
  city: string;
  icao: string;
  date: string;
  snapshotDay: string;
  takenAt: number;
  model: string;
  unit: Unit;
  lead: number;
  outcomes: Outcome[];
  labels: string[];
  recorded: number[];
  market: number[];
  winner: number;
  obsC: number;
  sources: SourceInput[] | null; // v2 snapshots
  rawMean: number | null; // v1: recovered raw forecast mean, market unit
  fitError?: number;
}

const toC = (x: number, unit: Unit) => (unit === "F" ? ((x - 32) * 5) / 9 : x);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const f4 = (x: number) => (Number.isFinite(x) ? x.toFixed(4) : "n/a");

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// v1's recorded probabilities -> the raw forecast mean (market unit): a
// 1- or 2-component equal-weight mixture with v1's fixed sigma, fitted on a
// 0.05-degree grid. Returns the mixture mean and the max abs error.
export function recoverV1Mean(recorded: number[], outcomes: Outcome[], lead: number, unit: Unit, components: 1 | 2): { mean: number; error: number } {
  const sigma = SIGMA_C[Math.min(Math.max(lead, 0), SIGMA_C.length - 1)] * (unit === "F" ? 1.8 : 1);
  const best = { mean: NaN, error: Infinity };
  const peak = recorded.indexOf(Math.max(...recorded));
  const o = outcomes[peak];
  const centre = o.low !== null && o.high !== null ? (o.low + o.high) / 2 : o.low ?? o.high ?? 0;
  const span = unit === "F" ? 14 : 8;
  const step = 0.05 * (unit === "F" ? 2 : 1);
  const grid: number[] = [];
  for (let x = centre - span; x <= centre + span + 1e-9; x += step) grid.push(Math.round(x * 100) / 100);
  const err = (mus: number[]) => {
    const p = normalize(maxBucketProbabilities(mus.map((mu) => ({ mu, sigma, weight: 1 })), outcomes));
    return Math.max(...p.map((x, i) => Math.abs(Math.round(x * 1e4) / 1e4 - recorded[i])));
  };
  for (const a of grid) {
    if (components === 1) {
      const e = err([a]);
      if (e < best.error) Object.assign(best, { mean: a, error: e });
    } else {
      for (const b of grid) {
        if (b < a) continue;
        if (Math.abs(b - a) > span) continue;
        const e = err([a, b]);
        if (e < best.error) Object.assign(best, { mean: (a + b) / 2, error: e });
      }
    }
  }
  return best;
}

export function loadRows(dataDir: string, opts: { recoverV1?: boolean } = {}): LiveRow[] {
  const sb = path.join(dataDir, "scoreboard");
  const hist: Record<string, any> = {};
  const hdir = path.join(sb, "settlement-history");
  for (const f of fs.existsSync(hdir) ? fs.readdirSync(hdir) : []) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
    for (const m of readJson(path.join(hdir, f)).markets ?? []) hist[m.marketId] = m;
  }
  const rows: LiveRow[] = [];
  const sdir = path.join(sb, "snapshots");
  for (const f of fs.readdirSync(sdir).filter((x) => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort()) {
    const s = readJson(path.join(sdir, f));
    const takenAt = Date.parse(s.takenAt);
    for (const m of s.markets ?? []) {
      const h = hist[m.marketId];
      const st = SETTLEMENT_STATIONS[m.city];
      if (!h || h.resolution !== "resolved" || !h.winner || !h.observed || !st) continue;
      const outcomes = m.outcomes.map((o: any) => parseBracket(o.label));
      if (outcomes.some((o: any) => !o)) continue;
      const winner = m.outcomes.findIndex((o: any) => o.label === h.winner);
      if (winner < 0) continue; // ladder incomplete (e.g. the 2026-12-18 US rows)
      const tz = CITIES[m.city].tz;
      const lead = Math.round((Date.parse(`${m.date}T00:00:00Z`) - Date.parse(`${localDate(takenAt, tz)}T00:00:00Z`)) / 86400_000);
      const unit = m.unit as Unit;
      const row: LiveRow = {
        marketId: m.marketId, city: m.city, icao: st.icao, date: m.date, snapshotDay: s.day, takenAt, model: s.model, unit, lead,
        outcomes, labels: m.outcomes.map((o: any) => o.label), recorded: m.outcomes.map((o: any) => o.agent), market: m.outcomes.map((o: any) => o.market),
        winner, obsC: h.observed.maxCelsius,
        sources: m.forecastSources ? Object.entries(m.forecastSources).map(([source, high]) => ({ source, high: high as number, dailyBias: source !== "NWS" })) : null,
        rawMean: null,
      };
      if (!row.sources && opts.recoverV1 !== false && lead >= 1) {
        const r = recoverV1Mean(row.recorded, outcomes, lead, unit, US_CITIES.has(m.city) ? 2 : 1);
        row.fitError = r.error;
        if (r.error <= 0.01) row.rawMean = r.mean;
      }
      rows.push(row);
    }
  }
  return rows;
}

const v2Input = (r: LiveRow, cal: Calibration) => ({
  icao: r.icao, unit: r.unit, lead: r.lead, now: r.takenAt, dayEnd: localDayEnd(r.date, CITIES[r.city].tz), localHour: 12,
  sources: r.sources ?? [], observed: null, calibration: cal,
});

// v2 centre (C) and mixture sigma (market unit) for a row, or null.
export function v2Centre(r: LiveRow, cal: Calibration): { centreC: number; sigma: number; centre: number } | null {
  if (r.sources) {
    const out = v2Probabilities(v2Input(r, cal), r.outcomes);
    if (!out) return null;
    const spread = out.components.length > 1 ? Math.sqrt(mean(out.components.map((c) => c.sigma ** 2)) + mean(out.components.map((c) => (c.mu - out.high) ** 2))) : out.sigma;
    return { centreC: toC(out.high, r.unit), sigma: spread, centre: out.high };
  }
  if (r.rawMean === null) return null;
  // v1 rows: the raw mean of the sources; v2 removes the MET Norway bias only
  // (NWS's daily high is used as is), so the centre moves by bias / n.
  const n = US_CITIES.has(r.city) ? 2 : 1;
  const met = calibrationFor(cal, r.icao, "MET Norway", r.lead, r.unit);
  const centre = r.rawMean - met.bias / n;
  return { centreC: toC(centre, r.unit), sigma: met.sigma, centre };
}

export function residualsOf(rows: LiveRow[], cal: Calibration): (LiveResidual & { snapshotDay: string })[] {
  const out: (LiveResidual & { snapshotDay: string })[] = [];
  for (const r of rows) {
    if (r.lead < 1) continue; // same-day snapshots have no hourly inputs stored
    const c = v2Centre(r, cal);
    if (!c) continue;
    const residC = c.centreC - r.obsC;
    const obsU = r.unit === "F" ? (r.obsC * 9) / 5 + 32 : r.obsC;
    out.push({ icao: r.icao, date: r.date, residC, z: (obsU - c.centre) / c.sigma, snapshotDay: r.snapshotDay });
  }
  return out;
}

export interface Scored {
  row: LiveRow;
  recorded: number[];
  v2: number[];
  v4bias: number[];
  v4: number[];
  table: { biasC: number; sigmaScale: number; n: number };
}

// Time-ordered (default) or leave-one-day-out v4 for every scorable row.
export function scoreRows(rows: LiveRow[], cal: Calibration, mode: "time" | "lodo" = "time"): Scored[] {
  const resid = residualsOf(rows, cal);
  const out: Scored[] = [];
  for (const r of rows) {
    if (!r.sources || r.lead < 1) continue;
    const train = mode === "time" ? resid.filter((x) => x.date < r.snapshotDay) : resid.filter((x) => x.date !== r.date);
    const table = fitLiveBias(train, mode === "time" ? r.snapshotDay : "9999-12-31");
    const live = liveBiasFor(table, r.icao);
    const base = v2Probabilities(v2Input(r, cal), r.outcomes);
    const bias = v4Probabilities({ ...v2Input(r, cal), live: { biasC: live.biasC, sigmaScale: 1 } }, r.outcomes);
    const full = v4Probabilities({ ...v2Input(r, cal), live }, r.outcomes);
    if (!base || !bias || !full) continue;
    out.push({ row: r, recorded: r.recorded, v2: normalize(base.probabilities), v4bias: normalize(bias.probabilities), v4: normalize(full.probabilities), table: { biasC: live.biasC, sigmaScale: live.sigmaScale, n: train.length } });
  }
  return out;
}

const brier = (ps: number[], w: number) => brierScore(ps, w);

// Paired bootstrap over market days: share of resamples where a < b.
export function pBetter(xs: { key: string; d: number }[], n = 2000): number {
  const groups = new Map<string, number[]>();
  for (const x of xs) (groups.get(x.key) ?? groups.set(x.key, []).get(x.key)!).push(x.d);
  const g = [...groups.values()];
  if (!g.length) return NaN;
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let wins = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    let c = 0;
    for (let j = 0; j < g.length; j++) {
      const x = g[Math.floor(rnd() * g.length)];
      for (const d of x) s += d;
      c += x.length;
    }
    if (s / c < 0) wins++;
  }
  return wins / n;
}

export const BLEND_GRID = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];

// Blend weight chosen on markets dated before each scored market's snapshot
// day (no lookahead); falls back to `fallback` without earlier markets.
export function timeOrderedBlend(scored: { key: string; date: string; snapshotDay: string; agent: number[]; market: number[]; winner: number }[], kind: BlendKind, fallback = 0.5): { w: number; brier: number }[] {
  return scored.map((s) => {
    const prior = scored.filter((x) => x.date < s.snapshotDay);
    let w = fallback;
    if (prior.length) {
      let best = Infinity;
      for (const g of BLEND_GRID) {
        const b = mean(prior.map((x) => brier(blendProbabilities(x.agent, x.market, g, kind)!, x.winner)));
        if (b < best - 1e-12) (best = b), (w = g);
      }
    }
    return { w, brier: brier(blendProbabilities(s.agent, s.market, w, kind)!, s.winner) };
  });
}

function main() {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith("--"));
  if (!dir) {
    console.error("usage: npx tsx scripts/backtest-live.ts <scoreboard-data checkout> [--write] [--json out.json]");
    process.exit(2);
  }
  const cal = loadCalibration();
  const rows = loadRows(dir);
  const resid = residualsOf(rows, cal);
  const report: any = { rows: rows.length, residuals: resid.length };
  console.log(`markets with a winner and an observed max: ${rows.length}; with forecast inputs (v2 snapshots, lead >= 1): ${rows.filter((r) => r.sources && r.lead >= 1).length}; v1 rows recovered for the bias fit: ${rows.filter((r) => r.rawMean !== null).length} (dropped: ${rows.filter((r) => !r.sources && r.lead >= 1 && r.rawMean === null).length})`);
  console.log(`v2 (calibrated) centre - observed max, C: mean ${f4(mean(resid.map((r) => r.residC)))} over ${resid.length}; mean z^2 ${f4(mean(resid.map((r) => r.z! ** 2)))}`);
  const byStation = [...new Set(resid.map((r) => r.icao))].sort().map((i) => ({ icao: i, n: resid.filter((r) => r.icao === i).length, meanC: mean(resid.filter((r) => r.icao === i).map((r) => r.residC)) }));
  console.log("by station: " + byStation.map((s) => `${s.icao} ${s.meanC.toFixed(2)} (${s.n})`).join(", "));
  report.residualMeanC = mean(resid.map((r) => r.residC));
  report.byStation = byStation;

  for (const mode of ["time", "lodo"] as const) {
    const sc = scoreRows(rows, cal, mode);
    const col = (f: (s: Scored) => number[]) => mean(sc.map((s) => brier(f(s), s.row.winner)));
    const mk = (s: Scored) => s.row.market;
    const diff = (a: (s: Scored) => number[], b: (s: Scored) => number[]) => sc.map((s) => ({ key: `${s.row.date}`, d: brier(a(s), s.row.winner) - brier(b(s), s.row.winner) }));
    const res = {
      n: sc.length,
      recorded: col((s) => s.recorded),
      v2: col((s) => s.v2),
      v4bias: col((s) => s.v4bias),
      v4: col((s) => s.v4),
      market: col(mk),
      pV4vsV2: pBetter(diff((s) => s.v4, (s) => s.v2)),
      pV4vsRecorded: pBetter(diff((s) => s.v4, (s) => s.recorded)),
      v4Wins: sc.filter((s) => brier(s.v4, s.row.winner) < brier(s.row.market, s.row.winner)).length,
    };
    report[mode] = res;
    console.log(`\n${mode === "time" ? "time-ordered (no lookahead)" : "leave-one-day-out (uses later days)"}: n=${res.n}`);
    console.log(`  recorded ${f4(res.recorded)}  v2 calibrated ${f4(res.v2)}  v4 bias only ${f4(res.v4bias)}  v4 ${f4(res.v4)}  market ${f4(res.market)}  P(v4<v2) ${f4(res.pV4vsV2)}  P(v4<recorded) ${f4(res.pV4vsRecorded)}  v4 beats market ${res.v4Wins}/${res.n}`);
    for (const d of [...new Set(sc.map((s) => s.row.date))].sort()) {
      const ds = sc.filter((s) => s.row.date === d);
      const m = (f: (s: Scored) => number[]) => f4(mean(ds.map((s) => brier(f(s), s.row.winner))));
      console.log(`    ${d} n=${ds.length}: recorded ${m((s) => s.recorded)} v2 ${m((s) => s.v2)} v4 ${m((s) => s.v4)} market ${m(mk)}  (bias trained on ${ds[0].table.n})`);
    }
  }

  // Blends on every resolved row with a market price: the recorded agent and,
  // where inputs exist, v4. Weight chosen time-ordered.
  const blendRows = rows.map((r) => ({ key: r.date, date: r.date, snapshotDay: r.snapshotDay, agent: r.recorded, market: r.market, winner: r.winner }));
  const sc = scoreRows(rows, cal, "time");
  const v4Rows = sc.map((s) => ({ key: s.row.date, date: s.row.date, snapshotDay: s.row.snapshotDay, agent: s.v4, market: s.row.market, winner: s.row.winner }));
  report.blend = {};
  const v2Rows = sc.map((s) => ({ key: s.row.date, date: s.row.date, snapshotDay: s.row.snapshotDay, agent: s.v2, market: s.row.market, winner: s.row.winner }));
  for (const [name, set] of [["recorded agent", blendRows], ["v2 calibrated", v2Rows], ["v4", v4Rows]] as const) {
    console.log(`\nblend with the market, ${name} (n=${set.length}); full-sample grid (in sample):`);
    for (const kind of ["log-linear", "linear"] as const) {
      const grid = BLEND_GRID.map((w) => ({ w, b: mean(set.map((x) => brier(blendProbabilities(x.agent, x.market, w, kind)!, x.winner))) }));
      const t = timeOrderedBlend(set, kind);
      const tb = mean(t.map((x) => x.brier));
      console.log(`  ${kind.padEnd(10)} ` + grid.map((g) => `w=${g.w}: ${f4(g.b)}`).join("  ") + `\n             time-ordered weight: ${f4(tb)} (weights used ${[...new Set(t.map((x) => x.w))].join(",")})`);
      report.blend[`${name}|${kind}`] = { grid, timeOrdered: tb };
    }
  }

  const iJson = args.indexOf("--json");
  if (iJson >= 0 && args[iJson + 1]) fs.writeFileSync(args[iJson + 1], JSON.stringify(report, null, 1));
  if (args.includes("--write")) {
    const newest = rows.map((r) => r.date).sort().at(-1)!;
    const asOf = new Date(Date.parse(`${newest}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);
    const table = fitLiveBias(resid, asOf);
    fs.writeFileSync(new URL("../data/live-bias.json", import.meta.url), JSON.stringify(table, null, 1) + "\n");
    console.log(`\nwrote data/live-bias.json (asOf ${asOf}, ${table.global.n} markets, global bias ${table.global.biasC} C, sigma scale ${table.sigmaScale})`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
