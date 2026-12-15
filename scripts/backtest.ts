// Backtest: model v1 vs v2 vs v3 (and the market, where there is one).
//
//   npx tsx scripts/backtest.ts [--history START END] [--markets START END] [--markets-only]
//
// Part A, scoreboard replay: every resolved market in the snapshots on the
// scoreboard-data branch, at the snapshot's own takenAt. Scored four ways:
//   recorded v1  - the probabilities v1 actually published in the snapshot
//   replayed v1  - v1's math on reconstructed inputs (below)
//   replayed v2  - v2's math on the same reconstructed inputs
//   market       - the market's implied probabilities in the snapshot
// Snapshots do not store the forecasts the live service saw, and MET Norway
// and NWS keep no archive, so inputs are reconstructed from the last model run
// that was public before takenAt (Open-Meteo single-runs archive: ECMWF IFS
// 0.25 for MET Norway, NCEP NBM for NWS) and observations from the IEM METAR
// archive up to takenAt. "replayed v1 vs replayed v2" is the like-for-like
// comparison; "recorded v1" shows how far the reconstruction is from what v1
// really saw.
//
// Part B, history (no market prices): for each settlement station and each
// day in START..END (default 2026-12-01..2026-12-12, after the calibration
// window in data/calibration.json, so out of sample), snapshots at 13:00 and
// 19:00 UTC of the market's own day (lead 0) and the next day (lead 1), on a
// synthetic Polymarket-style ladder centred on the reconstructed MET Norway
// forecast (11 outcomes: 2 F or 1 C wide, open ends). Truth: the max routine
// METAR reading in the local day, rounded like the market.
//
// Part C, markets (--markets, default 2026-12-01..2026-12-14): every resolved
// Polymarket market in the range with its own outcome ladder, scored at four
// snapshot times (MARKET_SNAPSHOTS: the scoreboard's 13:00 UTC the day before,
// and 13:00 UTC, 10:00 local and 14:00 local on the day) for v2, v3, the
// market (hourly YES prices from the Polymarket data API, as of the snapshot,
// normalised) and v3 shrunk toward the market. The blend weight in the last
// column is chosen on one half of the days and scored on the other.
//
// Data access and licences: scripts/history.ts. Nothing here runs in the
// live service.
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CITIES, localDate, type Unit } from "../src/briefing.js";
import { bracketsFromEvent, marketDegrees, parseBracket } from "../src/market.js";
import { SETTLEMENT_STATIONS, MARKET_CITIES, polymarketEventSlug } from "../src/stations.js";
import { RAW_BASE } from "../src/scoreboard.js";
import { brierScore, localDayEnd, normalize, US_CITIES, v1Probabilities, addDays, type Member } from "../src/signal.js";
import { loadCalibration, localHourOf, v2Probabilities, type Calibration, type HourlyPoint, type Outcome, type SourceInput } from "../src/model-v2.js";
import { loadIntradayCalibration, marketBlend, v3Probabilities, type IntradayCalibration } from "../src/model-v3.js";
import { resolutionFromEvent } from "../src/scoreboard.js";
import type { StationBias } from "../src/station-bias.js";
import { PROXY_MODEL, gammaEvent, iemReports, priceHistory, singleRun, type HourlySeries, type ObsReport } from "./history.js";

const toUnit = (c: number, unit: Unit) => (unit === "F" ? (c * 9) / 5 + 32 : c);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const f4 = (x: number) => (Number.isFinite(x) ? x.toFixed(4) : "n/a");

// Latest 00/06/12/18 UTC run whose data was public by t (dissemination lag).
export function runBefore(t: number, lagHours: number): string {
  const avail = t - lagHours * 3600_000;
  const d = new Date(avail);
  const h = Math.floor(d.getUTCHours() / 6) * 6;
  return `${d.toISOString().slice(0, 10)}T${String(h).padStart(2, "0")}:00`;
}
export const LAG_H: Record<string, number> = { "MET Norway": 8, NWS: 3 };

interface Reconstructed {
  sources: { source: string; series: HourlySeries }[];
}

