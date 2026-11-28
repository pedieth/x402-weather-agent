// Facilitator client that attaches the metering API key.
// The key is created by a human on the x402.celo.org dashboard (connect wallet,
// sign, GitHub sign-in for mainnet free credits) and passed as X402_API_KEY.
// Without it the facilitator rejects settlement with 401.
import { HTTPFacilitatorClient } from "@x402/core/server";
import { FACILITATOR_URL } from "./config.js";

export const facilitator = new HTTPFacilitatorClient({
  url: FACILITATOR_URL,
  createAuthHeaders: async () => {
    const h = { "X-API-Key": process.env.X402_API_KEY! };
    return { verify: h, settle: h, supported: h };
  },
});
