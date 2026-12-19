// Daily job and commit results persisted on the data branch (scoreboard job
// step 6, src/job-history.ts): they used to live only in the web process's
// memory and were lost on every restart. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTestEnv } from "./helpers.js";
setTestEnv("mainnet");
const J = await import("../src/job-history.js");
const { snapshotJobs } = await import("../src/scoreboard-job.js");

const TX = "0x" + "8c".repeat(32);
const T = (s: string) => Date.parse(s);
const paid = { date: "2026-12-19", status: "paid", at: "2026-12-19T06:36:33.000Z", tx: TX, block: 85761435, amount: "0.01 USDT", seller: "x", cities: 16, delivery: { status: "ok", checkedAt: "2026-12-19T06:36:40.000Z" } };
const already = { date: "2026-12-19", status: "already-paid", at: "2026-12-19T06:36:33.000Z", checkedAt: "2026-12-19T09:00:00.000Z", tx: TX, block: 85761435 };

test("merge: a paid result with its delivery check is never downgraded by a later boot's already-paid", () => {
  let f = J.mergeJobHistory(null, { lastJob: paid }, T("2026-12-19T12:00:00Z"));
  assert.equal(f.days["2026-12-19"].job!.status, "paid");
  assert.equal(f.days["2026-12-19"].job!.delivery!.status, "ok");
  f = J.mergeJobHistory(f, { lastJob: already }, T("2026-12-19T18:00:00Z"));
  assert.equal(f.days["2026-12-19"].job!.status, "paid");
  // An already-paid day that was never seen as paid is still recorded.
  f = J.mergeJobHistory(f, { lastJob: { ...already, date: "2026-12-20", at: "2026-12-20T06:01:00.000Z" } }, T("2026-12-20T12:00:00Z"));
  assert.equal(f.days["2026-12-20"].job!.status, "already-paid");
  assert.equal(f.days["2026-12-20"].job!.tx, TX);
  assert.ok(J.parseJobHistory(JSON.parse(JSON.stringify(f))));
});

test("merge: commits per chain and day; committed is never replaced by failed; errors clipped", () => {
  const ok = { status: "committed", day: "2026-12-18", tx: "0x" + "e7".repeat(32), at: "2026-12-18T12:35:00.000Z" };
  const bad = { status: "failed", day: "2026-12-18", error: "x".repeat(500), at: "2026-12-18T13:00:00.000Z" };
  let f = J.mergeJobHistory(null, { commits: { enabled: { base: true, celo: true }, base: ok, celo: bad } }, T("2026-12-18T13:00:00Z"));
  assert.equal(f.days["2026-12-18"].commits!.base!.status, "committed");
  assert.equal(f.days["2026-12-18"].commits!.celo!.status, "failed");
  assert.equal(f.days["2026-12-18"].commits!.celo!.error!.length, 200);
  f = J.mergeJobHistory(f, { commits: { base: { ...bad }, celo: { ...ok } } }, T("2026-12-18T14:00:00Z"));
  assert.equal(f.days["2026-12-18"].commits!.base!.status, "committed", "never downgraded");
  assert.equal(f.days["2026-12-18"].commits!.celo!.status, "committed", "upgraded");
});

test("parse: junk is dropped (bad tx, statuses, dates); malformed files are rejected whole", () => {
  assert.equal(J.parseJob({ ...paid, status: "hacked" }), undefined);
  assert.equal(J.parseJob({ ...paid, date: "19/12/2026" }), undefined);
  assert.equal(J.parseJob({ ...paid, tx: "not-a-tx" })!.entry.tx, undefined);
  assert.equal(J.parseJobHistory({ version: 1, updatedAt: "2026-12-19T00:00:00Z", days: { "2026-12-19": { job: { status: "nope", at: "x" } } } }), undefined);
  assert.equal(J.parseJobHistory({ version: 2, updatedAt: "2026-12-19T00:00:00Z", days: {} }), undefined);
});

test("keeps the newest 120 days", () => {
  let f: any = null;
  for (let i = 0; i < 130; i++) {
    const d = new Date(T("2026-08-01T00:00:00Z") + i * 86400_000).toISOString().slice(0, 10);
    f = J.mergeJobHistory(f, { lastJob: { ...paid, date: d, at: `${d}T06:00:00.000Z` } }, T(`${d}T12:00:00Z`));
  }
  const days = Object.keys(f.days).sort();
  assert.equal(days.length, J.JOB_HISTORY_KEEP_DAYS);
  assert.equal(days.at(-1), new Date(T("2026-08-01T00:00:00Z") + 129 * 86400_000).toISOString().slice(0, 10));
});

test("snapshotJobs: reads /status, writes the file, skips unreachable status and malformed files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-"));
  const status = (body: unknown, code = 200) => (async () => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } })) as any;
  assert.equal(await snapshotJobs(dir, { fetch: status({ lastJob: paid }), now: () => T("2026-12-19T12:00:00Z") }), "written");
  const file = path.join(dir, "scoreboard", "stats", "daily-jobs.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).days["2026-12-19"].job.status, "paid");
  assert.equal(await snapshotJobs(dir, { fetch: status({ lastJob: already }), now: () => T("2026-12-19T18:00:00Z") }), "unchanged");
  assert.match(await snapshotJobs(dir, { fetch: status({}, 503) }), /skipped: \/status answered 503/);
  assert.match(await snapshotJobs(dir, { fetch: (async () => { throw new Error("asleep"); }) as any }), /skipped: asleep/);
  fs.writeFileSync(file, "{\"version\":9}");
  assert.match(await snapshotJobs(dir, { fetch: status({ lastJob: paid }) }), /malformed/);
  assert.equal(fs.readFileSync(file, "utf8"), "{\"version\":9}", "never overwritten");
});