async function reconstruct(city: string, t: number): Promise<Reconstructed> {
  const st = SETTLEMENT_STATIONS[city];
  const names = US_CITIES.has(city) ? ["MET Norway", "NWS"] : ["MET Norway"];
  const sources: Reconstructed["sources"] = [];
  for (const source of names) {
    try {
      sources.push({ source, series: await singleRun(st.lat, st.lon, PROXY_MODEL[source], runBefore(t, LAG_H[source]), 5) });
    } catch (e) {
      if (!process.env.QUIET) process.stderr.write(`no ${source} run for ${city} before ${new Date(t).toISOString()}: ${(e as Error).message}\n`);
    }
  }
  return { sources };
}

function hourlyOf(series: HourlySeries, unit: Unit): HourlyPoint[] {
  const v = series.cols.temperature_2m ?? [];
  return series.times.map((at, i) => ({ at, value: v[i] })).filter((p): p is HourlyPoint => typeof p.value === "number").map((p) => ({ at: p.at, value: toUnit(p.value, unit) }));
}

// Max over hours of the local date (optionally only hours >= from), in unit.
function dayMax(h: HourlyPoint[], tz: string, date: string, from = -Infinity): number | null {
  let best: number | null = null;
  for (const p of h) if (p.at >= from && localDate(p.at, tz) === date) best = best === null ? p.value : Math.max(best, p.value);
  return best;
}

interface Case {
  city: string;
  date: string;
  t: number;
  unit: Unit;
  outcomes: Outcome[];
  winner: number;
}

interface Scored {
  v1: number[];
  v2: number[];
  v3: number[];
  // With the rolling station bias, when one was given.
  v2b?: number[];
  v3b?: number[];
  lead: number;
  observed: boolean;
}

const INTRADAY = loadIntradayCalibration();

export function scoreCase(c: Case, rec: Reconstructed, obs: ObsReport[], cal: Calibration, intraday: IntradayCalibration = INTRADAY, stationBias?: StationBias): Scored | null {
  const tz = CITIES[c.city].tz;
  const st = SETTLEMENT_STATIONS[c.city];
  const lead = Math.round((Date.parse(`${c.date}T00:00:00Z`) - Date.parse(`${localDate(c.t, tz)}T00:00:00Z`)) / 86400_000);
  const dayEnd = localDayEnd(c.date, tz);
  const localHour = localHourOf(c.t, tz);
  const hourT = Math.floor(c.t / 3600_000) * 3600_000;
  // Observations so far in the local day.
  let obsNow: { maxTenthsC: number; latestAt: number | null; latestTenthsC: number | null } | null = null;
  if (lead === 0) {
    for (const r of obs) {
      if (r.at > c.t || localDate(r.at, tz) !== c.date) continue;
      if (!obsNow) obsNow = { maxTenthsC: r.tenthsC, latestAt: r.at, latestTenthsC: r.tenthsC };
      else {
        obsNow.maxTenthsC = Math.max(obsNow.maxTenthsC, r.tenthsC);
        if (r.at > obsNow.latestAt!) {
          obsNow.latestAt = r.at;
          obsNow.latestTenthsC = r.tenthsC;
        }
      }
    }
  }
  const observedHigh = obsNow ? marketDegrees(obsNow.maxTenthsC, c.unit) : null;
  // v1 inputs as the live service built them: MET's high = max of its
  // timeseries in the local day from the current hour on; NWS's = the
  // daytime-period high (whole day), gone after 18:00 local on the day.
  const members: Member[] = [];
  const inputs: SourceInput[] = [];
  for (const s of rec.sources) {
    const h = hourlyOf(s.series, c.unit);
    const high = s.source === "MET Norway" ? dayMax(h, tz, c.date, hourT) : lead === 0 && localHour >= 18 ? null : dayMax(h, tz, c.date);
    if (high !== null) members.push({ value: high, weight: 1 });
    // Proxy daily highs are hourly-model maxima, which is what the
    // calibration measures, so the bias applies to both sources here.
    inputs.push({ source: s.source, high, hourly: h, dailyBias: true });
  }
  if (!members.length) return null;
  const n = members.length;
  members.forEach((m) => (m.weight = 1 / n));
  const v1 = v1Probabilities(members, c.outcomes, lead, c.unit, observedHigh);
  const input = { icao: st.icao, unit: c.unit, lead, now: c.t, dayEnd, localHour, sources: inputs, observed: obsNow, calibration: cal };
  const out = v2Probabilities(input, c.outcomes);
  const out3 = v3Probabilities({ ...input, intraday }, c.outcomes);
  if (!out || !out3) return null;
  const scored: Scored = { v1, v2: normalize(out.probabilities), v3: normalize(out3.probabilities), lead, observed: obsNow !== null };
  if (stationBias) {
    const b2 = v2Probabilities({ ...input, stationBias }, c.outcomes);
    const b3 = v3Probabilities({ ...input, stationBias, intraday }, c.outcomes);
    if (b2 && b3) {
      scored.v2b = normalize(b2.probabilities);
      scored.v3b = normalize(b3.probabilities);
    }
  }
  return scored;
}

