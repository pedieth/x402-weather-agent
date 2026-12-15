// Rolling per-station bias (src/station-bias.ts): no lookahead, shrinkage,
// clipping, unit conversion, the model hook in v2/v3, and the SIGNAL_BIAS flag
// (off by default).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const B = await import("../src/station-bias.js");
const M2 = await import("../src/model-v2.js");
const M3 = await import("../src/model-v3.js");
const S = await import("../src/signal.js");
const ST = await import("../src/stations.js");

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b} (eps ${eps})`);

const days = (from: string, n: number, residual: number) =>
  Array.from({ length: n }, (_, i) => ({ date: new Date(Date.parse(`${from}T00:00:00Z`) + i * 86400_000).toISOString().slice(0, 10), residual }));

test("rollingBias uses only days before the cut-off, within the window, shrunk toward 0", () => {
  const rs = [...days("2026-11-20", 20, 1), { date: "2026-12-10", residual: 50 }, { date: "2026-12-11", residual: -50 }];
  // 14 days before 2026-12-10: 2026-11-26..12-09, all residual 1 -> 14 / (14 + 7).
  const b = B.rollingBias(rs, "2026-12-10", 14, 7);
  assert.equal(b.n, 14);
  close(b.bias, 14 / 21);
  // The cut-off day itself and later days never count (no lookahead).
  assert.equal(B.rollingBias(rs, "2026-11-20").n, 0);
  assert.equal(B.rollingBias(rs, "2026-11-20").bias, 0);
  // Clipped: one bad observation moves it by at most CLIP / (n + K).
  const one = B.rollingBias([{ date: "2026-12-01", residual: 40 }], "2026-12-02", 14, 7);
  close(one.bias, B.STATION_BIAS_CLIP_C / 8);
  // No shrink: plain mean.
  close(B.rollingBias(days("2026-12-01", 4, -2), "2026-12-05", 14, 0).bias, -2);
});

test("residual, calibrated-bias lookup and per-lead extra bias in the market unit", () => {
  const cal = M2.loadCalibration();
  close(B.residualOf(12, 10, 0.5), 1.5);
  assert.equal(B.calBiasC(cal, "XXXX", "MET Norway", 1), 0);
  const sb = { "MET Norway": [0.5, 1] };
  close(B.extraBias(sb, "MET Norway", 0, "C"), 0.5);
  close(B.extraBias(sb, "MET Norway", 1, "F"), 1.8);
  close(B.extraBias(sb, "MET Norway", 3, "C"), 1); // later leads use the last entry
  assert.equal(B.extraBias(sb, "NWS", 1, "C"), 0);
  assert.equal(B.extraBias(undefined, "MET Norway", 1, "C"), 0);
  const table = { version: 1 as const, generatedAt: "", asOf: "2026-12-15", days: 14, shrink: 7, method: "t", stations: { KMIA: { "MET Norway": [{ bias: 0.2, n: 14 }, { bias: 0.4, n: 14 }] } } };
  assert.deepEqual(B.stationBiasFor(table, "KMIA"), { "MET Norway": [0.2, 0.4] });
  assert.equal(B.stationBiasFor(table, "KLGA"), undefined);
  assert.equal(B.stationBiasFor(null, "KMIA"), undefined);
});

const CAL: import("../src/model-v2.js").Calibration = {
  version: 1,
  model: "station-blend-gauss-v2",
  generatedAt: "",
  window: { start: "", end: "" },
  method: "test",
  minDays: 20,
  defaults: { sigmaC: [1.1, 1.4, 1.5, 1.7] },
  stations: { KMIA: { "MET Norway": [{ bias: -0.5, sigma: 0.8, n: 60 }, { bias: -1, sigma: 1, n: 60 }, null] } },
};
const LADDER = [
  { low: null, high: 77 },
  { low: 78, high: 79 },
  { low: 80, high: 81 },
  { low: 82, high: 83 },
  { low: 84, high: null },
];

test("v2 and v3 subtract the station bias where they remove the calibrated bias; absent = unchanged", () => {
  const H = 3600_000;
  const base = { icao: "KMIA", unit: "F" as const, lead: 1, now: 0, dayEnd: 0, localHour: 12, sources: [{ source: "MET Norway", high: 81 }], observed: null, calibration: CAL };
  const off = M2.v2Probabilities(base, LADDER)!;
  const on = M2.v2Probabilities({ ...base, stationBias: { "MET Norway": [0, 1] } }, LADDER)!;
  // Lead 1: mu = 81 - (-1 * 1.8) - 1 * 1.8 = 81.
  close(off.components[0].mu, 81 + 1.8);
  close(on.components[0].mu, 81);
  assert.deepEqual(M2.v2Probabilities({ ...base, stationBias: {} }, LADDER)!.probabilities, off.probabilities);
  // Same day with observations: the rest-of-day centre moves by the lead-0 entry.
  const now = Date.UTC(2026, 11, 13, 17, 0);
  const hourly = Array.from({ length: 8 }, (_, i) => ({ at: now - 2 * H + i * H, value: 80 + i * 0.2 }));
  const same = { ...base, lead: 0, now, dayEnd: now + 5.5 * H, localHour: 12, sources: [{ source: "MET Norway", high: 81, hourly }], observed: { maxTenthsC: 260, latestAt: null, latestTenthsC: null } };
  const a = M2.v2Probabilities(same, LADDER)!;
  const b = M2.v2Probabilities({ ...same, stationBias: { "MET Norway": [0.5, 0] } }, LADDER)!;
  close(a.components[0].mu - b.components[0].mu, 0.9);
  const intraday = M3.FALLBACK_INTRADAY;
  const a3 = M3.v3Probabilities({ ...same, intraday }, LADDER)!;
  const b3 = M3.v3Probabilities({ ...same, intraday, stationBias: { "MET Norway": [0.5, 0] } }, LADDER)!;
  close(a3.components[0].mu - b3.components[0].mu, 0.9);
});

const quiet = (msgs: string[] = []) => (m: string) => void msgs.push(m);

test("SIGNAL_BIAS flag: off by default, recorded in the model id when on", () => {
  assert.equal(S.modelConfig({}).stationBias, false);
  assert.equal(S.MODEL_CONFIG.stationBias, false);
  assert.deepEqual(S.modelConfig({ SIGNAL_BIAS: "station", SIGNAL_BIAS_CITIES: "*" }), { model: "station-blend-gauss-v2", blend: 0, stationBias: true, id: "station-blend-gauss-v2+stationbias" });
  assert.equal(S.modelConfig({ SIGNAL_MODEL: "station-intraday-v3", SIGNAL_BIAS: "station", SIGNAL_BIAS_CITIES: "all", SIGNAL_MARKET_BLEND: "0.5" }).id, "station-intraday-v3+stationbias+market0.5");
  assert.equal(S.modelConfig({ SIGNAL_BIAS: "yes", SIGNAL_BIAS_CITIES: "*" }).stationBias, false);
  assert.ok(S.methodFor(S.modelConfig({ SIGNAL_BIAS: "station", SIGNAL_BIAS_CITIES: "*" })).includes("Rolling station bias"));
  assert.ok(!S.methodFor(S.modelConfig({})).includes("Rolling station bias"));
});

test("SIGNAL_BIAS_CITIES: matching is case/whitespace-insensitive and uses the model's city keys", () => {
  for (const [name, key] of [
    ["LA", "LA"], ["la", "LA"], ["  La ", "LA"], ["Los Angeles", "LA"], ["los   angeles", "LA"], ["los-angeles", "LA"], ["KLAX", "LA"],
    ["SF", "SF"], ["sf", "SF"], ["San Francisco", "SF"], ["san-francisco", "SF"], ["ksfo", "SF"],
    ["NYC", "NYC"], ["nyc", "NYC"], ["New York", "NYC"], ["new york city", "NYC"], ["NY", "NYC"], ["KLGA", "NYC"],
    ["denver", "Denver"], ["LONDON", "London"], ["istanbul", "Istanbul"],
  ] as const) assert.equal(S.biasCityKey(name), key, name);
  // Every key it returns is a model city key (same table the signal uses).
  const { SETTLEMENT_STATIONS } = ST;
  for (const k of Object.keys(SETTLEMENT_STATIONS)) assert.equal(S.biasCityKey(k), k);
  assert.equal(S.biasCityKey("Atlantis"), undefined);
  assert.equal(S.biasCityKey("   "), undefined);
});

test("SIGNAL_BIAS_CITIES: unknown names warn and are skipped; empty/unset = no cities", () => {
  const msgs: string[] = [];
  const cfg = S.modelConfig({ SIGNAL_BIAS: "station", SIGNAL_BIAS_CITIES: " la,SF , denver,new york,Atlantis,,LA" }, quiet(msgs));
  assert.deepEqual(cfg.biasCities, ["LA", "SF", "Denver", "NYC"]);
  assert.equal(cfg.stationBias, true);
  assert.equal(cfg.id, "station-blend-gauss-v2+stationbias[LA,SF,Denver,NYC]");
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /unknown city "Atlantis"/);
  assert.ok(S.methodFor(cfg).includes("only for LA, SF, Denver, NYC"));
  assert.equal(S.biasAppliesTo(cfg, "LA"), true);
  assert.equal(S.biasAppliesTo(cfg, "London"), false);
  // Unset, empty, blank or only unknown names: no city, no "+stationbias", a warning.
  for (const raw of [undefined, "", "  ", " , ,", "Atlantis"]) {
    const m: string[] = [];
    const c = S.modelConfig({ SIGNAL_BIAS: "station", ...(raw === undefined ? {} : { SIGNAL_BIAS_CITIES: raw }) }, quiet(m));
    assert.equal(c.stationBias, false, String(raw));
    assert.equal(c.biasCities, undefined);
    assert.equal(c.id, "station-blend-gauss-v2");
    for (const city of ["LA", "London"]) assert.equal(S.biasAppliesTo(c, city), false);
    assert.ok(m.some((x) => /names no known city/.test(x)), String(raw));
  }
  // The list alone, without SIGNAL_BIAS=station, does nothing and warns nothing.
  const m2: string[] = [];
  assert.deepEqual(S.modelConfig({ SIGNAL_BIAS_CITIES: "London,Atlantis" }, quiet(m2)), S.modelConfig({}));
  assert.equal(m2.length, 0);
  assert.deepEqual(S.parseBiasCities(undefined, quiet()), []);
  assert.equal(S.parseBiasCities("LA, *", quiet()), "all");
  assert.equal(S.MODEL_CONFIG.biasCities, undefined);
});

test("SIGNAL_BIAS_CITIES end to end: London stays uncorrected when not listed", async () => {
  const { polymarketEventSlug } = await import("../src/stations.js");
  const labels = ["8°C or below", "9°C", "10°C", "11°C", "12°C", "13°C or higher"];
  const prices = [0.05, 0.15, 0.3, 0.3, 0.15, 0.05];
  const event = {
    slug: polymarketEventSlug("London", "2026-12-14"),
    title: "Highest temperature in London on December 14?",
    closed: false,
    resolutionSource: "",
    markets: labels.map((l, i) => ({ groupItemTitle: l, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(prices[i]), "0.5"]) })),
  };
  // A large EGLC (London City) bias in the table: it would move London if applied.
  const table = { version: 1 as const, generatedAt: "", asOf: "2026-12-15", days: 14, shrink: 7, method: "t", stations: { EGLC: { "MET Norway": [{ bias: 2, n: 14 }, { bias: 2, n: 14 }] } } };
  const args = { city: "London", date: "2026-12-14", event, sources: [{ source: "MET Norway" as const, highs: { "2026-12-14": 10.6 }, updatedAt: null }], observedHigh: null, calibration: CAL, stationBias: table, now: Date.UTC(2026, 11, 13, 12, 0) };
  const probs = (env: NodeJS.ProcessEnv) => S.signalForMarket({ ...args, model: S.modelConfig(env, quiet()) }).signal!.outcomes.map((o) => o.agentProbability);
  const off = probs({});
  assert.deepEqual(probs({ SIGNAL_BIAS: "station", SIGNAL_BIAS_CITIES: "LA,SF,Denver,NYC" }), off);
  assert.deepEqual(probs({ SIGNAL_BIAS: "station" }), off);
  assert.notDeepEqual(probs({ SIGNAL_BIAS: "station", SIGNAL_BIAS_CITIES: "LA, london" }), off);
  assert.notDeepEqual(probs({ SIGNAL_BIAS: "station", SIGNAL_BIAS_CITIES: "*" }), off);
});
