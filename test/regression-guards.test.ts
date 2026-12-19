// Regression guards for fixes that have no runtime test elsewhere. Offline, static reads only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// PR #19 (2026-12-13): the session key is granted for 90 days by default.
// grant-session.ts signs on-chain transactions at import time, so it is read as text, never imported.
test("grant-session defaults to a 90-day session key (PR #19)", () => {
  const src = fs.readFileSync(new URL("../src/grant-session.ts", import.meta.url), "utf8");
  const m = src.match(/expiry:\s*Math\.floor\(Date\.now\(\)\s*\/\s*1000\)\s*\+\s*Number\(process\.env\.SESSION_DAYS\s*\?\?\s*(\d+)\)\s*\*\s*24\s*\*\s*60\s*\*\s*60/);
  assert.ok(m, "expiry expression in src/grant-session.ts changed shape; keep SESSION_DAYS ?? 90 (days) * 86400");
  assert.equal(Number(m![1]), 90);
});

// The live smoke check must never pay or sign: it may only send unpaid requests.
test("src/smoke.ts never pays or signs", () => {
  const src = fs.readFileSync(new URL("../src/smoke.ts", import.meta.url), "utf8");
  for (const bad of ["wrapFetchWithPayment", "PRIVATE_KEY", "signerFromPrivateKey", "x-payment", "payment-signature", "sendTransaction"])
    assert.ok(!src.toLowerCase().includes(bad.toLowerCase()), `smoke.ts mentions ${bad}`);
});

// Weather Agent vs Market (2026-12-13): the signal engine, scoreboard and its
// scheduled job are read-only. They never sign, pay or send a transaction, and
// the workflow uses no secrets beyond its own GITHUB_TOKEN.
test("signal and scoreboard code never signs, pays or sends a transaction", () => {
  for (const f of ["signal.ts", "scoreboard.ts", "scoreboard-job.ts", "scoreboard-page.ts", "job-history.ts", "settlement-alerts.ts"]) {
    const src = fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").toLowerCase();
    for (const bad of ["private_key", "privatekey", "signerfromprivatekey", "sendtransaction", "writecontract", "execute(", "wrapfetchwithpayment", "agent-session", "@altananetwork", "viem"])
      assert.ok(!src.includes(bad), `${f} mentions ${bad}`);
  }
});

test("scoreboard workflow: pinned actions, no secrets, writes only the data branch", () => {
  const wf = fs.readFileSync(new URL("../.github/workflows/scoreboard.yml", import.meta.url), "utf8");
  for (const m of wf.matchAll(/uses:\s*([^\s#]+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, `action not pinned to a SHA: ${m[1]}`);
  assert.ok(!/secrets\./.test(wf), "workflow must not read repository secrets");
  assert.ok(!/push origin HEAD:main|ref: main\s*\n\s*path: data/.test(wf));
  assert.match(wf, /git push origin HEAD:scoreboard-data/);
});
