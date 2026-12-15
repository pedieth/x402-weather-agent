// Daily settlement archive (GET /settlement/history).
//
// Once a market is resolved on Polymarket, the scheduled scoreboard job
// (src/scoreboard-job.ts, run by .github/workflows/scoreboard.yml) records it
// once: the winning bracket Polymarket resolved (the official result), and the
// station maximum for that local day as read here (the same reading as
// /settlement: routine METAR reports at the resolution station, T-group
// tenths, the market's rounding), with the bracket that reading falls in and
// whether the two agree. Files on the public scoreboard-data branch:
//
//   scoreboard/settlement-history/index.json         dates and cities archived
//   scoreboard/settlement-history/<date>.json        every market of that date
//   scoreboard/settlement-history/cities/<slug>.json every archived market of a city
//
// A record is written once and never rewritten. A market whose observations
// cannot be read right now is retried on the next run while its local day
// started less than 160 hours ago (the reach of one METAR request); after that
// it is left out rather than archived without a reading. Hong Kong settles on
// the Observatory's Daily Extract, which is not read here, so its records
// carry the winner only (observed: null).
// Informational only, not financial advice. Not affiliated with Polymarket.
import fs from "node:fs";
import path from "node:path";
import { GAMMA_API } from "./market.js";
import { USER_AGENT } from "./briefing.js";
import { resolutionFromEvent, RAW_BASE } from "./scoreboard.js";
import { describeEvent, discoverMarkets, localDayBounds, matchCity, MONTHS, settlementReports, stationInfo, SETTLEMENT_DISCLAIMER, type MarketDescriptor, type SettlementDeps } from "./settlement.js";
import { RESOLUTION_STATIONS, HKO_STATION } from "./settlement-stations.js";

export const ARCHIVE_DIR = "settlement-history";
export const ARCHIVE_RAW_BASE = `${RAW_BASE}/${ARCHIVE_DIR}`;
export const ARCHIVE_LOOKBACK_DAYS = 6; // market dates checked each run: today and the 6 days before (UTC)
export const ARCHIVE_OBS_REACH_H = 160; // observations are read only for local days that started this recently
export const ARCHIVE_CITY_MAX = 400; // records kept per city file
export const ARCHIVE_METHOD =
  "winner = the bracket Polymarket resolved (official result). observed = the station's highest qualifying reading for the market's local day as read by this service (routine METAR reports at the resolution station, SPECI excluded, tenths from the T-group remark, °F converted then rounded half up, as in /settlement), recorded once after the market resolved. agreesWithWinner compares the bracket holding that reading with the winner. Markets settling on Weather Underground or the Hong Kong Observatory can differ from a METAR reading.";

// Risk codes that describe the day's data (kept). The rest describe the moment
// the report was built (market closed, prices) and are dropped.
const KEPT_RISKS = new Set(["rounding_edge", "whole_degree_reading", "observation_gap", "no_observations", "fallback_source", "wunderground_source", "station_conflict", "station_changed", "hko_provisional", "rounding_unstated", "unknown_rules"]);

export interface ArchiveRecord {
  marketId: string;
  city: string;
  citySlug: string;
  date: string;
  url: string;
  settlementType: string;
  station: string | null;
  unit: string;
  resolutionSource: string | null;
  winner: string | null; // null when the market resolved void
  resolution: "resolved" | "void";
  archivedAt: string;
  observed: {
    maxCelsius: number;
    maxMarketValue: number;
    maxAt: string;
    maxAtLocal: string;
    precision: string;
    reportsCounted: number;
    source: string;
  } | null;
  observedBracket: string | null;
  agreesWithWinner: boolean | null;
  risks: string[];
  note?: string;
}

export interface ArchiveDay {
  date: string;
  updatedAt: string;
  count: number;
  markets: ArchiveRecord[];
  method: string;
  disclaimer: string;
}

export interface ArchiveCityFile {
  city: string;
  slug: string;
  station: string | null;
  updatedAt: string;
  count: number;
  markets: ArchiveRecord[]; // newest date first
  method: string;
  disclaimer: string;
}

