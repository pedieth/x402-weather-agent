// /signal outputs gain outcomes[].blendedProbability (agent and market
// combined, report.blend says how); every existing field is unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";
setTestEnv("mainnet");
const S = await import("../src/signal.js");
const { blendProbabilities } = await import("../src/model-v4.js");
const { polymarketEventSlug } = await import("../src/stations.js");

const LADDER: [string, number][] = [["8°C or below", 0.05], ["9°C", 0.15], ["10°C", 0.5], ["11°C", 0.25], ["12°C or higher", 0.05]];
const event = (prices = LADDER.map(([, p]) => p)) => ({
  slug: polymarketEventSlug("London", "2026-12-20"), title: "Highest temperature in London on December 20?", closed: false, resolutionSource: "",
  markets: LADDER.map(([label], i) => ({ groupItemTitle: label, outcomes: '["Yes","No"]', outcomePrices: prices[i] === null ? "[]" : JSON.stringify([String(prices[i]), String(1 - (prices[i] as number))]) })),
});
const sources = [{ source: "MET Norway" as const, highs: { "2026-12-20": 9.1 }, updatedAt: null }];
const now = Date.parse("2026-12-19T12:30:00Z");

test("blendedProbability = log-linear pool at the configured weight; existing fields unchanged", () => {
  const r = S.signalForMarket({ city: "London", date: "2026-12-20", event: event(), sources, observedHigh: null, now, blend: { kind: "log-linear", marketWeight: 0.9 } });
  const o = r.signal!.outcomes;
  const agent = o.map((x) => x.agentProbability);
  const market = o.map((x) => x.marketProbability!);
  const want = blendProbabilities(agent, market, 0.9, "log-linear")!;
  o.forEach((x, i) => assert.ok(Math.abs(x.blendedProbability! - want[i]) < 2e-4));
  assert.ok(Math.abs(o.reduce((a, x) => a + x.blendedProbability!, 0) - 1) < 1e-3);
  for (const x of o) {
    assert.ok(Math.abs(x.model_minus_market! - (x.agentProbability - x.marketProbability!)) < 2e-4);
    assert.equal(x.edge, x.model_minus_market);
  }
  // Same agent probabilities with or without the blend.
  const plain = S.signalForMarket({ city: "London", date: "2026-12-20", event: event(), sources, observedHigh: null, now, blend: { kind: "linear", marketWeight: 0 } });
  assert.deepEqual(plain.signal!.outcomes.map((x) => x.agentProbability), agent);
  plain.signal!.outcomes.forEach((x) => assert.ok(Math.abs(x.blendedProbability! - x.agentProbability) < 2e-4));
});

test("blendedProbability is null without a complete market price", () => {
  const prices: any[] = LADDER.map(([, p]) => p);
  prices[1] = null;
  const r = S.signalForMarket({ city: "London", date: "2026-12-20", event: event(prices), sources, observedHigh: null, now });
  assert.ok(r.signal!.outcomes.every((x) => x.blendedProbability === null && x.marketProbability === null));
});

test("blend config from the environment; report-level description", () => {
  assert.deepEqual(S.blendConfig({} as any), { kind: "log-linear", marketWeight: 0.9 });
  assert.deepEqual(S.blendConfig({ SIGNAL_BLEND_WEIGHT: "0.5", SIGNAL_BLEND_KIND: "linear" } as any), { kind: "linear", marketWeight: 0.5 });
  assert.deepEqual(S.blendConfig({ SIGNAL_BLEND_WEIGHT: "7" } as any), { kind: "log-linear", marketWeight: 0.9 });
  const info = S.blendInfo({ kind: "log-linear", marketWeight: 0.9 });
  assert.equal(info.field, "outcomes[].blendedProbability");
  assert.ok(info.backtest.brier.market < info.backtest.brier.blend_0_9 && info.backtest.brier.blend_0_9 < info.backtest.brier.agent);
  assert.match(info.note, /agentProbability is the model alone/);
});
