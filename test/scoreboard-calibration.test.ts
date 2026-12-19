// The scoreboard snapshot must run the model /signal serves. Until
// 2026-12-19 the workflow checked the scoreboard-data branch out into
// "data", which replaced the repo's data/ directory: every snapshot ran
// without data/calibration.json (the recorded v2 probabilities are reproduced
// to 0.005 by v2 with no calibration, and not by v2 with it). No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTestEnv } from "./helpers.js";
setTestEnv("mainnet");
const { runScoreboardJob } = await import("../src/scoreboard-job.js");
const { buildScoreboard, makeSnapshot, snapshotCalibrated } = await import("../src/scoreboard.js");
const { EMPTY_CALIBRATION, loadCalibration } = await import("../src/model-v2.js");

test("workflow: the data branch is not checked out over the repo's data/ directory", () => {
  const wf = fs.readFileSync(new URL("../.github/workflows/scoreboard.yml", import.meta.url), "utf8");
  for (const m of wf.matchAll(/path:\s*(\S+)/g)) assert.notEqual(m[1].replace(/\/$/, ""), "data", "checkout path must not be data/");
  const dir = /path:\s*(\S+)/.exec(wf)![1];
  assert.match(wf, new RegExp(`scoreboard-job\\.ts ${dir}\\b`));
  assert.match(wf, new RegExp(`working-directory: ${dir}\\b`));
  // The calibration the job needs is in the repo.
  assert.ok(Object.keys(loadCalibration().stations).length >= 14);
});

test("job refuses an uncalibrated snapshot (no signal fetch), other steps still run", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-"));
  const calls: string[] = [];
  const r = await runScoreboardJob(dir, {
    calibration: EMPTY_CALIBRATION,
    now: () => Date.parse("2026-12-19T12:30:00Z"),
    fetch: (async (u: any) => { calls.push(String(u)); throw new Error("offline"); }) as any,
  });
  assert.equal(r.snapshot, "failed");
  assert.match(r.snapshotError!, /calibration/);
  assert.ok(!calls.some((u) => /api\.met\.no|api\.weather\.gov/.test(u)), "no forecast was fetched for a refused snapshot");
  assert.ok(!fs.existsSync(path.join(dir, "scoreboard", "snapshots", "2026-12-19.json")));
});

test("snapshots record their calibration; byModel scores uncalibrated v2 rows apart, rows keep their model label", () => {
  const m = (id: string) => ({ marketId: id, city: "London", date: "2026-12-20", unit: "C", closesAt: "2026-12-21T00:00:00.000Z", leadHours: 30, observedHigh: null, outcomes: [{ label: "10°C", agent: 0.6, market: 0.5, yesPrice: 0.5 }, { label: "11°C", agent: 0.4, market: 0.5, yesPrice: 0.5 }] });
  const old = { ...makeSnapshot([m("a")], Date.parse("2026-12-18T12:30:00Z")), model: "station-blend-gauss-v2" };
  delete (old as any).calibration;
  const fresh = { ...makeSnapshot([m("b")], Date.parse("2026-12-19T12:30:00Z"), { generatedAt: "x", window: { start: "2026-10-01", end: "2026-11-30" }, stations: 14 }), model: "station-blend-gauss-v2" };
  const v1 = { ...makeSnapshot([m("c")], Date.parse("2026-12-14T12:30:00Z")), model: "station-blend-gauss-v1" };
  assert.equal(snapshotCalibrated(old), false);
  assert.equal(snapshotCalibrated(fresh), true);
  assert.equal(snapshotCalibrated(v1), undefined);
  const res = { a: { winner: "10°C", resolvedAt: "", status: "resolved" as const }, b: { winner: "10°C", resolvedAt: "", status: "resolved" as const }, c: { winner: "10°C", resolvedAt: "", status: "resolved" as const } };
  const sb = buildScoreboard([v1, old, fresh] as any, res, Date.parse("2026-12-21T12:00:00Z"));
  assert.deepEqual(sb.byModel!.map((x) => [x.model, x.calibrated]), [["station-blend-gauss-v1", undefined], ["station-blend-gauss-v2", false], ["station-blend-gauss-v2", true]]);
  assert.ok(sb.resolved.every((r) => r.model), "rows keep their model label");
  assert.equal(sb.resolved.find((r) => r.marketId === "a")!.calibrated, false);
});