export interface ArchiveIndex {
  updatedAt: string;
  dates: { date: string; count: number; agree: number; disagree: number; noObservation: number }[]; // newest first
  cities: { city: string; slug: string; station: string | null; count: number; latest: string }[];
  method: string;
  disclaimer: string;
}

export function marketSlug(citySlug: string, date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return `highest-temperature-in-${citySlug}-on-${MONTHS[m - 1]}-${d}-${y}`;
}

const addDaysUtc = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};
const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1) + "\n");
  fs.renameSync(tmp, file);
};

export function recordFrom(desc: MarketDescriptor, report: Awaited<ReturnType<typeof settlementReports>>["reports"][number] | null, res: { winner: string | null; status: "resolved" | "void" }, now: number, note?: string): ArchiveRecord {
  const o = report?.observed ?? null;
  const observedBracket = report?.observedBracket ?? null;
  return {
    marketId: desc.marketId,
    city: desc.city,
    citySlug: desc.citySlug,
    date: desc.date,
    url: desc.url,
    settlementType: desc.rules.type,
    station: desc.stationId,
    unit: desc.rules.unit,
    resolutionSource: desc.resolutionSource,
    winner: res.winner,
    resolution: res.status,
    archivedAt: new Date(now).toISOString(),
    observed: o ? { maxCelsius: o.maxCelsius, maxMarketValue: o.maxMarketValue, maxAt: o.maxAt, maxAtLocal: o.maxAtLocal, precision: o.maxPrecision, reportsCounted: o.reportsCounted, source: o.source } : null,
    observedBracket,
    agreesWithWinner: res.winner && observedBracket ? observedBracket === res.winner : null,
    risks: (report?.risks ?? []).map((r) => r.code).filter((c) => KEPT_RISKS.has(c)),
    ...(note ? { note } : {}),
  };
}

export interface ArchiveResult {
  checked: number;
  archived: string[];
  waiting: string[]; // resolved, but observations not readable yet; retried next run
  outOfReach: string[]; // resolved, but its local day is beyond the METAR source's reach; not archived
  errors: string[];
}

