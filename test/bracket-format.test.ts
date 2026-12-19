// Polymarket's US range titles changed from "46-47°F" to "46°F to 47°F" with
// the December 19, 2026 markets. Before the fix only the two open-ended tails
// of those ladders were read, so /signal and the scoreboard snapshot priced a
// 2-outcome "ladder" (live snapshot 2026-12-18: 9 US markets with 2 outcomes),
// /settlement listed 2 brackets, and a resolved market could be recorded void.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { parseBracket, bracketsFromEvent, unreadableOutcomes } = await import("../src/market.js");
const S = await import("../src/signal.js");
const { resolutionFromEvent } = await import("../src/scoreboard.js");
const { describeEvent, settlementReport, stationInfo } = await import("../src/settlement.js");
const { polymarketEventSlug } = await import("../src/stations.js");

const NEW_LADDER = ["33°F or below", "34°F to 35°F", "36°F to 37°F", "38°F to 39°F", "40°F to 41°F", "42°F to 43°F", "44°F to 45°F", "46°F to 47°F", "48°F to 49°F", "50°F to 51°F", "52°F or higher"];

function event(labels: string[], prices: number[], extra: Record<string, unknown> = {}) {
  return {
    slug: polymarketEventSlug("NYC", "2026-12-19"),
    title: "Highest temperature in NYC on December 19?",
    closed: false,
    resolutionSource: "https://aviationweather.gov/api/data/metar?ids=KLGA&format=raw&hours=30",
    markets: labels.map((label, i) => ({ groupItemTitle: label, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(prices[i]), String(1 - prices[i])]), active: true, closed: false })),
    ...extra,
  };
}

test('parseBracket reads "34°F to 35°F" as well as the older forms', () => {
  assert.deepEqual(parseBracket("34°F to 35°F"), { label: "34°F to 35°F", low: 34, high: 35, unit: "F" });
  assert.deepEqual(parseBracket("34 °F to 35 °F"), { label: "34 °F to 35 °F", low: 34, high: 35, unit: "F" });
  assert.deepEqual(parseBracket("-2°C to -1°C"), { label: "-2°C to -1°C", low: -2, high: -1, unit: "C" });
  // Older forms are unchanged.
  assert.deepEqual(parseBracket("46-47°F"), { label: "46-47°F", low: 46, high: 47, unit: "F" });
  assert.deepEqual(parseBracket("46 to 47°F"), { label: "46 to 47°F", low: 46, high: 47, unit: "F" });
  assert.deepEqual(parseBracket("45°F or below"), { label: "45°F or below", low: null, high: 45, unit: "F" });
  assert.deepEqual(parseBracket("6°C"), { label: "6°C", low: 6, high: 6, unit: "C" });
  // Mixed units are not a bracket.
  assert.equal(parseBracket("46°F to 47°C"), undefined);
});

test("bracketsFromEvent reads the full new-style ladder in order; nothing is unreadable", () => {
  const ev = event(NEW_LADDER, NEW_LADDER.map(() => 0.09));
  const b = bracketsFromEvent(ev);
  assert.equal(b.length, 11);
  assert.deepEqual(b.map((x) => [x.low, x.high]).slice(0, 3), [[null, 33], [34, 35], [36, 37]]);
  assert.deepEqual(unreadableOutcomes(ev), []);
});

test("signal: a ladder with unreadable outcomes is skipped, never priced over the outcomes it could read", () => {
  const ev = event(["33°F or below", "34 thru 35°F", "52°F or higher"], [0.1, 0.8, 0.1]);
  const sources = [{ source: "MET Norway" as const, highs: { "2026-12-19": 4 }, updatedAt: null }];
  const now = Date.parse("2026-12-18T12:30:00Z");
  const r = S.signalForMarket({ city: "NYC", date: "2026-12-19", event: ev, sources, observedHigh: null, now });
  assert.equal(r.signal, undefined);
  assert.match(r.skip!, /could not all be read/);
  // The full new-style ladder is priced over all 11 outcomes.
  const ok = S.signalForMarket({ city: "NYC", date: "2026-12-19", event: event(NEW_LADDER, NEW_LADDER.map(() => 1 / 11)), sources, observedHigh: null, now });
  assert.equal(ok.signal!.outcomes.length, 11);
  const sum = ok.signal!.outcomes.reduce((a, o) => a + o.agentProbability, 0);
  assert.ok(Math.abs(sum - 1) < 2e-3);
});

test("resolution: a new-style winner is recorded; unreadable outcomes wait instead of a false void", () => {
  const prices = NEW_LADDER.map((l) => (l === "40°F to 41°F" ? 1 : 0));
  const closed = event(NEW_LADDER, prices, { closed: true });
  for (const m of closed.markets as any[]) m.closed = true;
  assert.deepEqual(resolutionFromEvent(closed, 0), { winner: "40°F to 41°F", resolvedAt: new Date(0).toISOString(), status: "resolved" });
  const odd = event(["33°F or below", "34 thru 35°F", "52°F or higher"], [0, 1, 0], { closed: true });
  for (const m of odd.markets as any[]) m.closed = true;
  assert.equal(resolutionFromEvent(odd, 0), undefined);
});

test("settlement: unreadable outcome titles are flagged as a risk", () => {
  const desc = describeEvent(event(["33°F or below", "34 thru 35°F", "36°F to 37°F", "52°F or higher"], [0.1, 0.5, 0.3, 0.1]))!;
  assert.deepEqual(desc.unreadableOutcomes, ["34 thru 35°F"]);
  const report = settlementReport(desc, stationInfo(desc) ?? null, null, Date.parse("2026-12-19T12:00:00Z"));
  assert.ok(report.risks.some((r) => r.code === "unreadable_outcomes"));
  const clean = describeEvent(event(NEW_LADDER, NEW_LADDER.map(() => 0.09)))!;
  assert.equal(clean.unreadableOutcomes, undefined);
  assert.equal(clean.brackets.length, 11);
});
