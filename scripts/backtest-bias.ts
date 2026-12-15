// Walk-forward backtest of the rolling per-station bias (src/station-bias.ts)
// on resolved Polymarket markets, with their own ladders and hourly prices
// (scripts/backtest.ts part C).
//
//   npx tsx scripts/backtest-bias.ts [START END] [--days N] [--shrink K]
//
// No lookahead: at each snapshot the bias uses only residuals of the
// station's local dates before the snapshot's own local date (days already
// over), so the market's day and anything after it never feed its own bias.
// The calibration (data/calibration.json) ends 2026-11-30, before the
// default scoring window 2026-12-01..14.
import { pathToFileURL } from "node:url";
import { loadCalibration } from "../src/model-v2.js";
import { brierScore, addDays } from "../src/signal.js";
import { STATION_BIAS_DAYS, STATION_BIAS_SHRINK, rollingBias, type StationBias } from "../src/station-bias.js";
import { MARKET_SNAPSHOTS, marketBacktest, type MarketRow } from "./backtest.js";
import { collectResiduals } from "./station-bias.js";

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const f4 = (x: number) => (Number.isFinite(x) ? x.toFixed(4) : "n/a");

// Paired bootstrap over market days (city|date clusters): share of resamples
// in which a - b < 0, i.e. a is better.
function pBetter(rows: MarketRow[], a: (r: MarketRow) => number, b: (r: MarketRow) => number, n = 2000): number {
  const groups = new Map<string, number[]>();
  for (const r of rows) {
    const k = `${r.city}|${r.date}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(a(r) - b(r));
  }
  const g = [...groups.values()];
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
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

// Per-city allowlist (SIGNAL_BIAS_CITIES), validated out of sample: split the
// window into two halves; on one half pick the cities where v2+bias has the
// lower mean Brier, then score "bias only in those cities" on the other half
// against v2 alone. Both directions, plus the pooled cross-validated result.
export function folds(b: MarketRow[], start: string, end: string): void {
  const days = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400_000) + 1;
  const mid = addDays(start, Math.floor(days / 2) - 1);
  const halves = [
    { name: `${start}..${mid}`, rows: b.filter((r) => r.date <= mid) },
    { name: `${addDays(mid, 1)}..${end}`, rows: b.filter((r) => r.date > mid) },
  ];
  const v2 = (r: MarketRow) => brierScore(r.v2, r.winner);
  const v2b = (r: MarketRow) => brierScore(r.v2b!, r.winner);
  const pooled: { r: MarketRow; allow: boolean }[] = [];
  console.log(`Per-city allowlist, out of sample (select where v2+bias beats v2 on one half, test on the other):`);
  for (const [sel, tst] of [[0, 1], [1, 0]] as const) {
    const S = halves[sel].rows;
    const T = halves[tst].rows;
    const cities = [...new Set(S.map((r) => r.city))];
    const allow = new Set(cities.filter((c) => {
      const rs = S.filter((r) => r.city === c);
      return mean(rs.map(v2b)) < mean(rs.map(v2));
    }));
    const al = (r: MarketRow) => (allow.has(r.city) ? v2b(r) : v2(r));
    const inS = mean(S.map(al));
    console.log(`  select on ${halves[sel].name} (n=${S.length}): allowlist = ${[...allow].join(",") || "(none)"}; in-sample v2 ${f4(mean(S.map(v2)))} -> allowlist ${f4(inS)}`);
    console.log(`  test on   ${halves[tst].name} (n=${T.length}): v2 ${f4(mean(T.map(v2)))}  v2+bias all ${f4(mean(T.map(v2b)))}  allowlist ${f4(mean(T.map(al)))}  market ${f4(mean(T.map((r) => brierScore(r.market, r.winner))))}  P(allowlist<v2) ${pBetter(T, al, v2).toFixed(3)}`);
    for (const c of allow) {
      const rs = T.filter((r) => r.city === c);
      console.log(`      ${c.padEnd(10)} n=${String(rs.length).padStart(3)}  v2 ${f4(mean(rs.map(v2)))}  v2+bias ${f4(mean(rs.map(v2b)))}`);
    }
    for (const r of T) pooled.push({ r, allow: allow.has(r.city) });
  }
  const P = pooled.map((x) => x.r);
  const alP = (r: MarketRow) => (pooled.find((x) => x.r === r)!.allow ? v2b(r) : v2(r));
  console.log(`  pooled out of sample (n=${P.length}): v2 ${f4(mean(P.map(v2)))}  allowlist ${f4(mean(P.map(alP)))}  P(allowlist<v2) ${pBetter(P, alP, v2).toFixed(3)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const pos = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
  const start = pos[0] ?? "2026-12-01";
  const end = pos[1] ?? "2026-12-14";
  const opt = (k: string, d: number) => (args.includes(k) ? Number(args[args.indexOf(k) + 1]) : d);
  const days = opt("--days", STATION_BIAS_DAYS);
  const shrink = opt("--shrink", STATION_BIAS_SHRINK);
  const cal = loadCalibration();
  const res = await collectResiduals(addDays(start, -days - 2), end, cal);
  const biasFor = (icao: string, before: string): StationBias | undefined => {
    const s = res[icao];
    if (!s) return undefined;
    const out: StationBias = {};
    for (const [source, leads] of Object.entries(s)) out[source] = leads.map((rs) => rollingBias(rs, before, days, shrink).bias);
    return out;
  };
  const { rows } = await marketBacktest(cal, start, end, undefined, biasFor);
  const b = rows.filter((r) => r.v2b && r.v3b);
  console.log(`Rolling station bias, walk-forward: last ${days} local days before each snapshot, shrink sum/(n+${shrink}); markets ${start}..${end}`);
  console.log(`  ${"snapshot".padEnd(16)} ${"n".padStart(4)}  v2      v2+bias  v3      v3+bias  market   P(v2+bias<v2)  P(v3+bias<v3)`);
  for (const name of [...MARKET_SNAPSHOTS.map((s) => s.name), "all"]) {
    const rs = name === "all" ? b : b.filter((r) => r.snapshot === name);
    if (!rs.length) continue;
    const br = (k: "v2" | "v3" | "v2b" | "v3b" | "market") => mean(rs.map((r) => brierScore(r[k]!, r.winner)));
    const p2 = pBetter(rs, (r) => brierScore(r.v2b!, r.winner), (r) => brierScore(r.v2, r.winner));
    const p3 = pBetter(rs, (r) => brierScore(r.v3b!, r.winner), (r) => brierScore(r.v3, r.winner));
    console.log(`  ${name.padEnd(16)} ${String(rs.length).padStart(4)}  ${f4(br("v2"))}  ${f4(br("v2b"))}   ${f4(br("v3"))}  ${f4(br("v3b"))}   ${f4(br("market"))}   ${p2.toFixed(3).padStart(5)}          ${p3.toFixed(3).padStart(5)}`);
  }
  console.log(`  markets: ${new Set(b.map((r) => `${r.city}|${r.date}`)).size}`);
  if (args.includes("--folds")) folds(b, start, end);
  if (args.includes("--by-city")) {
    for (const city of [...new Set(b.map((r) => r.city))]) {
      const rs = b.filter((r) => r.city === city);
      console.log(`  ${city.padEnd(10)} n=${String(rs.length).padStart(3)}  v2 ${f4(mean(rs.map((r) => brierScore(r.v2, r.winner))))}  v2+bias ${f4(mean(rs.map((r) => brierScore(r.v2b!, r.winner))))}`);
    }
  }
}