// Job step: archive every resolved market of the last few days not archived yet.
export async function runSettlementArchive(dir: string, deps: SettlementDeps = {}): Promise<ArchiveResult> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? Date.now)();
  const root = path.join(dir, "scoreboard", ARCHIVE_DIR);
  const result: ArchiveResult = { checked: 0, archived: [], waiting: [], outOfReach: [], errors: [] };

  // Cities: every city with an open market, plus the station table (cities
  // whose markets are all closed right now are still archived).
  const slugs = new Set<string>([...Object.values(RESOLUTION_STATIONS).map((s) => s.slug), HKO_STATION.slug]);
  try {
    for (const m of await discoverMarkets(deps)) slugs.add(m.citySlug);
  } catch (e: any) {
    result.errors.push(`market list: ${String(e?.message ?? e).slice(0, 120)}`);
  }

  const today = new Date(now).toISOString().slice(0, 10);
  const dates = Array.from({ length: ARCHIVE_LOOKBACK_DAYS + 1 }, (_, i) => addDaysUtc(today, -i));
  const done = new Set<string>();
  for (const d of dates) for (const r of readJson<ArchiveDay>(path.join(root, `${d}.json`))?.markets ?? []) done.add(r.marketId);
  const wanted = [...slugs].sort().flatMap((s) => dates.map((d) => marketSlug(s, d))).filter((id) => !done.has(id));

  // Resolved events, 20 slugs per gamma call.
  const resolved: { desc: MarketDescriptor; res: { winner: string | null; status: "resolved" | "void" } }[] = [];
  for (let i = 0; i < wanted.length; i += 20) {
    const batch = wanted.slice(i, i + 20);
    try {
      const qs = batch.map((s) => `slug=${encodeURIComponent(s)}`).join("&");
      const res = await doFetch(`${GAMMA_API}/events?${qs}`, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`gamma answered ${res.status}`);
      const list: any = await res.json();
      for (const e of Array.isArray(list) ? list : []) {
        if (!batch.includes(e?.slug)) continue;
        result.checked++;
        const r = resolutionFromEvent(e, now);
        const desc = r && describeEvent(e);
        if (r && desc) resolved.push({ desc, res: r });
      }
    } catch (e: any) {
      result.errors.push(`gamma: ${String(e?.message ?? e).slice(0, 120)}`);
    }
  }
  if (!resolved.length) return result;

  // Observations for the ones still within reach of the METAR source.
  const inReach = (d: MarketDescriptor) => {
    const st = stationInfo(d);
    return localDayBounds(d.date, st?.timezone ?? "UTC").start >= now - ARCHIVE_OBS_REACH_H * 3600_000;
  };
  const reachable = resolved.filter((r) => r.desc.rules.type !== "hko" && inReach(r.desc)).map((r) => r.desc);
  const reports = new Map<string, Awaited<ReturnType<typeof settlementReports>>["reports"][number]>();
  if (reachable.length) {
    try {
      const out = await settlementReports(reachable, deps);
      for (const r of out.reports) reports.set(r.marketId, r);
    } catch (e: any) {
      result.errors.push(`observations: ${String(e?.message ?? e).slice(0, 120)}`);
    }
  }

  const records: ArchiveRecord[] = [];
  for (const { desc, res } of resolved) {
    if (desc.rules.type === "hko") {
      records.push(recordFrom(desc, null, res, now, `Hong Kong settles on the Observatory's Daily Extract (${desc.resolutionSource ?? HKO_STATION.name}), which this service does not read; the winner is recorded without a station reading.`));
      continue;
    }
    const report = reports.get(desc.marketId) ?? null;
    if (report?.observed) records.push(recordFrom(desc, report, res, now));
    else if (!inReach(desc)) result.outOfReach.push(desc.marketId);
    else result.waiting.push(desc.marketId);
  }
  if (!records.length) return result;

  // Day files: add, never rewrite.
  const byDate = new Map<string, ArchiveRecord[]>();
  for (const r of records) byDate.set(r.date, [...(byDate.get(r.date) ?? []), r]);
  const iso = new Date(now).toISOString();
  for (const [date, recs] of byDate) {
    const file = path.join(root, `${date}.json`);
    const prev = readJson<ArchiveDay>(file);
    const have = new Set((prev?.markets ?? []).map((m) => m.marketId));
    const markets = [...(prev?.markets ?? []), ...recs.filter((r) => !have.has(r.marketId))].sort((a, b) => a.city.localeCompare(b.city));
    writeJson(file, { date, updatedAt: iso, count: markets.length, markets, method: ARCHIVE_METHOD, disclaimer: SETTLEMENT_DISCLAIMER } satisfies ArchiveDay);
  }
  // City files.
  const byCity = new Map<string, ArchiveRecord[]>();
  for (const r of records) byCity.set(r.citySlug, [...(byCity.get(r.citySlug) ?? []), r]);
  for (const [slug, recs] of byCity) {
    const file = path.join(root, "cities", `${slug}.json`);
    const prev = readJson<ArchiveCityFile>(file);
    const have = new Set((prev?.markets ?? []).map((m) => m.marketId));
    const markets = [...(prev?.markets ?? []), ...recs.filter((r) => !have.has(r.marketId))].sort((a, b) => b.date.localeCompare(a.date)).slice(0, ARCHIVE_CITY_MAX);
    const latest = markets[0];
    writeJson(file, { city: latest.city, slug, station: latest.station, updatedAt: iso, count: markets.length, markets, method: ARCHIVE_METHOD, disclaimer: SETTLEMENT_DISCLAIMER } satisfies ArchiveCityFile);
  }
  writeJson(path.join(root, "index.json"), buildIndex(root, iso));
  result.archived = records.map((r) => r.marketId).sort();
  return result;
}

