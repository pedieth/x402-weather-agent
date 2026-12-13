// Daily on-chain commit of the scoreboard prediction snapshot.
//
// Once a day, after the snapshot job has written snapshots/<day>.json on
// the scoreboard-data branch (12:00 UTC), the hosted service hashes that
// exact snapshot (RFC 8785 JSON Canonicalization Scheme, keccak256) and commits the hash to the
// PredictionCommit contract on Celo from the agent wallet, under its
// session key. The contract allows one commit per sender per day and the
// first hash wins, so predictions cannot be edited after markets resolve.
// Anyone can recompute the hash from the public snapshot file and compare
// it with the chain: GET /verify?day=YYYY-MM-DD does exactly that.
//
// Gated by COMMIT_ONCHAIN=true (default off). Idempotent: the chain is
// checked before sending, and the contract reverts on a second commit for
// the same day, so restarts and retries never commit twice. Failures
// (low gas, RPC down, relay error) are logged and retried on the next
// tick with exponential backoff; they never crash the service or block other endpoints.
//
// The session key needs a call permission for the commit contract; see
// SESSION_PERMISSIONS in src/agent-session.ts and src/grant-session.ts.
// The private key is never logged.
import { createPublicClient, encodeFunctionData, http, keccak256, parseAbi, toBytes, type Address, type Hex } from "viem";
import { celo, celoSepolia } from "viem/chains";
import { createClient, NATIVE_TOKEN, type Session } from "@altananetwork/sdk";
import { CHAIN_ID, COMMIT_CONTRACT, IS_MAINNET, NETWORK_CONFIG, RPC_URL, SELLER_PAY_TO } from "./config.js";
import { loadAgentSession } from "./agent-session.js";
import { RAW_BASE, type Snapshot } from "./scoreboard.js";

export const COMMIT_ABI = parseAbi([
  "function commit(string day, bytes32 snapshotHash)",
  "function commits(address sender, string day) view returns (bytes32)",
  "event Committed(address indexed sender, string day, bytes32 snapshotHash)",
]);

export const celoscanTx = (tx: string) => `https://celoscan.io/tx/${tx}`;