// ---------------------------------------------------------------- part A

async function scoreboardReplay(cal: Calibration) {
  const sb = await cachedFresh(`${RAW_BASE}/scoreboard.json`);
  const resolutions = await cachedFresh(`${RAW_BASE}/resolutions.json`);
  const rows: { id: string; lead: number; observed: boolean; recorded: number; v1: number; v2: number; v3: number; market: number }[] = [];
  const obsCache = new Map<string, ObsReport[]>();
  for (const snapInfo of sb.snapshots ?? []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(snapInfo.day))) continue;
    const snap = await cachedFresh(`${RAW_BASE}/snapshots/${snapInfo.day}.json`);
    const t = Date.parse(snap.takenAt);
    for (const m of snap.markets ?? []) {
      const r = resolutions[m.marketId];
      if (!r || r.status !== "resolved" || !r.winner) continue;
      const winner = m.outcomes.findIndex((o: any) => o.label === r.winner);
      const outcomes = m.outcomes.map((o: any) => parseBracket(o.label));
      if (winner < 0 || outcomes.some((o: any) => !o)) continue;
      const st = SETTLEMENT_STATIONS[m.city];
      const key = `${st.icao}|${m.date}`;
      if (!obsCache.has(key)) obsCache.set(key, await iemReports(st.icao, addDays(m.date, -1), addDays(m.date, 2)));
      const rec = await reconstruct(m.city, t);
      const s = scoreCase({ city: m.city, date: m.date, t, unit: m.unit, outcomes, winner }, rec, obsCache.get(key)!, cal);
      if (!s) continue;
      rows.push({
        id: m.marketId,
        lead: s.lead,
        observed: s.observed,
        recorded: brierScore(m.outcomes.map((o: any) => o.agent), winner),
        v1: brierScore(s.v1, winner),
        v2: brierScore(s.v2, winner),
        v3: brierScore(s.v3, winner),
        market: brierScore(m.outcomes.map((o: any) => o.market), winner),
      });
    }
  }
  return rows;
}

