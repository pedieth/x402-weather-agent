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
