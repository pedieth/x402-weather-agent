import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestEnv } from "./helpers.js";
setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { readWeverProof, weverProofContentType } = await import("../src/wever-proof.js");
const facilitator: any = { verify: async () => ({ isValid: false }), settle: async () => ({}), getSupported: async () => ({ kinds: [] }) };
const app = createApp({ facilitator, briefing: async (city: string) => ({ city, unit: "C", currentTemp: 10 }) });

test("wever proof is served verbatim, free, uncached", async () => {
  const expected = readWeverProof();
  assert.ok(expected, "repo ships a wever-router.json proof");
  const res = await app.request("https://example.com/.well-known/wever-router.json");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(await res.text(), expected);
  const parsed = JSON.parse(expected!);
  assert.match(parsed.proof, /^Wever Router V1 listing activation\n\{/);
});

test("missing or empty proof file reads as null, never throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "wever-"));
  assert.equal(readWeverProof(join(dir, "nope.json")), null);
  const empty = join(dir, "empty.json");
  writeFileSync(empty, "  \n");
  assert.equal(readWeverProof(empty), null);
});

test("other discovery routes unchanged", async () => {
  const card: any = await (await app.request("https://example.com/.well-known/agent-card.json")).json();
  assert.equal(card.identity.agentId, 10170);
});

test("content type follows the body", () => {
  assert.match(weverProofContentType('{"proof":"x"}'), /^application\/json/);
  assert.match(weverProofContentType("Wever Router V1 listing activation\n{}"), /^text\/plain/);
});
