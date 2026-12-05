// Default network (Celo Sepolia): only the USDC option is offered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator, decodeHeader } from "./helpers.js";

setTestEnv("sepolia");
const { createApp } = await import("../src/app.js");

test("Sepolia seller offers one USDC option on eip155:11142220", async () => {
  const { facilitator } = mockFacilitator("eip155:11142220");
  const app = createApp({ facilitator, briefing: async (city) => ({ city }) });
  const res = await app.request("/briefing?city=NYC");
  assert.equal(res.status, 402);
  const req = decodeHeader(res.headers.get("payment-required"));
  assert.equal(req.accepts.length, 1);
  assert.equal(req.accepts[0].network, "eip155:11142220");
  assert.equal(req.accepts[0].asset.toLowerCase(), "0x01c5c0122039549ad1493b8220cabedd739bc44e");
});
