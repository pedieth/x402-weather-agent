// A snapshotted market that resolves but cannot be scored must not vanish from
// the board. Live case: the 2026-12-18 snapshot read only the two tails of 9 US
// ladders ("33°F or below", "52°F or higher") before the bracket-title fix in
// #51; their winners ("40°F to 41°F") were not in the snapshot, so they were
// neither resolved nor pending on /scoreboard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { buildScoreboard } = await import("../src/scoreboard.js");
const { scoreboardHtml } = await import("../src/scoreboard-page.js");

const NOW = Date.parse("2026-12-22T02:00:00.000Z");
const mk = (id: string, date: string, labels: string[]) => ({
  marketId: id, city: "NYC", date, unit: "F", closesAt: `${date}T23:00:00.000Z`, leadHours: 30, observedHigh: null,
  outcomes: labels.map((label, i) => ({ label, agent: i === 0 ? 0.6 : 0.4 / (labels.length - 1), market: 1 / labels.length, yesPrice: 1 / labels.length })),
});
const snap = (day: string, markets: any[]) => ({ version: 1 as const, day, takenAt: `${day}T12:00:00.000Z`, timeSource: "server" as const, model: "station-blend-gauss-v2", predictionsHash: "sha256:x", disclaimer: "", markets });

test("resolved markets whose winner is missing from the snapshot, and void ones, are listed as excluded", () => {
  const sb = buildScoreboard(
    [snap("2026-12-18", [mk("tails", "2026-12-19", ["33°F or below", "52°F or higher"]), mk("ok", "2026-12-19", ["A", "B"]), mk("void", "2026-12-19", ["A", "B"]), mk("open", "2026-12-23", ["A", "B"])])],
    {
      tails: { winner: "40°F to 41°F", resolvedAt: "", status: "resolved" },
      ok: { winner: "A", resolvedAt: "", status: "resolved" },
      void: { winner: null, resolvedAt: "", status: "void" },
    },
    NOW,
  );
  assert.deepEqual(sb.resolved.map((r) => r.marketId), ["ok"]);
  assert.deepEqual(sb.pending.map((p) => p.marketId), ["open"]);
  assert.deepEqual(
    sb.excluded!.map((x) => [x.marketId, x.reason, x.winner]),
    [["tails", "winner_not_in_snapshot", "40°F to 41°F"], ["void", "void", null]],
  );
  // Every snapshotted market is accounted for exactly once.
  assert.equal(sb.resolved.length + sb.pending.length + sb.excluded!.length, 4);
  assert.equal(sb.totals.markets, 1);
});

test("scoreboard page says how many resolved markets were not scored", () => {
  const sb = buildScoreboard([snap("2026-12-18", [mk("tails", "2026-12-19", ["33°F or below", "52°F or higher"])])], { tails: { winner: "40°F to 41°F", resolvedAt: "", status: "resolved" } }, NOW);
  const html = scoreboardHtml({ scoreboard: sb, source: "x", fetchedAt: "2026-12-22T02:00:00.000Z", stale: false }, NOW, { all: "$0.05", one: "$0.02" });
  assert.match(html, /Resolved but not scored: 1 \(1 whose snapshot did not list the winning bracket/);
});

test("no excluded note when every resolved market scored", () => {
  const sb = buildScoreboard([snap("2026-12-18", [mk("ok", "2026-12-19", ["A", "B"])])], { ok: { winner: "A", resolvedAt: "", status: "resolved" } }, NOW);
  assert.deepEqual(sb.excluded, []);
  const html = scoreboardHtml({ scoreboard: sb, source: "x", fetchedAt: "2026-12-22T02:00:00.000Z", stale: false }, NOW, { all: "$0.05", one: "$0.02" });
  assert.doesNotMatch(html, /Resolved but not scored/);
});
