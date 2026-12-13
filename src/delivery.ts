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

export const MAX_DATA_AGE_MS = 3 * 3600_000;
// Allowed clock difference between us and the seller or the chain.
const CLOCK_SKEW_MS = 5 * 60_000;

export interface DeliveryCheck {
  status: "ok" | "failed" | "unchecked";
  reason?: string;
  checkedAt: string;
}

const fail = (reason: string, now: number): DeliveryCheck => ({ status: "failed", reason, checkedAt: new Date(now).toISOString() });
const pass = (now: number): DeliveryCheck => ({ status: "ok", checkedAt: new Date(now).toISOString() });

function age(ms: number, now: number, maxAgeMs: number): string | null {
  if (ms > now + CLOCK_SKEW_MS) return "timestamp is in the future";
  if (now - ms > maxAgeMs) return `data is older than ${Math.round(maxAgeMs / 3600_000)} hours`;
  return null;
}

// The daily purchase: a JSON-RPC eth_blockNumber answer. `blockTime` reads the
// block's timestamp (unix seconds) from Celo; it throws or returns null when the
// block does not exist.
export async function checkBlockNumberResponse(
  body: unknown,
  opts: {
    blockTime: (n: bigint) => Promise<number | null>;
    now?: number;
    maxAgeMs?: number;
    // Wait and look again when the block is not found yet. The seller's RPC can
    // be a block or two ahead of ours (seen live: it answered the block right
    // after the settlement, before Forno had it), so "not found" on the first
    // read does not mean the block does not exist.
    retryDelaysMs?: number[];
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<DeliveryCheck & { block?: number }> {
  const now = opts.now ?? Date.now();
  const b: any = body;
  if (!b || typeof b !== "object" || Array.isArray(b)) return fail("response is not a JSON object", now);
  if (b.error) return fail(`seller returned a JSON-RPC error: ${String(b.error?.message ?? "unknown").slice(0, 80)}`, now);
  if (b.jsonrpc !== "2.0" || typeof b.result !== "string" || !/^0x[0-9a-fA-F]{1,16}$/.test(b.result)) return fail("response is not a JSON-RPC block number", now);
  const n = BigInt(b.result);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delays = opts.retryDelaysMs ?? [];
  let ts: number | null = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    try {
      ts = await opts.blockTime(n);
    } catch (e: any) {
      if (/not found|could not be found/i.test(String(e?.shortMessage ?? e?.message ?? ""))) ts = null;
      else return { status: "unchecked", reason: "could not read Celo to check the block", checkedAt: new Date(now).toISOString(), block: Number(n) };
    }
    if (ts != null) break;
  }
  if (ts == null) return { ...fail(`block ${n} does not exist on Celo`, now), block: Number(n) };
  const stale = age(ts * 1000, now, opts.maxAgeMs ?? MAX_DATA_AGE_MS);
  return stale ? { ...fail(`block ${n}: ${stale}`, now), block: Number(n) } : { ...pass(now), block: Number(n) };
}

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
const MAX_RECORDS = 500;
const records = new Map<string, DeliveryCheck>();

export function recordDelivery(tx: string, check: DeliveryCheck) {
  const key = tx.toLowerCase();
  records.delete(key);
  records.set(key, check);
  while (records.size > MAX_RECORDS) records.delete(records.keys().next().value as string);
}

export function deliveryFor(tx: string): DeliveryCheck | undefined {
  return records.get(tx.toLowerCase());
}

export function deliveryCounts() {
  let ok = 0,
    failed = 0,
    unchecked = 0;
  for (const r of records.values()) {
    if (r.status === "ok") ok++;
    else if (r.status === "failed") failed++;
    else unchecked++;
  }
  return { checked: ok + failed, ok, failed, unchecked, note: "Purchases checked since the last restart. Results are kept in memory only." };
}

export function resetDeliveries() {
  records.clear();
}
