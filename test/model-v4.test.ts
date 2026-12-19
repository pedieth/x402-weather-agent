// Model station-blend-gauss-v4 (src/model-v4.ts): v2 + per-station live bias
// with shrinkage + spread check; the backtest helpers in
// scripts/backtest-live.ts; and the market blend. Offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";
setTestEnv("mainnet");
const V4 = await import("../src/model-v4.js");
const { v2Probabilities, loadCalibration, maxBucketProbabilities } = await import("../src/model-v2.js");
const S = await import("../src/signal.js");
const { recoverV1Mean } = await import("../scripts/backtest-live.js");

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
const cal = loadCalibration();
const LADDER = [{ low: null, high: 8 }, { low: 9, high: 9 }, { low: 10, high: 10 }, { low: 11, high: 11 }, { low: 12, high: 12 }, { low: 13, high: null }];
const input = (extra: Record<string, unknown> = {}) => ({
  icao: "EGLC", unit: "C" as const, lead: 1, now: Date.parse("2026-12-18T12:30:00Z"), dayEnd: Date.parse("2026-12-20T00:00:00Z"), localHour: 12,
  sources: [{ source: "MET Norway", high: 10.4, dailyBias: true }], observed: null, calibration: cal, ...extra,
});

test("fitLiveBias: global bias shrunk toward 0, stations toward the global bias, only dates before asOf", () => {
  const rows = [
    ...[1, 2, 3, 4, 5, 6].map((i) => ({ icao: "KLAX", date: `2026-12-1${i}`, residC: -2 })),
    ...[1, 2].map((i) => ({ icao: "EGLC", date: `2026-12-1${i}`, residC: 1 })),
    { icao: "EGLC", date: "2026-12-19", residC: 50 }, // on/after asOf: ignored
  ];
  const t = V4.fitLiveBias(rows, "2026-12-19", 0);
  const g = (6 * -2 + 2 * 1) / (8 + V4.LIVE_BIAS_K0);
  close(t.global.biasC, Math.round(g * 1e4) / 1e4);
  assert.equal(t.global.n, 8);
  close(t.stations.KLAX.biasC, (-12 + V4.LIVE_BIAS_K * g) / (6 + V4.LIVE_BIAS_K), 1e-4);
  close(t.stations.EGLC.meanC, 1);
  assert.ok(Math.abs(t.stations.EGLC.biasC) < 1, "2 markets barely move a station");
  // A station with no markets gets the global bias.
  assert.deepEqual(V4.liveBiasFor(t, "RJTT"), { biasC: t.global.biasC, sigmaScale: t.sigmaScale });
  assert.deepEqual(V4.liveBiasFor(null, "RJTT"), { biasC: 0, sigmaScale: 1 });
  // Residuals are clipped.
  const clipped = V4.fitLiveBias([{ icao: "X", date: "2026-12-01", residC: 99 }], "2026-12-02", 0);
  close(clipped.stations.X.meanC, V4.LIVE_RESID_CLIP_C);
});

test("sigma scale: only widens, shrunk toward 1, capped", () => {
  const narrow = Array.from({ length: 40 }, (_, i) => ({ icao: "A", date: "2026-12-01", residC: 0, z: i % 2 ? 2 : -2 }));
  const t = V4.fitLiveBias(narrow, "2026-12-02", 0);
  close(t.sigmaScale, Math.round(Math.sqrt((40 * 4 + V4.LIVE_SIGMA_K) / (40 + V4.LIVE_SIGMA_K)) * 1e4) / 1e4);
  assert.equal(V4.fitLiveBias(Array.from({ length: 40 }, () => ({ icao: "A", date: "2026-12-01", residC: 0, z: 0.1 })), "2026-12-02", 0).sigmaScale, 1);
  assert.equal(V4.fitLiveBias(Array.from({ length: 400 }, () => ({ icao: "A", date: "2026-12-01", residC: 0, z: 6 })), "2026-12-02", 0).sigmaScale, V4.LIVE_SIGMA_MAX);
});

