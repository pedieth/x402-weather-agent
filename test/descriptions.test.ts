import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv } from "./helpers.js";
setTestEnv("mainnet");
const app = await import("../src/app.js");

// CDP facilitator verify rejects a payment payload whose resource
// description is longer than 500 characters, so every paid route
// description must stay under that limit.
test("paid route descriptions stay within the CDP 500 character limit", () => {
  const descriptions = {
    briefing: app.BRIEFING_DESCRIPTION,
    marketBrief: app.MARKET_BRIEF_DESCRIPTION,
    signalAll: app.SIGNAL_ALL_DESCRIPTION,
    signalMarket: app.SIGNAL_MARKET_DESCRIPTION,
  };
  for (const [route, description] of Object.entries(descriptions)) {
    assert.ok(
      description.length <= 500,
      `${route} description is ${description.length} characters, over the CDP limit of 500`,
    );
  }
});