// The index is rebuilt from the day and city files every time.
export function buildIndex(root: string, updatedAt: string): ArchiveIndex {
  const dates: ArchiveIndex["dates"] = [];
  for (const f of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
    const day = readJson<ArchiveDay>(path.join(root, f));
    if (!day) continue;
    const ms = day.markets ?? [];
    dates.push({ date: day.date, count: ms.length, agree: ms.filter((m) => m.agreesWithWinner === true).length, disagree: ms.filter((m) => m.agreesWithWinner === false).length, noObservation: ms.filter((m) => !m.observed).length });
  }
  dates.sort((a, b) => b.date.localeCompare(a.date));
  const cities: ArchiveIndex["cities"] = [];
  const cdir = path.join(root, "cities");
  for (const f of fs.existsSync(cdir) ? fs.readdirSync(cdir) : []) {
    if (!f.endsWith(".json")) continue;
    const c = readJson<ArchiveCityFile>(path.join(cdir, f));
    if (c?.markets?.length) cities.push({ city: c.city, slug: c.slug, station: c.station, count: c.markets.length, latest: c.markets[0].date });
  }
  cities.sort((a, b) => a.city.localeCompare(b.city));
  return { updatedAt, dates, cities, method: ARCHIVE_METHOD, disclaimer: SETTLEMENT_DISCLAIMER };
}

// ------------------------------------------------------------------ reading (web service)

export class HistoryNotFound extends Error {}
export const HISTORY_CACHE_MS = 10 * 60_000;

export interface HistoryQuery {
  city?: string;
  date?: string;
}

export function createHistoryReader(deps: { fetch?: typeof fetch; now?: () => number; base?: string } = {}) {
  const base = deps.base ?? ARCHIVE_RAW_BASE;
  const cache = new Map<string, { at: number; value: Promise<any> }>();
  const get = (rel: string): Promise<any | null> => {
    const now = (deps.now ?? Date.now)();
    const hit = cache.get(rel);
    if (hit && now - hit.at < HISTORY_CACHE_MS) return hit.value;
    const value = (async () => {
      const res = await (deps.fetch ?? fetch)(`${base}/${rel}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`archive answered ${res.status}`);
      return res.json();
    })();
    cache.set(rel, { at: now, value });
    value.catch(() => cache.get(rel)?.value === value && cache.delete(rel));
    if (cache.size > 200) for (const [k, v] of cache) if (now - v.at > HISTORY_CACHE_MS) cache.delete(k);
    return value;
  };

  return async function readHistory(q: HistoryQuery): Promise<unknown> {
    const index: ArchiveIndex | null = await get("index.json");
    if (!index) throw new HistoryNotFound("the settlement archive has no entries yet");
    const common = { method: index.method, disclaimer: SETTLEMENT_DISCLAIMER, files: "https://github.com/pedieth/x402-weather-agent/tree/scoreboard-data/scoreboard/settlement-history" };
    let slug: string | undefined;
    if (q.city) {
      slug = matchCity(q.city, index.cities.map((c) => ({ city: c.city, citySlug: c.slug, stationId: c.station })) as MarketDescriptor[]);
      if (!slug || !index.cities.some((c) => c.slug === slug)) throw new HistoryNotFound(`no archived markets for "${q.city.slice(0, 60)}"; archived cities: ${index.cities.map((c) => c.city).join(", ")}`);
    }
    if (q.date) {
      const day: ArchiveDay | null = await get(`${q.date}.json`);
      if (!day) throw new HistoryNotFound(`nothing archived for ${q.date}; archived dates: ${index.dates.map((d) => d.date).slice(0, 10).join(", ")}${index.dates.length > 10 ? ", ..." : ""}`);
      if (!slug) return { date: day.date, updatedAt: day.updatedAt, count: day.markets.length, markets: day.markets, ...common };
      const rec = day.markets.find((m) => m.citySlug === slug);
      if (!rec) throw new HistoryNotFound(`no archived market for ${q.city} on ${q.date}`);
      return { market: rec, ...common };
    }
    if (slug) {
      const c: ArchiveCityFile | null = await get(`cities/${slug}.json`);
      if (!c) throw new HistoryNotFound(`no archived markets for "${q.city}"`);
      return { city: c.city, slug: c.slug, station: c.station, updatedAt: c.updatedAt, count: c.markets.length, markets: c.markets, ...common };
    }
    return { updatedAt: index.updatedAt, dates: index.dates, cities: index.cities, usage: ["/settlement/history?date=YYYY-MM-DD", "/settlement/history?city=London", "/settlement/history?city=London&date=YYYY-MM-DD"], ...common };
  };
}
