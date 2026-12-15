// MiniPay used-payment list survives a restart; scoreboard rows show the
// model that made them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestEnv } from "./helpers.js";
setTestEnv("mainnet");
const { RedeemedStore, REDEEM_WINDOW_MS } = await import("../src/minipay.js");
const { scoreboardHtml } = await import("../src/scoreboard-page.js");
const { buildScoreboard } = await import("../src/scoreboard.js");

const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

test("MiniPay redeemed hashes persist to disk: a new process refuses a hash redeemed by the old one", () => {
  const file = join(mkdtempSync(join(tmpdir(), "minipay-")), "redeemed.json");
  let t = 1_000_000;
  const a = new RedeemedStore(REDEEM_WINDOW_MS, 100, () => t, file);
  assert.equal(a.claim(hash(1)), true);
  assert.equal(a.claim(hash(2)), true);
  a.release(hash(2)); // failed delivery frees it
  const b = new RedeemedStore(REDEEM_WINDOW_MS, 100, () => t, file);
  assert.equal(b.claim(hash(1)), false);
  assert.equal(b.claim(hash(2)), true);
  // Entries older than twice the window are dropped on load.
  t += 2 * REDEEM_WINDOW_MS + 1;
  const c = new RedeemedStore(REDEEM_WINDOW_MS, 100, () => t, file);
  assert.equal(c.size, 0);
  // Junk in the file is ignored, not fatal.
  writeFileSync(file, "{not json");
  assert.equal(new RedeemedStore(REDEEM_WINDOW_MS, 100, () => t, file).size, 0);
  writeFileSync(file, JSON.stringify({ claimed: { "not-a-hash": t, [hash(3)]: "x" } }));
  assert.equal(new RedeemedStore(REDEEM_WINDOW_MS, 100, () => t, file).size, 0);
  // An unwritable path keeps working from memory.
  const d = new RedeemedStore(REDEEM_WINDOW_MS, 100, () => t, "/nonexistent-dir/x.json");
  assert.equal(d.claim(hash(4)), true);
  assert.equal(d.claim(hash(4)), false);
  assert.ok(JSON.parse(readFileSync(file, "utf8")));
});

test("scoreboard page labels each resolved row with the model that made it and scores each model", () => {
  const snap = (day: string, model: string, id: string) => ({
    version: 1 as const, day, takenAt: `${day}T12:00:00.000Z`, timeSource: "server" as const, model, predictionsHash: "sha256:x", disclaimer: "",
    markets: [{ marketId: id, city: "NYC", date: day, unit: "F", closesAt: `${day}T23:00:00.000Z`, leadHours: 30, observedHigh: null, outcomes: [{ label: "A", agent: 0.6, market: 0.5, yesPrice: 0.5 }, { label: "B", agent: 0.4, market: 0.5, yesPrice: 0.5 }] }],
  });
  const sb = buildScoreboard([snap("2026-12-13", "station-blend-gauss-v1", "m1"), snap("2026-12-15", "station-blend-gauss-v2", "m2")], { m1: { winner: "A", resolvedAt: "", status: "resolved" }, m2: { winner: "B", resolvedAt: "", status: "resolved" } }, Date.parse("2026-12-16T00:00:00Z"));
  const html = scoreboardHtml({ scoreboard: sb, source: "x", fetchedAt: "2026-12-16T00:00:00Z", stale: false }, Date.parse("2026-12-16T00:00:00Z"), { all: "$0.05", one: "$0.02" });
  assert.match(html, /<th>Model<\/th>/);
  assert.match(html, /<td>station-blend-gauss-v1<\/td>/);
  assert.match(html, /<td>station-blend-gauss-v2<\/td>/);
  assert.equal(sb.byModel!.length, 2);
  assert.match(html, /Model that made the snapshot/);
});
