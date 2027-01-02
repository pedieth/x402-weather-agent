// Delivery checks on the buyer side: after paying over x402, look at what came
// back before trusting it.
//
// x402 settles when the seller answers, so a paid call can still return
// something unusable: the wrong shape, the wrong item, or stale data. These
// checks move no money (no escrow, no refunds). They record whether each
// purchase delivered what was paid for, so the agent's ledger and status can
// say so.

export interface DeliveryCheck {
  status: "ok" | "failed" | "unchecked";
  reason?: string;
  checkedAt: string;
}

export const DEFAULT_MAX_DATA_AGE_MS = 3 * 3600_000;
export const CLOCK_SKEW_MS = 5 * 60_000;

export const failed = (reason: string, now: number): DeliveryCheck => ({ status: "failed", reason, checkedAt: new Date(now).toISOString() });
export const passed = (now: number): DeliveryCheck => ({ status: "ok", checkedAt: new Date(now).toISOString() });
export const unchecked = (reason: string, now: number): DeliveryCheck => ({ status: "unchecked", reason, checkedAt: new Date(now).toISOString() });

// null when `ms` is fresh, else why not.
export function staleness(ms: number, now: number, maxAgeMs: number = DEFAULT_MAX_DATA_AGE_MS): string | null {
  if (ms > now + CLOCK_SKEW_MS) return "timestamp is in the future";
  if (now - ms > maxAgeMs) return `data is older than ${Math.round(maxAgeMs / 3600_000)} hours`;
  return null;
}

// A JSON-RPC eth_blockNumber answer bought from an RPC seller: it must be a
// JSON-RPC result holding a block that exists on the chain and is recent.
// `blockTime` reads the block's unix timestamp; it throws or returns null
// when the block does not exist.
export async function checkJsonRpcBlockNumber(
  body: unknown,
  opts: {
    blockTime: (n: bigint) => Promise<number | null>;
    now?: number;
    maxAgeMs?: number;
    // Look again after these delays when the block is not found yet (the
    // seller's node can be a block or two ahead of ours).
    retryDelaysMs?: number[];
    sleep?: (ms: number) => Promise<void>;
    chainName?: string;
  },
): Promise<DeliveryCheck & { block?: number }> {
  const now = opts.now ?? Date.now();
  const chain = opts.chainName ?? "Celo";
  const b: any = body;
  if (!b || typeof b !== "object" || Array.isArray(b)) return failed("response is not a JSON object", now);
  if (b.error) return failed(`seller returned a JSON-RPC error: ${String(b.error?.message ?? "unknown").slice(0, 80)}`, now);
  if (b.jsonrpc !== "2.0" || typeof b.result !== "string" || !/^0x[0-9a-fA-F]{1,16}$/.test(b.result)) return failed("response is not a JSON-RPC block number", now);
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
      else return { ...unchecked(`could not read ${chain} to check the block`, now), block: Number(n) };
    }
    if (ts != null) break;
  }
  if (ts == null) return { ...failed(`block ${n} does not exist on ${chain}`, now), block: Number(n) };
  const stale = staleness(ts * 1000, now, opts.maxAgeMs);
  return stale ? { ...failed(`block ${n}: ${stale}`, now), block: Number(n) } : { ...passed(now), block: Number(n) };
}

export interface JsonShape {
  // Fields that must be present (not undefined or null).
  required?: string[];
  // Fields that, when present, must be finite numbers.
  numeric?: string[];
  // At least one of `numeric` must be present.
  requireSomeNumeric?: boolean;
  // Fields that must equal these values (strings compared case-insensitively).
  equals?: Record<string, string | number | boolean>;
  // ISO timestamp field that must be fresh.
  timestampField?: string;
  maxAgeMs?: number;
}

// A generic shape-and-freshness check for a JSON answer.
export function checkJsonShape(body: unknown, shape: JsonShape, opts: { now?: number } = {}): DeliveryCheck {
  const now = opts.now ?? Date.now();
  const b: any = body;
  if (!b || typeof b !== "object" || Array.isArray(b)) return failed("response is not a JSON object", now);
  for (const k of shape.required ?? []) if (b[k] === undefined || b[k] === null) return failed(`response has no ${k}`, now);
  for (const [k, want] of Object.entries(shape.equals ?? {})) {
    const got = b[k];
    const same = typeof want === "string" && typeof got === "string" ? got.toLowerCase() === want.toLowerCase() : got === want;
    if (!same) return failed(`${k} is ${String(got)}, expected ${String(want)}`, now);
  }
  const numeric = shape.numeric ?? [];
  for (const k of numeric) {
    if (b[k] !== undefined && b[k] !== null && (typeof b[k] !== "number" || !Number.isFinite(b[k]))) return failed(`${k} is not a number`, now);
  }
  if (shape.requireSomeNumeric && numeric.length && numeric.every((k) => typeof b[k] !== "number")) return failed(`response has none of ${numeric.join(", ")}`, now);
  if (shape.timestampField) {
    const at = Date.parse(String(b[shape.timestampField] ?? ""));
    if (!Number.isFinite(at)) return failed(`response has no ${shape.timestampField} timestamp`, now);
    const stale = staleness(at, now, shape.maxAgeMs);
    if (stale) return failed(stale, now);
  }
  return passed(now);
}

// Results of the agent's own purchases by transaction hash, newest last,
// bounded. In memory: after a restart older purchases read as not checked,
// never as passed.
export class DeliveryLog {
  private records = new Map<string, DeliveryCheck>();
  constructor(private readonly max = 500) {}
  record(tx: string, check: DeliveryCheck) {
    const key = tx.toLowerCase();
    this.records.delete(key);
    this.records.set(key, check);
    while (this.records.size > this.max) this.records.delete(this.records.keys().next().value as string);
  }
  get(tx: string): DeliveryCheck | undefined {
    return this.records.get(tx.toLowerCase());
  }
  counts() {
    let ok = 0,
      bad = 0,
      none = 0;
    for (const r of this.records.values()) {
      if (r.status === "ok") ok++;
      else if (r.status === "failed") bad++;
      else none++;
    }
    return { checked: ok + bad, ok, failed: bad, unchecked: none, note: "Purchases checked since the last restart. Results are kept in memory only." };
  }
  clear() {
    this.records.clear();
  }
}