// Canonical JSON per RFC 8785 (JCS): object keys sorted by UTF-16 code
// units at every depth, arrays in order, no whitespace, numbers in
// ECMAScript Number::toString form (what JSON.stringify emits, and what
// JCS mandates), strings minimally escaped. Non-JS verifiers should use
// an RFC 8785 implementation; the result is identical byte for byte.
export function canonicalJson(value: unknown): string {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("RFC 8785: non-finite number cannot be canonicalized");
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export const snapshotCommitHash = (snapshot: unknown): Hex => keccak256(toBytes(canonicalJson(snapshot)));

export interface OnchainCommit {
  day: string;
  hash: Hex;
  tx: string | null; // from the Committed event; null if the log scan failed
  celoscan: string | null;
}

export interface CommitDeps {
  fetch?: typeof fetch;
  now?: () => number;
  // Reads the committed hash for a day (zero hash = none) and its tx.
  readOnchain?: (day: string) => Promise<OnchainCommit | null>;
  // Sends the commit transaction; resolves with the tx hash.
  sendCommit?: (day: string, hash: Hex) => Promise<string>;
  wallet?: Address;
  // Injectable chain reads for tests (defaults to the Forno public client).
  chain?: {
    readContract: (args: any) => Promise<any>;
    getLogs: (args: any) => Promise<any[]>;
    getBlockNumber: () => Promise<bigint>;
    getBlock: (args: { blockNumber: bigint }) => Promise<{ timestamp: bigint }>;
  };
}

// Block the PredictionCommit contract was deployed at on Celo mainnet
// (tx 0xf99c4a91df4f29d2416de83811fbe5fe219117c838f69508744100d6195b183c).
// Log searches never start before it.
export const COMMIT_DEPLOY_BLOCK = 85291747n;
export const LOG_WINDOW = 5000n; // Forno refuses eth_getLogs ranges wider than this

const ZERO_HASH = `0x${"0".repeat(64)}` as Hex;
const client = createPublicClient({ chain: IS_MAINNET ? celo : celoSepolia, transport: http(RPC_URL, { timeout: 10_000 }) });

// Onchain commit for one day, with the tx hash recovered from the event
// log. Cached for five minutes per day; a found commit is final, so it is
// cached for the life of the process. Never throws: null on any failure
// or when nothing is committed yet.
const commitCache = new Map<string, { at: number; value: OnchainCommit | null }>();
export function resetCommitCache(day?: string) {
  if (day) commitCache.delete(day);
  else commitCache.clear();
}

// Find the Committed tx for a day in 5000-block windows (Forno's limit),
// starting at max(deploy block, block at 00:00 UTC that day minus 600)
// and stopping at the first hit. Celo is ~1 block/second, so the day
// start block is estimated from the head timestamp, like paidToday in
// agent-job.ts; the 600-block margin absorbs the estimate error.
export async function findCommitTx(day: string, wallet: Address, chain: NonNullable<CommitDeps["chain"]>): Promise<string | null> {
  const latest = await chain.getBlockNumber();
  const head = await chain.getBlock({ blockNumber: latest });
  const dayStartSec = BigInt(Math.floor(Date.parse(`${day}T00:00:00.000Z`) / 1000));
  const approxDayStart = latest - (head.timestamp - dayStartSec);
  let from = approxDayStart - 600n;
  if (from < COMMIT_DEPLOY_BLOCK) from = COMMIT_DEPLOY_BLOCK;
  for (let start = from; start <= latest; start += LOG_WINDOW) {
    const end = start + LOG_WINDOW - 1n > latest ? latest : start + LOG_WINDOW - 1n;
    const logs = await chain.getLogs({
      address: COMMIT_CONTRACT,
      event: COMMIT_ABI[2],
      args: { sender: wallet },
      fromBlock: start,
      toBlock: end,
    });
    const log = logs.find((l: any) => l.args?.day === day);
    if (log) return log.transactionHash ?? null;
  }
  return null;
}

export async function readOnchainCommit(day: string, deps: CommitDeps = {}): Promise<OnchainCommit | null> {
  if (deps.readOnchain) return deps.readOnchain(day);
  const now = (deps.now ?? Date.now)();
  const hit = commitCache.get(day);
  // A found commit with its tx is final: cache forever. Anything else
  // (nothing yet, or hash known but tx scan failed) only 5 minutes, so a
  // transient RPC failure never hides the tx permanently.
  if (hit && (hit.value?.tx || now - hit.at < 5 * 60_000)) return hit.value;
  const chain = deps.chain ?? client;
  const wallet = deps.wallet ?? SELLER_PAY_TO;
  let value: OnchainCommit | null = null;
  try {
    const hash = (await chain.readContract({
      address: COMMIT_CONTRACT,
      abi: COMMIT_ABI,
      functionName: "commits",
      args: [wallet, day],
    })) as Hex;
    if (hash !== ZERO_HASH) {
      let tx: string | null = null;
      try {
        tx = await findCommitTx(day, wallet, chain as NonNullable<CommitDeps["chain"]>);
      } catch {
        // Hash is known even if the log scan fails; tx stays null and the
        // entry is only cached 5 minutes so the scan is retried.
      }
      value = { day, hash, tx, celoscan: tx ? celoscanTx(tx) : null };
    }
  } catch {
    value = null;
  }
  commitCache.set(day, { at: now, value });
  return value;
}

export async function fetchSnapshot(day: string, deps: CommitDeps = {}): Promise<Snapshot | null> {
  try {
    const res = await (deps.fetch ?? fetch)(`${RAW_BASE}/snapshots/${day}.json`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body: any = await res.json();
    if (!body || body.day !== day || !Array.isArray(body.markets)) return null;
    return body as Snapshot;
  } catch {
    return null;
  }
}

// Latest snapshot day listed on the data branch, or null.
export async function latestSnapshotDay(deps: CommitDeps = {}): Promise<string | null> {
  try {
    const res = await (deps.fetch ?? fetch)(`${RAW_BASE}/scoreboard.json`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body: any = await res.json();
    const days = (Array.isArray(body?.snapshots) ? body.snapshots : []).map((s: any) => s?.day).filter((d: any) => /^\d{4}-\d{2}-\d{2}$/.test(d ?? ""));
    return days.sort().at(-1) ?? null;
  } catch {
    return null;
  }
}

// Relay result gate: only a CONFIRMED result with a tx hash counts. A
// reverted (FAILED) or still-pending tx must throw so the job retries
// instead of marking the day committed forever.
export function assertRelayConfirmed(res: { status?: string; transactionHash?: string }): string {
  if (res.status !== "CONFIRMED" || !res.transactionHash) {
    throw new Error(`commit relay not confirmed (status ${res.status ?? "unknown"})`);
  }
  return res.transactionHash;
}

export async function sendCommitTx(
  session: Session,
  day: string,
  hash: Hex,
  execute: (opts: any) => Promise<{ status?: string; transactionHash?: string }> = (opts) =>
    createClient({ chains: [NETWORK_CONFIG] }).execute(opts),
): Promise<string> {
  const res = await execute({
    session,
    chainId: CHAIN_ID,
    // Pay the relay fee in native CELO (zero address) so the commit does
    // not eat the session's USDC/USDT daily spend limits.
    feeToken: NATIVE_TOKEN,
    calls: [{ to: COMMIT_CONTRACT, data: encodeFunctionData({ abi: COMMIT_ABI, functionName: "commit", args: [day, hash] }) }],
  });
  return assertRelayConfirmed(res);
}

export interface CommitResult {
  status: "committed" | "already-committed" | "no-snapshot" | "all-closed" | "too-late" | "failed";
  day?: string;
  hash?: Hex;
  tx?: string | null;
  celoscan?: string | null;
  error?: string;
}

// Commit one day's snapshot. Checks the chain first (idempotent), skips
// when every market in the snapshot has already closed (a late commit
// proves nothing), and never throws.
export async function commitSnapshotDay(day: string, session: Session | null, deps: CommitDeps = {}): Promise<CommitResult> {
  try {
    const existing = await readOnchainCommit(day, deps);
    if (existing) return { status: "already-committed", day, hash: existing.hash, tx: existing.tx, celoscan: existing.celoscan };
    const snapshot = await fetchSnapshot(day, deps);
    if (!snapshot) return { status: "no-snapshot", day };
    const now = (deps.now ?? Date.now)();
    // A commit only proves foresight if it lands promptly and before any
    // outcome is known: refuse more than 2 hours after the snapshot was
    // taken, or once any market in it has closed.
    const takenAt = Date.parse(snapshot.takenAt);
    if (Number.isFinite(takenAt) && now > takenAt + 2 * 60 * 60_000) return { status: "too-late", day };
    if (snapshot.markets.some((m) => Date.parse(m.closesAt) <= now)) return { status: "all-closed", day };
    const hash = snapshotCommitHash(snapshot);
    const send = deps.sendCommit ?? ((d: string, h: Hex) => {
      if (!session) throw new Error("no session configured");
      return sendCommitTx(session, d, h);
    });
    const tx = await send(day, hash);
    // Do not trust the relay alone: clear the day's cache, re-read the
    // chain, and report committed only if the on-chain hash matches.
    resetCommitCache(day);
    const landed = await readOnchainCommit(day, deps);
    if (!landed || landed.hash.toLowerCase() !== hash.toLowerCase()) {
      throw new Error("commit sent but on-chain hash does not match yet");
    }
    const finalTx = landed.tx ?? tx;
    return { status: "committed", day, hash, tx: finalTx, celoscan: celoscanTx(finalTx) };
  } catch (e: any) {
    return { status: "failed", day, error: String(e?.message ?? e).slice(0, 200) };
  }
}

// Recompute a day's hash from the stored snapshot and compare with chain.
export async function verifyDay(day: string, deps: CommitDeps = {}) {
  const [snapshot, onchain] = await Promise.all([fetchSnapshot(day, deps), readOnchainCommit(day, deps)]);
  const recomputedHash = snapshot ? snapshotCommitHash(snapshot) : null;
  return {
    day,
    snapshotFound: !!snapshot,
    snapshotUrl: `${RAW_BASE}/snapshots/${day}.json`,
    recomputedHash,
    onchainHash: onchain?.hash ?? null,
    match: !!recomputedHash && !!onchain && recomputedHash.toLowerCase() === onchain.hash.toLowerCase(),
    tx: onchain?.tx ?? null,
    celoscan: onchain?.celoscan ?? null,
    contract: COMMIT_CONTRACT,
    wallet: deps.wallet ?? SELLER_PAY_TO,
    how: "keccak256 of the RFC 8785 (JCS) canonical JSON (keys sorted by UTF-16 code units at every depth, no whitespace) of the snapshot file at snapshotUrl, compared with PredictionCommit.commits(wallet, day) on Celo.",
  };
}

let lastCommit: CommitResult | null = null;
export const lastCommitResult = () => lastCommit;

// Exponential backoff for failed commits: 5, 10, 20, 40, then 60 minutes
// (capped). Success and idle states poll every 5 minutes.
export const commitBackoffMs = (consecutiveFailures: number) =>
  consecutiveFailures <= 0 ? 5 * 60_000 : Math.min(5 * 60_000 * 2 ** (consecutiveFailures - 1), 60 * 60_000);

// Overlap guard: a second run while one is in flight is skipped, never
// queued, so a slow tick can never double-send.
export function createOverlapGuard() {
  let running = false;
  return async <T>(fn: () => Promise<T>): Promise<{ skipped: true } | { skipped: false; value: T }> => {
    if (running) return { skipped: true };
    running = true;
    try {
      return { skipped: false, value: await fn() };
    } finally {
      running = false;
    }
  };
}

// Checks for the latest snapshot day and commits it once. Off unless
// COMMIT_ONCHAIN=true and a session is configured. Failures back off
// exponentially; the job never crashes the service.
export function startCommitJob() {
  if (process.env.COMMIT_ONCHAIN !== "true") {
    console.log("onchain commit: off (COMMIT_ONCHAIN not true)");
    return;
  }
  const session = IS_MAINNET ? loadAgentSession() : null;
  if (!session) {
    console.log("onchain commit: off (no session configured)");
    return;
  }
  const guard = createOverlapGuard();
  let failures = 0;
  const tick = async (): Promise<number> => {
    const day = await latestSnapshotDay();
    if (!day || (lastCommit?.day === day && lastCommit.status !== "failed" && lastCommit.status !== "no-snapshot")) {
      failures = 0;
      return commitBackoffMs(0);
    }
    const result = await commitSnapshotDay(day, session);
    lastCommit = result;
    if (result.status === "committed") console.log(`onchain commit ${day}: ${result.hash} tx ${result.tx}`);
    if (result.status === "failed") {
      failures++;
      console.error(`onchain commit ${day} failed (retry in ${commitBackoffMs(failures) / 60_000}m): ${result.error}`);
    } else {
      failures = 0;
    }
    return commitBackoffMs(failures);
  };
  const loop = async () => {
    let delay = commitBackoffMs(failures);
    try {
      const r = await guard(tick);
      if (!r.skipped) delay = r.value;
    } catch (e: any) {
      failures++;
      delay = commitBackoffMs(failures);
      console.error(`onchain commit tick failed (retry in ${delay / 60_000}m): ${String(e?.message ?? e).slice(0, 200)}`);
    }
    setTimeout(loop, delay).unref?.();
  };
  console.log("onchain commit: on, commits the daily snapshot hash to Celo");
  setTimeout(loop, 45_000).unref?.();
}
