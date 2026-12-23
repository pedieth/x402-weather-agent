// Fresh weather markets: Polymarket "Highest temperature in <city> on <date>"
// markets opened in the last few days, newest first.
//   GET /markets/new        indexable HTML page (same look as /cities)
//   GET /markets/new.rss    RSS 2.0 feed
//   GET /markets/new.json   JSON
//   MCP get_new_markets     free, read-only
// Built only from the existing market discovery (src/settlement.ts
// discoverMarkets, cached a few minutes) and the time gamma says each market
// was created. Fails safe: when Polymarket cannot be read the list is empty
// and `unavailable` is true; nothing here ever throws to a caller.
import { discoverMarkets, marketOpenedAt, stationInfo, type MarketDescriptor, type SettlementDeps } from "./settlement.js";
import { CITY_SLUG_RE } from "./city-pages.js";

export const NEW_MARKETS_DAYS = 7;
export const NEW_MARKETS_MAX_DAYS = 14;
export const NEW_MARKETS_LIMIT = 300;
export const NEW_MARKETS_DISCLAIMER = "Experimental. Not financial advice. Not affiliated with Polymarket. Each market resolves on its own rules and resolution source.";

export interface NewMarket {
  marketId: string; // gamma event slug
  title: string | null;
  city: string;
  citySlug: string;
  date: string; // market (station-local) date, YYYY-MM-DD
  openedAt: string; // ISO time the market was created on Polymarket
  station: string | null;
  unit: string;
  timezone: string | null;
  brackets: number;
  volume: number | null;
  liquidity: number | null;
  url: string; // Polymarket event
  cityPage: string | null; // path of this service's city page
}

export interface NewMarketsResult {
  generatedAt: string;
  windowDays: number;
  since: string;
  count: number;
  markets: NewMarket[];
  unavailable?: boolean;
  disclaimer: string;
}

export interface NewMarketsQuery {
  days?: number;
  city?: string;
}

// Pure: descriptors + opened times -> the fresh list, newest first.
export function selectNewMarkets(markets: readonly MarketDescriptor[], opened: (marketId: string) => string | undefined, now: number, q: NewMarketsQuery = {}): NewMarket[] {
  const days = clampDays(q.days);
  const since = now - days * 86400_000;
  const want = normCity(q.city);
  const out: NewMarket[] = [];
  for (const m of markets) {
    const at = opened(m.marketId);
    const t = at ? Date.parse(at) : NaN;
    if (!Number.isFinite(t) || t < since || t > now + 3600_000) continue;
    if (want && normCity(m.city) !== want && m.citySlug !== want && (m.stationId ?? "").toLowerCase() !== want) continue;
    let tz: string | null = null;
    try {
      tz = stationInfo(m)?.timezone ?? null;
    } catch {
      tz = null;
    }
    out.push({
      marketId: m.marketId,
      title: m.title,
      city: m.city,
      citySlug: m.citySlug,
      date: m.date,
      openedAt: new Date(t).toISOString(),
      station: m.stationId,
      unit: m.rules.unit,
      timezone: tz,
      brackets: m.brackets.length,
      volume: m.volume,
      liquidity: m.liquidity,
      url: m.url,
      cityPage: CITY_SLUG_RE.test(m.citySlug) ? `/city/${m.citySlug}` : null,
    });
  }
  return out.sort((a, b) => b.openedAt.localeCompare(a.openedAt) || a.date.localeCompare(b.date) || a.city.localeCompare(b.city)).slice(0, NEW_MARKETS_LIMIT);
}

export function clampDays(d: unknown): number {
  const n = typeof d === "string" ? Number(d) : d;
  if (typeof n !== "number" || !Number.isFinite(n)) return NEW_MARKETS_DAYS;
  return Math.min(NEW_MARKETS_MAX_DAYS, Math.max(1, Math.floor(n)));
}

const normCity = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, "-").slice(0, 60);

export interface NewMarketsDeps extends SettlementDeps {
  discover?: (deps: SettlementDeps) => Promise<MarketDescriptor[]>;
  opened?: (marketId: string) => string | undefined;
}

// Never throws: an upstream failure gives an empty list with unavailable: true.
export async function newMarketsList(q: NewMarketsQuery = {}, deps: NewMarketsDeps = {}): Promise<NewMarketsResult> {
  const now = (deps.now ?? Date.now)();
  const days = clampDays(q.days);
  const base = { generatedAt: new Date(now).toISOString(), windowDays: days, since: new Date(now - days * 86400_000).toISOString(), disclaimer: NEW_MARKETS_DISCLAIMER };
  try {
    const markets = await (deps.discover ?? discoverMarkets)({ fetch: deps.fetch, now: deps.now });
    const list = selectNewMarkets(markets, deps.opened ?? marketOpenedAt, now, { days, city: q.city });
    return { ...base, count: list.length, markets: list };
  } catch {
    return { ...base, count: 0, markets: [], unavailable: true };
  }
}