test("v4 with zero bias and scale 1 is exactly v2; a warm bias moves mass down; a scale widens", () => {
  const v2 = v2Probabilities(input(), LADDER)!;
  const same = V4.v4Probabilities({ ...input(), live: { biasC: 0, sigmaScale: 1 } }, LADDER)!;
  assert.deepEqual(same.probabilities, v2.probabilities);
  const warm = V4.v4Probabilities({ ...input(), live: { biasC: 1, sigmaScale: 1 } }, LADDER)!;
  close(warm.high, v2.high - 1, 1e-9);
  assert.ok(warm.probabilities[0] + warm.probabilities[1] > v2.probabilities[0] + v2.probabilities[1]);
  const wide = V4.v4Probabilities({ ...input(), live: { biasC: 0, sigmaScale: 1.5 } }, LADDER)!;
  close(wide.sigma, v2.sigma * 1.5, 1e-9);
  assert.ok(Math.max(...wide.probabilities) < Math.max(...v2.probabilities));
  close(wide.probabilities.reduce((a, b) => a + b, 0), 1, 1e-6);
  // F markets: the bias is in C and converted (x1.8).
  const f = { ...input(), unit: "F" as const, icao: "KLGA", sources: [{ source: "MET Norway", high: 50, dailyBias: true }] };
  const fl = [{ low: null, high: 45 }, { low: 46, high: 47 }, { low: 48, high: 49 }, { low: 50, high: 51 }, { low: 52, high: null }];
  close(V4.v4Probabilities({ ...f, live: { biasC: 1, sigmaScale: 1 } }, fl)!.high, v2Probabilities(f, fl)!.high - 1.8, 1e-9);
});

test("SIGNAL_MODEL=station-blend-gauss-v4 selects v4; default stays v2; the shipped table loads", () => {
  assert.equal(S.modelConfig({ SIGNAL_MODEL: "station-blend-gauss-v4" } as any).model, "station-blend-gauss-v4");
  assert.equal(S.modelConfig({ SIGNAL_MODEL: "station-blend-gauss-v4" } as any).id, "station-blend-gauss-v4");
  assert.equal(S.modelConfig({} as any).model, "station-blend-gauss-v2");
  assert.equal(S.modelConfig({ SIGNAL_MODEL: "nope" } as any).model, "station-blend-gauss-v2");
  const t = V4.loadLiveBias();
  assert.ok(t, "data/live-bias.json loads");
  assert.ok(t!.sigmaScale >= 1 && t!.sigmaScale <= V4.LIVE_SIGMA_MAX);
  assert.match(S.methodFor(S.modelConfig({ SIGNAL_MODEL: "station-blend-gauss-v4" } as any)), /station-blend-gauss-v4/);
});

test("backtest helper: v1's raw forecast mean is recovered from its recorded probabilities", () => {
  const sigma = 1.6 * 1.8;
  const ladder = [{ low: null, high: 45 }, { low: 46, high: 47 }, { low: 48, high: 49 }, { low: 50, high: 51 }, { low: 52, high: 53 }, { low: 54, high: null }];
  const rec = S.normalize(maxBucketProbabilities([{ mu: 48.3, sigma, weight: 1 }, { mu: 50.1, sigma, weight: 1 }], ladder)).map((p) => Math.round(p * 1e4) / 1e4);
  const r = recoverV1Mean(rec, ladder, 1, "F", 2);
  assert.ok(r.error <= 0.005, String(r.error));
  assert.ok(Math.abs(r.mean - 49.2) < 0.3, String(r.mean));
});

test("blendProbabilities: log-linear and linear pools, w=0 agent, w=1 market, null without a market", () => {
  const a = [0.7, 0.2, 0.1];
  const m = [0.2, 0.5, 0.3];
  for (const kind of ["log-linear", "linear"] as const) {
    const z = V4.blendProbabilities(a, m, 0, kind)!;
    const o = V4.blendProbabilities(a, m, 1, kind)!;
    z.forEach((p, i) => close(p, a[i], 1e-12));
    o.forEach((p, i) => close(p, m[i], 1e-12));
    close(V4.blendProbabilities(a, m, 0.5, kind)!.reduce((x, y) => x + y, 0), 1, 1e-12);
  }
  const g = V4.blendProbabilities(a, m, 0.5, "log-linear")!;
  const raw = a.map((p, i) => Math.sqrt(p * m[i]));
  const s = raw.reduce((x, y) => x + y, 0);
  g.forEach((p, i) => close(p, raw[i] / s, 1e-12));
  assert.equal(V4.blendProbabilities(a, null, 0.5), null);
  assert.equal(V4.blendProbabilities(a, [0.5, 0.5], 0.5), null);
  assert.equal(V4.blendProbabilities(a, m, 1.5), null);
});
