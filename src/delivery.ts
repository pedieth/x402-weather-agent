// Delivery checks on the buyer side: after paying over x402, look at what came
// back before trusting it.
//
// x402 settles the payment when the seller answers, so a paid call can still
// return something unusable: the wrong shape, the wrong city, or stale data.
// These checks do not move money (no escrow, no refunds, nothing onchain). They
// only record whether each purchase delivered what was paid for, so the agent's
// ledger and status can say so.
//
// Two buyers use them:
//   - the agent's daily job, which buys the current Celo block number from a
//     JSON-RPC seller: the answer must be a JSON-RPC result holding a block that
//     exists on Celo and was mined in the last few hours;
//   - the MCP tool get_weather_briefing, which buys a briefing from this
//     service: the answer must have the briefing fields, be for the city asked
//     for, and have been generated in the last few hours.
//
// Results for the agent's own purchases are kept in memory by transaction hash
// (the free tier has no disk), so after a restart older purchases show as not
// checked rather than as passed.
import { CITIES } from "./briefing.js";
import { checkJsonRpcBlockNumber, staleness, failed as fail, passed as pass, DeliveryLog, DEFAULT_MAX_DATA_AGE_MS, type DeliveryCheck } from "./kit.js";

// The generic checks (JSON-RPC block number, freshness, the purchase log) are
// in the agent kit (packages/celo-x402-agent-kit, delivery.ts). The briefing
// check below is weather-specific and stays here.
export type { DeliveryCheck };
export const MAX_DATA_AGE_MS = DEFAULT_MAX_DATA_AGE_MS;

const age = (ms: number, now: number, maxAgeMs: number) => staleness(ms, now, maxAgeMs);

// The daily purchase: a JSON-RPC eth_blockNumber answer. `blockTime` reads the
// block's timestamp (unix seconds) from Celo; it throws or returns null when the
// block does not exist. Retries cover a seller RPC a block or two ahead of ours.
export const checkBlockNumberResponse = (body: unknown, opts: Parameters<typeof checkJsonRpcBlockNumber>[1]) => checkJsonRpcBlockNumber(body, { chainName: "Celo", ...opts });

const NUMERIC = ["currentTemp", "todayMax", "todayMin", "tomorrowMax", "tomorrowMin"] as const;

// A briefing from GET /briefing (also used by the MCP tool).
export function checkBriefing(body: unknown, city: string, opts: { now?: number; maxAgeMs?: number } = {}): DeliveryCheck {
  const now = opts.now ?? Date.now();
  const b: any = body;
  if (!b || typeof b !== "object" || Array.isArray(b)) return fail("response is not a JSON object", now);
  if (typeof b.city !== "string") return fail("briefing has no city", now);
  if (b.city.toLowerCase() !== city.toLowerCase()) return fail(`asked for ${city}, got ${b.city}`, now);
  const meta = (CITIES as Record<string, { unit: string }>)[Object.keys(CITIES).find((c) => c.toLowerCase() === city.toLowerCase()) ?? ""];
  if (meta && b.unit !== meta.unit) return fail(`unit is ${String(b.unit)}, expected ${meta.unit}`, now);
  for (const k of NUMERIC) {
    if (b[k] !== undefined && b[k] !== null && (typeof b[k] !== "number" || !Number.isFinite(b[k]))) return fail(`${k} is not a number`, now);
  }
  if (NUMERIC.every((k) => typeof b[k] !== "number")) return fail("briefing has no temperatures", now);
  const at = Date.parse(String(b.generatedAt ?? ""));
  if (!Number.isFinite(at)) return fail("briefing has no generatedAt timestamp", now);
  const stale = age(at, now, opts.maxAgeMs ?? MAX_DATA_AGE_MS);
  return stale ? fail(stale, now) : pass(now);
}

// Results of the agent's own purchases, by transaction hash, newest last.
const log = new DeliveryLog(500);

export function recordDelivery(tx: string, check: DeliveryCheck) {
  log.record(tx, check);
}

export function deliveryFor(tx: string): DeliveryCheck | undefined {
  return log.get(tx);
}

export function deliveryCounts() {
  return log.counts();
}

export function resetDeliveries() {
  log.clear();
}
