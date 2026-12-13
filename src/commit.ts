// Daily on-chain commit of the scoreboard prediction snapshot.
//
// Once a day, after the snapshot job has written snapshots/<day>.json on
// the scoreboard-data branch (12:00 UTC), the hosted service hashes that
// exact snapshot (canonical JSON, keccak256) and commits the hash to the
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
// tick; they never crash the service or block other endpoints.
//
// The session key needs a call permission for the commit contract; see
// SESSION_PERMISSIONS in src/agent-session.ts and src/grant-session.ts.
// The private key is never logged.
import { createPublicClient, encodeFunctionData, http, keccak256, parseAbi, toBytes, type Address, type Hex } from "viem";
import { celo, celoSepolia } from "viem/chains";
import { createClient, type Session } from "@altananetwork/sdk";
import { COMMIT_CONTRACT, IS_MAINNET, NETWORK_CONFIG, RPC_URL, SELLER_PAY_TO } from "./config.js";
import { loadAgentSession } from "./agent-session.js";
import { RAW_BASE, type Snapshot } from "./scoreboard.js";

export const COMMIT_ABI = parseAbi([
  "function commit(string day, bytes32 snapshotHash)",
  "function commits(address sender, string day) view returns (bytes32)",
  "event Committed(address indexed sender, string day, bytes32 snapshotHash)",
]);

export const celoscanTx = (tx: string) => `https://celoscan.io/tx/${tx}`;

// Canonical JSON: object keys sorted at every depth, arrays in order, no
// whitespace. The same snapshot file always hashes to the same value,
// regardless of key order in the stored file.
export function canonicalJson(value: unknown): string {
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
}

const ZERO_HASH = `0x${"0".repeat(64)}` as Hex;
const client = createPublicClient({ chain: IS_MAINNET ? celo : celoSepolia, transport: http(RPC_URL, { timeout: 10_000 }) });

// Onchain commit for one day, with the tx hash recovered from the event
// log. Cached for five minutes per day; a found commit is final, so it is
// cached for the life of the process. Never throws: null on any failure
// or when nothing is committed yet.
const commitCache = new Map<string, { at: number; value: OnchainCommit | null }>();
export function resetCommitCache() {
  commitCache.clear();
}

export async function readOnchainCommit(day: string, deps: CommitDeps = {}): Promise<OnchainCommit | null> {
  if (deps.readOnchain) return deps.readOnchain(day);
  const now = (deps.now ?? Date.now)();
  const hit = commitCache.get(day);
  if (hit && (hit.value || now - hit.at < 5 * 60_000)) return hit.value;
  let value: OnchainCommit | null = null;
  try {
    const hash = (await client.readContract({
      address: COMMIT_CONTRACT,
      abi: COMMIT_ABI,
      functionName: "commits",
      args: [deps.wallet ?? SELLER_PAY_TO, day],
    })) as Hex;
    if (hash !== ZERO_HASH) {
      let tx: string | null = null;
      try {
        const logs = await client.getLogs({
          address: COMMIT_CONTRACT,
          event: COMMIT_ABI[2],
          args: { sender: deps.wallet ?? SELLER_PAY_TO },
          fromBlock: 0n,
        });
        const log = logs.find((l) => (l.args as any)?.day === day);
        tx = log?.transactionHash ?? null;
      } catch {
        // Hash is known even if the log scan fails; tx stays null.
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

async function sendCommitTx(session: Session, day: string, hash: Hex): Promise<string> {
  const altana = createClient({ chains: [NETWORK_CONFIG] });
  const res = await altana.execute({
    session,
    calls: [{ to: COMMIT_CONTRACT, data: encodeFunctionData({ abi: COMMIT_ABI, functionName: "commit", args: [day, hash] }) }],
  } as any);
  if (!res.transactionHash) throw new Error("commit relay returned no transaction hash");
  return res.transactionHash;
}

export interface CommitResult {
  status: "committed" | "already-committed" | "no-snapshot" | "all-closed" | "failed";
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
    if (snapshot.markets.length && snapshot.markets.every((m) => Date.parse(m.closesAt) <= now)) return { status: "all-closed", day };
    const hash = snapshotCommitHash(snapshot);
    const send = deps.sendCommit ?? ((d: string, h: Hex) => {
      if (!session) throw new Error("no session configured");
      return sendCommitTx(session, d, h);
    });
    const tx = await send(day, hash);
    commitCache.set(day, { at: now, value: { day, hash, tx, celoscan: celoscanTx(tx) } });
    return { status: "committed", day, hash, tx, celoscan: celoscanTx(tx) };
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
    how: "keccak256 of the canonical JSON (keys sorted at every depth, no whitespace) of the snapshot file at snapshotUrl, compared with PredictionCommit.commits(wallet, day) on Celo.",
  };
}

let lastCommit: CommitResult | null = null;
export const lastCommitResult = () => lastCommit;

// Checks every 5 minutes for the latest snapshot day and commits it once.
// Off unless COMMIT_ONCHAIN=true and a session is configured. A failure is
// logged and retried on the next tick; it never crashes the service.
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
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const day = await latestSnapshotDay();
      if (!day || (lastCommit?.day === day && lastCommit.status !== "failed" && lastCommit.status !== "no-snapshot")) return;
      const result = await commitSnapshotDay(day, session);
      lastCommit = result;
      if (result.status === "committed") console.log(`onchain commit ${day}: ${result.hash} tx ${result.tx}`);
      else if (result.status === "failed") console.error(`onchain commit ${day} failed (will retry): ${result.error}`);
    } catch (e: any) {
      console.error(`onchain commit tick failed (will retry): ${String(e?.message ?? e).slice(0, 200)}`);
    } finally {
      running = false;
    }
  };
  console.log("onchain commit: on, commits the daily snapshot hash to Celo");
  setTimeout(tick, 45_000);
  setInterval(tick, 5 * 60_000).unref?.();
}
