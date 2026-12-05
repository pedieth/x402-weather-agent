// Test helpers: offline mock facilitator + deterministic env. No secrets, no network.
import type { FacilitatorClient } from "@x402/core/server";

// Fixed public test address (no funds, key never used for anything real).
export const TEST_PAY_TO = "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51";

export function setTestEnv(network: "mainnet" | "sepolia" = "mainnet") {
  process.env.X402_NETWORK = network;
  process.env.SELLER_PAY_TO = TEST_PAY_TO;
  process.env.X402_API_KEY = "test-key-not-real";
}

export function mockFacilitator(
  chainNetwork: string,
  verifyImpl?: (payload: any, req: any) => Promise<{ isValid: boolean; invalidReason?: string; payer?: string }>,
) {
  const calls = { verify: [] as any[], settle: [] as any[], supported: 0 };
  const facilitator: FacilitatorClient = {
    async getSupported() {
      calls.supported++;
      return {
        kinds: [{ x402Version: 2, scheme: "exact", network: chainNetwork as any }],
        extensions: [],
        signers: {},
      } as any;
    },
    async verify(payload: any, req: any) {
      calls.verify.push({ payload, req });
      return (verifyImpl ? await verifyImpl(payload, req) : { isValid: true, payer: payload?.payload?.authorization?.from }) as any;
    },
    async settle(payload: any, req: any) {
      calls.settle.push({ payload, req });
      return {
        success: true,
        transaction: "0x" + "ab".repeat(32),
        network: req.network,
        payer: payload?.payload?.authorization?.from,
      } as any;
    },
  };
  return { facilitator, calls };
}

export const decodeHeader = (h: string | null) => JSON.parse(Buffer.from(h ?? "", "base64").toString("utf8"));

// A fetch that routes requests into the Hono app in-process.
export const appFetch = (app: { fetch: (r: Request) => Response | Promise<Response> }) =>
  (async (input: any, init?: any) => app.fetch(input instanceof Request ? input : new Request(input, init))) as typeof fetch;