// Scoreboard files change every day: read them live, never from the disk cache.
async function cachedFresh(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------- part B

function syntheticLadder(centre: number, unit: Unit): Outcome[] {
  const out: Outcome[] = [];
  if (unit === "F") {
    const c = Math.round(centre);
    const lo = c - (c % 2 === 0 ? 0 : 1) - 8; // even lows, like 54-55
    out.push({ low: null, high: lo - 1 });
    for (let i = 0; i < 9; i++) out.push({ low: lo + 2 * i, high: lo + 2 * i + 1 });
    out.push({ low: lo + 18, high: null });
  } else {
    const c = Math.round(centre);
    out.push({ low: null, high: c - 5 });
    for (let d = c - 4; d <= c + 4; d++) out.push({ low: d, high: d });
    out.push({ low: c + 5, high: null });
  }
  return out;
}

async function historyBacktest(cal: Calibration, start: string, end: string) {
  const rows: { city: string; date: string; lead: number; hourUtc: number; observed: boolean; v1: number; v2: number; v3: number }[] = [];
  for (const city of MARKET_CITIES) {
    const st = SETTLEMENT_STATIONS[city];
    const tz = CITIES[city].tz;
    const unit = CITIES[city].unit as Unit;
    const obs = await iemReports(st.icao, addDays(start, -1), addDays(end, 3));
    for (let day = start; day <= end; day = addDays(day, 1)) {
      for (const hourUtc of [13, 19]) {
        const t = Date.parse(`${day}T${String(hourUtc).padStart(2, "0")}:00:00Z`);
        const today = localDate(t, tz);
        const rec = await reconstruct(city, t);
        for (const lead of [0, 1]) {
          const date = addDays(today, lead);
          const dayObs = obs.filter((r) => localDate(r.at, tz) === date);
          if (dayObs.length < 18) continue;
          const truth = marketDegrees(Math.max(...dayObs.map((r) => r.tenthsC)), unit);
          const met = rec.sources.find((s) => s.source === "MET Norway");
          const centre = met ? dayMax(hourlyOf(met.series, unit), tz, date) : null;
          if (centre === null) continue;
          const outcomes = syntheticLadder(centre, unit);
          const winner = outcomes.findIndex((o) => (o.low === null || truth >= o.low) && (o.high === null || truth <= o.high));
          const s = scoreCase({ city, date, t, unit, outcomes, winner }, rec, obs, cal);
          if (!s) continue;
          rows.push({ city, date, lead, hourUtc, observed: s.observed, v1: brierScore(s.v1, winner), v2: brierScore(s.v2, winner), v3: brierScore(s.v3, winner) });
        }
      }
    }
    process.stderr.write(`${city} done (${rows.length} cases)\n`);
  }
  return rows;
}

// ---------------------------------------------------------------- part C

// Snapshot times scored in part C: the scoreboard's (13:00 UTC the day
// before the market's day, lead about 1 day) and three same-day times.
export const MARKET_SNAPSHOTS: { name: string; at: (date: string, tz: string) => number }[] = [
  { name: "D-1 13:00 UTC", at: (date) => Date.parse(`${addDays(date, -1)}T13:00:00Z`) },
  { name: "D 13:00 UTC", at: (date) => Date.parse(`${date}T13:00:00Z`) },
  { name: "D 10:00 local", at: (date, tz) => localDayEnd(addDays(date, -1), tz) + 10 * 3600_000 },
  { name: "D 14:00 local", at: (date, tz) => localDayEnd(addDays(date, -1), tz) + 14 * 3600_000 },
];
export const BLEND_WEIGHTS = [0, 0.25, 0.5, 0.75, 1];

export interface MarketRow {
  city: string;
  date: string;
  snapshot: string;
  lead: number;
  observed: boolean;
  winner: number;
  v2: number[];
  v3: number[];
  market: number[];
  v2b?: number[];
  v3b?: number[];
}

// YES price of a token at t: the last hourly point at or before t (a point's
// price is the price as of its timestamp, checked against the API's as_of).
const priceAt = (pts: { at: number; price: number }[], t: number) => {
  let p: number | null = null;
  for (const x of pts) if (x.at <= t) p = x.price;
  return p;
};

// Resolved Polymarket markets START..END with the market's own outcome ladder,
// its hourly YES prices at each snapshot time and the winning outcome.
// biasFor, when given, returns the rolling station bias known at a snapshot:
// built only from local dates before `before` (the station's local date at
// the snapshot), so nothing after the snapshot is used.
export async function marketBacktest(cal: Calibration, start: string, end: string, intraday: IntradayCalibration = INTRADAY, biasFor?: (icao: string, before: string) => StationBias | undefined) {
  const rows: MarketRow[] = [];
  let truthMismatch = 0;
  for (const city of MARKET_CITIES) {
    const st = SETTLEMENT_STATIONS[city];
    const tz = CITIES[city].tz;
    const obs = await iemReports(st.icao, addDays(start, -2), addDays(end, 2));
    for (let date = start; date <= end; date = addDays(date, 1)) {
      const event = await gammaEvent(polymarketEventSlug(city, date)).catch(() => null);
      const res = event ? resolutionFromEvent(event, Date.now()) : undefined;
      if (!event || !res?.winner) continue;
      const brackets = bracketsFromEvent(event);
      const winner = brackets.findIndex((b) => b.label === res.winner);
      if (winner < 0 || brackets.some((b) => b.unit !== brackets[0].unit)) continue;
      const unit = brackets[0].unit;
      // Cross-check the winner against the IEM archive (same reading rules).
      const dayObs = obs.filter((r) => localDate(r.at, tz) === date);
      if (dayObs.length) {
        const t = marketDegrees(Math.max(...dayObs.map((r) => r.tenthsC)), unit);
        const b = brackets[winner];
        if (!((b.low === null || t >= b.low) && (b.high === null || t <= b.high))) truthMismatch++;
      }
      const t0 = Date.parse(`${date}T00:00:00Z`);
      const tokens = brackets.map((b) => {
        const m = (event.markets ?? []).find((x: any) => x.groupItemTitle === b.label);
        try {
          return JSON.parse(m.clobTokenIds)[0] as string;
        } catch {
          return null;
        }
      });
      if (tokens.some((x) => !x)) continue;
      const hist = await Promise.all(tokens.map((tk) => priceHistory(tk!, t0 - 3 * 86400_000, t0 + 2 * 86400_000)));
      for (const snap of MARKET_SNAPSHOTS) {
        const t = snap.at(date, tz);
        if (t >= localDayEnd(date, tz)) continue;
        const market = impliedFromPrices(hist.map((h) => priceAt(h, t)));
        if (!market) continue;
        const rec = await reconstruct(city, t);
        const sb = biasFor ? (biasFor(st.icao, localDate(t, tz)) ?? {}) : undefined;
        const s = scoreCase({ city, date, t, unit, outcomes: brackets, winner }, rec, obs, cal, intraday, sb);
        if (!s) continue;
        rows.push({ city, date, snapshot: snap.name, lead: s.lead, observed: s.observed, winner, v2: s.v2, v3: s.v3, market, ...(s.v2b ? { v2b: s.v2b, v3b: s.v3b } : {}) });
      }
    }
    if (!process.env.QUIET) process.stderr.write(`${city} done (${rows.length} cases)\n`);
  }
  return { rows, truthMismatch };
}

function impliedFromPrices(ps: (number | null)[]): number[] | null {
  if (ps.some((p) => p === null || !Number.isFinite(p))) return null;
  const s = (ps as number[]).reduce((a, b) => a + b, 0);
  return s > 0 ? (ps as number[]).map((p) => p / s) : null;
}

export function blendBrier(rows: MarketRow[], model: "v2" | "v3", w: number): number {
  return mean(rows.map((r) => brierScore(normalize(marketBlend(r[model], r.market, w)), r.winner)));
}

function printMarketTable(rows: MarketRow[], start: string, end: string) {
  const days = [...new Set(rows.map((r) => r.date))].sort();
  const mid = days[Math.floor(days.length / 2)];
  console.log(`\nPart C: resolved Polymarket markets ${start}..${end}, the market's own ladders and hourly prices`);
  console.log(`  ${"snapshot".padEnd(16)} ${"n".padStart(4)}  v2      v3      market  v3+mkt w=0.25/0.5/0.75   v3<v2  v3<mkt  best w (fit on other half)`);
  for (const name of [...MARKET_SNAPSHOTS.map((s) => s.name), "all"]) {
    const rs = name === "all" ? rows : rows.filter((r) => r.snapshot === name);
    if (!rs.length) continue;
    const b = (m: "v2" | "v3", w: number) => blendBrier(rs, m, w);
    // Honest blend weight: chosen on one half of the days, scored on the other.
    const a = rs.filter((r) => r.date < mid);
    const z = rs.filter((r) => r.date >= mid);
    const pick = (fit: MarketRow[]) => BLEND_WEIGHTS.reduce((best, w) => (blendBrier(fit, "v3", w) < blendBrier(fit, "v3", best) ? w : best), 0);
    const wa = a.length ? pick(a) : 0;
    const wz = z.length ? pick(z) : 0;
    const cross = (blendBrier(z, "v3", wa) * z.length + blendBrier(a, "v3", wz) * a.length) / rs.length;
    const v3s = rs.map((r) => brierScore(r.v3, r.winner));
    const v2s = rs.map((r) => brierScore(r.v2, r.winner));
    const ms = rs.map((r) => brierScore(r.market, r.winner));
    console.log(
      `  ${name.padEnd(16)} ${String(rs.length).padStart(4)}  ${f4(b("v2", 0))}  ${f4(b("v3", 0))}  ${f4(b("v3", 1))}  ${f4(b("v3", 0.25))}/${f4(b("v3", 0.5))}/${f4(b("v3", 0.75))}  ${String(v3s.filter((x, i) => x < v2s[i] - 1e-9).length).padStart(4)}  ${String(v3s.filter((x, i) => x < ms[i]).length).padStart(5)}   w=${wa}|${wz} -> ${f4(cross)}`,
    );
  }
}

// ---------------------------------------------------------------- main

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cal = loadCalibration();
  console.log(`calibration window ${cal.window.start}..${cal.window.end} (generated ${cal.generatedAt || "never"})`);
  const args = process.argv.slice(2);
  const hi = args.indexOf("--history");
  const onlyHistory = args.includes("--history-only");
  if (!onlyHistory && !args.includes("--markets-only")) {
    const a = await scoreboardReplay(cal);
    console.log(`\nPart A: scoreboard replay, ${a.length} resolved markets`);
    for (const r of a) console.log(`  ${r.id.padEnd(52)} lead ${r.lead} obs ${r.observed ? "y" : "n"}  recorded-v1 ${f4(r.recorded)}  v1 ${f4(r.v1)}  v2 ${f4(r.v2)}  v3 ${f4(r.v3)}  market ${f4(r.market)}`);
    const line = (label: string, rs: typeof a) =>
      console.log(`  ${label.padEnd(26)} n=${String(rs.length).padStart(3)}  recorded v1 ${f4(mean(rs.map((r) => r.recorded)))}  replayed v1 ${f4(mean(rs.map((r) => r.v1)))}  replayed v2 ${f4(mean(rs.map((r) => r.v2)))}  replayed v3 ${f4(mean(rs.map((r) => r.v3)))}  market ${f4(mean(rs.map((r) => r.market)))}  v3 better than market on ${rs.filter((r) => r.v3 < r.market).length}`);
    line("all", a);
    line("same day, observed high", a.filter((r) => r.observed));
    line("other", a.filter((r) => !r.observed));
  }
  const mi = args.indexOf("--markets");
  if (mi >= 0) {
    const start = args[mi + 1] && !args[mi + 1].startsWith("--") ? args[mi + 1] : "2026-12-01";
    const end = args[mi + 2] && !args[mi + 2].startsWith("--") ? args[mi + 2] : "2026-12-14";
    const { rows, truthMismatch } = await marketBacktest(cal, start, end);
    if (args.includes("--json")) writeFileSync(".cache/market-rows.json", JSON.stringify(rows));
    printMarketTable(rows, start, end);
    console.log(`  markets: ${new Set(rows.map((r) => `${r.city}|${r.date}`)).size}; winner disagrees with the IEM archive max on ${truthMismatch}`);
  }
  if (hi >= 0 || onlyHistory) {
    const start = (hi >= 0 && args[hi + 1] && !args[hi + 1].startsWith("--") ? args[hi + 1] : null) ?? "2026-12-01";
    const end = (hi >= 0 && args[hi + 2] && !args[hi + 2].startsWith("--") ? args[hi + 2] : null) ?? "2026-12-12";
    const b = await historyBacktest(cal, start, end);
    console.log(`\nPart B: history ${start}..${end}, synthetic ladders, no market prices`);
    const line = (label: string, rs: typeof b) => console.log(`  ${label.padEnd(30)} n=${String(rs.length).padStart(4)}  v1 ${f4(mean(rs.map((r) => r.v1)))}  v2 ${f4(mean(rs.map((r) => r.v2)))}  v3 ${f4(mean(rs.map((r) => r.v3)))}  v3 better than v2 on ${rs.filter((r) => r.v3 < r.v2 - 1e-9).length}, worse on ${rs.filter((r) => r.v3 > r.v2 + 1e-9).length}`);
    line("all", b);
    line("lead 0, observed high", b.filter((r) => r.lead === 0 && r.observed));
    line("lead 0, 19:00 UTC", b.filter((r) => r.lead === 0 && r.hourUtc === 19));
    line("lead 1", b.filter((r) => r.lead === 1));
    for (const city of MARKET_CITIES) line(`  ${city}`, b.filter((r) => r.city === city));
  }
}
