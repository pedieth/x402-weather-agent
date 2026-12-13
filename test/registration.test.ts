// ERC-8004 registration file and the setAgentURI dry-run helpers (offline).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData } from "viem";
import { setTestEnv } from "./helpers.js";

setTestEnv("mainnet");
const { registrationFile, AGENT_ID, IDENTITY_REGISTRY, REGISTRATION_PATH } = await import("../src/registration.js");
const { checkRegistration, setAgentUriCalldata, REGISTRY_ABI, AGENT_URI } = await import("../src/set-agent-uri.js");
const { BUILDER_CODE } = await import("../src/config.js");

test("the served registration file passes the pre-send checks", () => {
  const file = registrationFile("https://x402-weather-agent.onrender.com");
  assert.deepEqual(checkRegistration(file, AGENT_ID, IDENTITY_REGISTRY), []);
  assert.equal(AGENT_ID, 10170);
  assert.equal(AGENT_URI, `https://x402-weather-agent.onrender.com${REGISTRATION_PATH}`);
});

test("the pre-send checks catch an incomplete file", () => {
  const file: any = registrationFile("https://x402-weather-agent.onrender.com");
  assert.ok(checkRegistration({ ...file, x402Support: false }, AGENT_ID, IDENTITY_REGISTRY).some((p) => /x402Support/.test(p)));
  assert.ok(checkRegistration({ ...file, active: false }, AGENT_ID, IDENTITY_REGISTRY).some((p) => /active/.test(p)));
  assert.ok(checkRegistration({ ...file, services: file.services.filter((s: any) => s.name !== "MCP") }, AGENT_ID, IDENTITY_REGISTRY).some((p) => /MCP/.test(p)));
  assert.ok(checkRegistration({ ...file, image: "http://x/logo.png" }, AGENT_ID, IDENTITY_REGISTRY).some((p) => /image/.test(p)));
  assert.ok(checkRegistration(file, 1, IDENTITY_REGISTRY).some((p) => /registration entry/.test(p)));
});

test("setAgentURI calldata decodes to (10170, hosted URL) and carries the ERC-8021 suffix", () => {
  const { calldata, withSuffix } = setAgentUriCalldata(10170n, AGENT_URI);
  const decoded = decodeFunctionData({ abi: REGISTRY_ABI, data: calldata });
  assert.equal(decoded.functionName, "setAgentURI");
  assert.deepEqual(decoded.args, [10170n, AGENT_URI]);
  assert.ok(withSuffix.startsWith(calldata));
  assert.ok(withSuffix.length > calldata.length);
  assert.ok(withSuffix.toLowerCase().endsWith("80218021802180218021802180218021"), "ends with the ERC-8021 marker");
  assert.ok(Buffer.from(withSuffix.slice(calldata.length), "hex").toString("latin1").includes(BUILDER_CODE));
});
