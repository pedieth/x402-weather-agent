// Free settlement alerts (GET /settlement/alerts, MCP get_settlement_alerts).
//
// Stateless: every event is derived from the same settlement reports as
// /settlement/today (src/settlement.ts), each with the moment it happened,
// and the caller asks for the events since a time of its choosing (poll with
// since = the previous call's `until`). Nothing is stored and no extra
// upstream call is made: the reports are the cached /settlement/today ones.
//
// Events, for markets whose station-local day is today:
//   bracket_ruled_out    a bracket the observed max has passed (at = the first
//                        reading above it)
//   favourite_ruled_out  the same, for the market's current favourite
//   rounding_edge        the max so far is 0.1 °C from a rounding boundary
//                        (at = when that max was observed)
//   stale_observations   no routine report for 75 minutes while the day is in
//                        progress (at = last report + 75 minutes)
//   no_observations      no qualifying reading 75 minutes into the local day
//   late_in_day          less than an hour of the local day left
//
// Not financial advice. Not affiliated with Polymarket.
import { GAP_MINUTES, SETTLEMENT_DISCLAIMER, type SettlementReport } from "./settlement.js";

export const ALERT_TYPES = ["bracket_ruled_out", "favourite_ruled_out", "rounding_edge", "stale_observations", "no_observations", "late_in_day"] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

export interface SettlementAlert {
  id: string; // stable for the same event: marketId:type[:bracket]:at
  at: string; // ISO, when it happened
  type: AlertType;
  marketId: string;
  city: string;
  date: string;
  url: string;
  unit: "C" | "F";
  bracket?: string;
  observed: { maxCelsius: number; maxMarketValue: number; maxAt: string } | null;
  hoursLeft: number;
  note: string;
}

export const ALERTS_DEFAULT_LOOKBACK_MS = 60 * 60_000;
export const ALERTS_MAX_LOOKBACK_MS = 36 * 3600_000;
export const ALERTS_MAX_EVENTS = 500;

export class AlertsInputError extends Error {}

// since: ISO time or absent (default: the last hour). Older than 36 hours is
// clamped (the reports only cover today's local days); a future time or an
// unreadable value is an input error.
export function alertsWindow(since: string | undefined | null, now: number): { from: number; clamped: boolean } {
  if (since === undefined || since === null || since === "") return { from: now - ALERTS_DEFAULT_LOOKBACK_MS, clamped: false };
  if (String(since).length > 40) throw new AlertsInputError("since must be an ISO 8601 time, e.g. 2026-12-19T09:00:00Z");
  const t = Date.parse(String(since));
  if (!Number.isFinite(t)) throw new AlertsInputError("since must be an ISO 8601 time, e.g. 2026-12-19T09:00:00Z");
  if (t > now + 60_000) throw new AlertsInputError("since is in the future");
  if (t < now - ALERTS_MAX_LOOKBACK_MS) return { from: now - ALERTS_MAX_LOOKBACK_MS, clamped: true };
  return { from: t, clamped: false };
}

const iso = (ms: number) => new Date(ms).toISOString();

// Every event in the reports with at in [from, now], newest first.
export function alertsFrom(reports: SettlementReport[], from: number, now: number): SettlementAlert[] {
  const out: SettlementAlert[] = [];
  for (const r of reports) {
    const unit = r.settlement.unit;
    const observed = r.observed ? { maxCelsius: r.observed.maxCelsius, maxMarketValue: r.observed.maxMarketValue, maxAt: r.observed.maxAt } : null;
    const push = (type: AlertType, atMs: number, note: string, bracket?: string) => {
      if (!Number.isFinite(atMs) || atMs < from || atMs > now) return;
      const at = iso(atMs);
      out.push({ id: [r.marketId, type, bracket ?? "", at].join(":"), at, type, marketId: r.marketId, city: r.city, date: r.date, url: r.url, unit, ...(bracket ? { bracket } : {}), observed, hoursLeft: r.localDay.hoursLeft, note });
    };
    const has = (code: string) => r.risks.some((x) => x.code === code);
    const riskNote = (code: string) => r.risks.find((x) => x.code === code)?.note ?? "";
    for (const b of r.brackets) {
      if (b.status !== "dead" || !b.deadAt || !/^observed max/.test(b.deadReason ?? "")) continue;
      const isFav = r.favourite?.label === b.label;
      push(isFav ? "favourite_ruled_out" : "bracket_ruled_out", Date.parse(b.deadAt), `${b.label} is ruled out: ${b.deadReason}.${isFav ? " It is the market's favourite." : ""}${b.yesPrice !== null ? ` YES price ${b.yesPrice}.` : ""}`, b.label);
    }
    if (has("rounding_edge") && r.observed) push("rounding_edge", Date.parse(r.observed.maxAt), riskNote("rounding_edge"));
    if (has("stale_observations") && r.observed) push("stale_observations", Date.parse(r.observed.lastObservationAt) + GAP_MINUTES * 60_000, riskNote("stale_observations"));
    if (has("no_observations") && r.phase === "in_progress") push("no_observations", Date.parse(r.localDay.start) + GAP_MINUTES * 60_000, riskNote("no_observations"));
    if (has("late_in_day")) push("late_in_day", Date.parse(r.localDay.end) - 3600_000, riskNote("late_in_day"));
  }
  return out.sort((a, b) => (a.at === b.at ? a.id.localeCompare(b.id) : a.at < b.at ? 1 : -1)).slice(0, ALERTS_MAX_EVENTS);
}

export interface SettlementAlerts {
  generatedAt: string;
  since: string;
  until: string;
  sinceClamped: boolean;
  count: number;
  events: SettlementAlert[];
  types: readonly AlertType[];
  marketsChecked: number;
  how: string;
  disclaimer: string;
}

export async function settlementAlerts(q: { since?: string | null }, today: () => Promise<{ markets: SettlementReport[] }>, now: number): Promise<SettlementAlerts> {
  const { from, clamped } = alertsWindow(q.since, now);
  const t = await today();
  const events = alertsFrom(t.markets, from, now);
  return {
    generatedAt: iso(now),
    since: iso(from),
    until: iso(now),
    sinceClamped: clamped,
    count: events.length,
    events,
    types: ALERT_TYPES,
    marketsChecked: t.markets.length,
    how: "Stateless: derived from the /settlement/today reports (markets whose station-local day is today), each event with the time it happened. Poll with since = the previous answer's until; ids are stable, so repeats can be dropped. since defaults to one hour ago and is clamped to 36 hours.",
    disclaimer: SETTLEMENT_DISCLAIMER,
  };
}
