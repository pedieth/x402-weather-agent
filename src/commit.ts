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
import { createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, parseAbi, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Attribution } from "ox/erc8021";
import { base, celo, celoSepolia } from "viem/chains";
import { createClient, NATIVE_TOKEN, type Session } from "@altananetwork/sdk";
import { BASE_CHAIN_ID, BASE_COMMIT_CONTRACT, BASE_COMMIT_DEPLOY_BLOCK, BASE_COMMIT_SENDER, BASE_RPC_URL, CHAIN_ID, COMMIT_CONTRACT, IS_MAINNET, NETWORK_CONFIG, RPC_URL, SELLER_PAY_TO, baseCommitEnabled } from "./config.js";
import { loadAgentSession } from "./agent-session.js";
import { RAW_BASE, type Snapshot } from "./scoreboard.js";

export const COMMIT_ABI = parseAbi([
  "function commit(string day, bytes32 snapshotHash)",
  "function commits(address sender, string day) view returns (bytes32)",
  "event Committed(address indexed sender, string day, bytes32 snapshotHash)",
]);

export const celoscanTx = (tx: string) => `https://celoscan.io/tx/${tx}`;
export const basescanTx = (tx: string) => `https://basescan.org/tx/${tx}`;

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
  // Per-chain overrides (Base commit, PR B). Defaults are the Celo values,
  // so existing callers behave exactly as before.
  contract?: Address;
  deployBlock?: bigint;
  explorerTx?: (tx: string) => string;
  logWindow?: bigint;
  blockSeconds?: number; // approx seconds per block, for the day-start estimate (fallback when the chain's own rate cannot be measured)
  cacheKey?: string;
  // Where the commit tx can be (ms since epoch): a commit is only sent within
  // 2 hours of the snapshot's takenAt, so /verify passes that window and the
  // log search only covers it. Absent = search from the day's start.
  window?: { fromMs: number; toMs: number };
  // Base read override for /verify tests; null contract = not configured.
  baseRead?: ((day: string) => Promise<OnchainCommit | null>) | null;
  sendCommitBase?: (day: string, hash: Hex) => Promise<string>;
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
  if (!day) {
    commitCache.clear();
    return;
  }
  for (const k of [...commitCache.keys()]) {
    if (k === day || k.endsWith(`:${day}`)) commitCache.delete(k);
  }
}

// Find the Committed tx for a day in 5000-block windows (Forno's limit),
// starting at max(deploy block, block at 00:00 UTC that day minus 600)
// and stopping at the first hit. Celo is ~1 block/second, so the day
// start block is estimated from the head timestamp, like paidToday in
// agent-job.ts; the 600-block margin absorbs the estimate error.
// Seconds per block measured from the chain itself (head vs a block up to
// 50,000 back), or null when it cannot be measured or looks wrong. Base's
// block time is far below the 2 s once assumed (about 0.2 s in December
// 2026), which put the day-start estimate days off and lost the tx lookup.
export async function measuredBlockSeconds(chain: NonNullable<CommitDeps["chain"]>, latest: bigint, headTs: bigint, floor: bigint): Promise<number | null> {
  const back = latest - floor > 50_000n ? 50_000n : latest - floor;
  if (back < 100n) return null;
  try {
    const old = await chain.getBlock({ blockNumber: latest - back });
    const rate = Number(headTs - old.timestamp) / Number(back);
    return Number.isFinite(rate) && rate >= 0.01 && rate <= 30 ? rate : null;
  } catch {
    return null;
  }
}

export async function findCommitTx(day: string, wallet: Address, chain: NonNullable<CommitDeps["chain"]>, deps: CommitDeps = {}): Promise<string | null> {
  const deployBlock = deps.deployBlock ?? COMMIT_DEPLOY_BLOCK;
  const logWindow = deps.logWindow ?? LOG_WINDOW;
  const latest = await chain.getBlockNumber();
  const head = await chain.getBlock({ blockNumber: latest });
  const rate = (await measuredBlockSeconds(chain, latest, head.timestamp, deployBlock)) ?? deps.blockSeconds ?? 1;
  // Block at a unix time (s), estimated back from the head at `rate`.
  const blockAt = (sec: bigint) => latest - BigInt(Math.ceil(Number(head.timestamp - sec) / rate));
  // Margin: 600 blocks or 10 minutes of blocks, whichever is more (600
  // blocks at Celo's 1 s, as before).
  const margin = BigInt(Math.max(600, Math.ceil(600 / rate)));
  const dayStartSec = BigInt(Math.floor(Date.parse(`${day}T00:00:00.000Z`) / 1000));
  let from = (deps.window ? blockAt(BigInt(Math.floor(deps.window.fromMs / 1000))) : blockAt(dayStartSec)) - margin;
  if (from < deployBlock) from = deployBlock;
  let top = latest;
  if (deps.window) {
    const to = blockAt(BigInt(Math.ceil(deps.window.toMs / 1000))) + margin;
    if (to < top) top = to;
    if (top < from) return null;
  }
  // Scan newest first: the commit lands shortly after the snapshot, so
  // the latest window usually holds it and verify stays fast.
  for (let end = top; end >= from; end -= logWindow) {
    const start = end - logWindow + 1n < from ? from : end - logWindow + 1n;
    const logs = await chain.getLogs({
      address: deps.contract ?? COMMIT_CONTRACT,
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
  const cacheKey = `${deps.cacheKey ?? "celo"}:${day}`;
  const hit = commitCache.get(cacheKey);
  // A found commit with its tx is final: cache forever. Anything else
  // (nothing yet, or hash known but tx scan failed) only 5 minutes, so a
  // transient RPC failure never hides the tx permanently.
  if (hit && (hit.value?.tx || now - hit.at < 5 * 60_000)) return hit.value;
  const chain = deps.chain ?? client;
  const wallet = deps.wallet ?? SELLER_PAY_TO;
  let value: OnchainCommit | null = null;
  try {
    const hash = (await chain.readContract({
      address: deps.contract ?? COMMIT_CONTRACT,
      abi: COMMIT_ABI,
      functionName: "commits",
      args: [wallet, day],
    })) as Hex;
    if (hash !== ZERO_HASH) {
      let tx: string | null = null;
      try {
        tx = await findCommitTx(day, wallet, chain as NonNullable<CommitDeps["chain"]>, deps);
      } catch {
        // Hash is known even if the log scan fails; tx stays null and the
        // entry is only cached 5 minutes so the scan is retried.
      }
      value = { day, hash, tx, celoscan: tx ? (deps.explorerTx ?? celoscanTx)(tx) : null };
    }
  } catch {
    value = null;
  }
  commitCache.set(cacheKey, { at: now, value });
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
  // Machine-readable failure class, e.g. "insufficient_funds_or_cap" when the
  // relay quote cannot be paid from the wallet within its limits.
  code?: string;
  // Short human hint for operators reading GET /status.
  hint?: string;
  // false: the same failure repeated, so the job stops retrying this chain
  // for this day (a new snapshot day retries as normal).
  retry?: boolean;
}

// A commit that fails because the wallet cannot cover the relay fee (or the
// session's daily CELO cap) fails the same way on every retry until the owner
// adds funds, so it is classified and retried at most once per day.
export const FUNDS_OR_CAP_CODE = "insufficient_funds_or_cap";
const FUNDS_OR_CAP = /asset deficit|QuoteHasDeficits|insufficient funds|insufficient balance|not enough funds|exceeds balance|ExceededSpendLimit|spend limit|spending limit/i;
export function classifyCommitError(message: unknown, chain: "celo" | "base" = "celo"): { code: string; hint: string } | null {
  if (!FUNDS_OR_CAP.test(String(message ?? ""))) return null;
  return {
    code: FUNDS_OR_CAP_CODE,
    hint:
      chain === "celo"
        ? "The relay fee (paid in CELO) cannot be covered: the agent wallet's CELO balance is below what the relay quote requires, or the session's 0.1 CELO/day gas cap is reached. Top up CELO in the agent wallet. Retried at most once per day."
        : "The Base commit signer cannot pay the transaction fee: top up ETH on the signer. Retried at most once per day.",
  };
}

// Adds the failure class to a failed result, and marks it retry:false when the
// previous result for the same chain and day already failed with that class
// (one retry is allowed, then the job waits for the next day).
export function annotateCommitFailure(next: CommitResult, prev: CommitResult | undefined, chain: "celo" | "base"): CommitResult {
  if (next.status !== "failed") return next;
  const cls = classifyCommitError(next.error, chain);
  if (!cls) return next;
  const repeated = !!prev && prev.status === "failed" && prev.day === next.day && prev.code === cls.code;
  return { ...next, ...cls, ...(repeated ? { retry: false } : {}) };
}

// No more attempts today for a chain whose failure was marked retry:false.
export const commitGaveUp = (r: CommitResult | undefined, day: string) => !!r && r.day === day && r.status === "failed" && r.retry === false;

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
    let tx: string;
    try {
      tx = await send(day, hash);
    } catch (sendError) {
      // Receipt/relay timeout: the tx may still have landed. Re-read
      // commits(sender, day) first; a matching hash means committed,
      // never resend (the contract would revert a second commit).
      resetCommitCache(day);
      const landed = await readOnchainCommit(day, deps).catch(() => null);
      if (landed && landed.hash.toLowerCase() === hash.toLowerCase()) {
        return { status: "committed", day, hash, tx: landed.tx, celoscan: landed.celoscan };
      }
      throw sendError;
    }
    // Do not trust the relay alone: clear the day's cache, re-read the
    // chain, and report committed only if the on-chain hash matches.
    resetCommitCache(day);
    const landed = await readOnchainCommit(day, deps);
    if (!landed || landed.hash.toLowerCase() !== hash.toLowerCase()) {
      throw new Error("commit sent but on-chain hash does not match yet");
    }
    const finalTx = landed.tx ?? tx;
    return { status: "committed", day, hash, tx: finalTx, celoscan: (deps.explorerTx ?? celoscanTx)(finalTx) };
  } catch (e: any) {
    return { status: "failed", day, error: String(e?.message ?? e).slice(0, 200) };
  }
}


// ---- Base mainnet commit (PR B) ----
// Same snapshot hash, same rules as Celo (no late commits, receipt checked
// through the relay gate, on-chain hash re-read, never throws), behind
// COMMIT_ONCHAIN_BASE=true (default off) and only once the contract
// address + deploy block are pinned in config. Base is listed first in
// /verify; Celo second and unchanged.
const baseClient = createPublicClient({ chain: base, transport: http(BASE_RPC_URL, { timeout: 10_000 }) });
// The public Base RPC refuses eth_getLogs (403), so the tx lookup reads
// logs through a public node that serves them. Hash reads stay on the
// configured RPC.
const baseLogClient = createPublicClient({ chain: base, transport: http("https://base-rpc.publicnode.com", { timeout: 10_000 }) });

export function baseCommitDeps(deps: CommitDeps = {}, sender: string | null = BASE_COMMIT_SENDER): CommitDeps | null {
  if (!BASE_COMMIT_CONTRACT || !BASE_COMMIT_DEPLOY_BLOCK || !sender) return null;
  const { readOnchain: _celoRead, sendCommit: _celoSend, ...rest } = deps;
  return {
    ...rest,
    contract: BASE_COMMIT_CONTRACT,
    deployBlock: BASE_COMMIT_DEPLOY_BLOCK,
    explorerTx: basescanTx,
    logWindow: 2000n, // Base public RPC: smaller windows answer faster
    blockSeconds: 2,
    cacheKey: "base",
    wallet: deps.wallet ?? (sender as `0x${string}`),
    chain: deps.chain ?? (baseLogClient as unknown as NonNullable<CommitDeps["chain"]>),
  };
}

export async function readBaseOnchainCommit(day: string, deps: CommitDeps = {}): Promise<OnchainCommit | null> {
  if (deps.baseRead !== undefined) return deps.baseRead ? deps.baseRead(day) : null;
  const bd = baseCommitDeps(deps);
  if (!bd) return null;
  return readOnchainCommit(day, bd);
}

// Base Builder Codes (ERC-8021) attribution for the Base commit tx only.
// Optional BASE_BUILDER_CODE (e.g. bc_xxxxxxxx from Base Dashboard). When
// set and valid, the ERC-8021 schema 0 data suffix (codes as ASCII, 1-byte
// length, schema 0x00, 16-byte 0x8021 marker) is appended to the commit
// calldata. The contract ignores trailing calldata. When unset or invalid,
// no suffix is passed and the tx is byte-for-byte what it was before.
// https://docs.base.org/specifications/builder-codes/for-app-developers
export function baseBuilderCodeSuffix(env: NodeJS.ProcessEnv = process.env): Hex | undefined {
  const code = env.BASE_BUILDER_CODE?.trim();
  if (!code) return undefined;
  // One printable ASCII code, no comma (the schema 0 separator), fits the 1-byte length.
  if (!/^[\x21-\x7e]{1,255}$/.test(code) || code.includes(",")) {
    console.warn("BASE_BUILDER_CODE is not a single printable ASCII code; sending the Base commit without attribution");
    return undefined;
  }
  return Attribution.toDataSuffix({ codes: [code] }) as Hex;
}

// Sends the Base commit from the dedicated signer EOA and waits for the
// receipt: only a successful receipt counts, anything else throws so the
// job retries. The signer key comes from the host environment only.
export async function sendBaseCommitTx(
  day: string,
  hash: Hex,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (!BASE_COMMIT_CONTRACT || !BASE_COMMIT_SENDER) throw new Error("Base commit contract or sender not configured");
  const key = env.COMMIT_BASE_SIGNER_PRIVATE_KEY?.trim();
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("COMMIT_BASE_SIGNER_PRIVATE_KEY not configured");
  const account = privateKeyToAccount(key as Hex);
  if (account.address.toLowerCase() !== BASE_COMMIT_SENDER.toLowerCase()) {
    throw new Error("Base signer key does not match the pinned COMMIT_BASE_SENDER");
  }
  const wallet = createWalletClient({ account, chain: base, transport: http(BASE_RPC_URL, { timeout: 10_000 }) });
  const dataSuffix = baseBuilderCodeSuffix(env);
  const tx = await wallet.writeContract({
    address: BASE_COMMIT_CONTRACT,
    abi: COMMIT_ABI,
    functionName: "commit",
    args: [day, hash],
    ...(dataSuffix ? { dataSuffix } : {}),
  });
  const receipt = await baseClient.waitForTransactionReceipt({ hash: tx, timeout: 60_000 });
  if (receipt.status !== "success") throw new Error("Base commit transaction reverted");
  return tx;
}

export async function commitSnapshotDayBase(day: string, session: Session | null, deps: CommitDeps = {}): Promise<CommitResult> {
  const bd = baseCommitDeps(deps);
  if (!bd) return { status: "failed", day, error: "Base commit contract not configured" };
  return commitSnapshotDay(day, session, {
    ...bd,
    readOnchain: (d) => readOnchainCommit(d, bd),
    sendCommit: deps.sendCommitBase ?? ((d: string, h: Hex) => sendBaseCommitTx(d, h)),
  });
}

// Commit one day on every enabled chain. A failure on one chain never
// blocks the other: both always run, results are reported per chain.
export async function commitDayAllChains(
  day: string,
  session: Session | null,
  opts: { celo: boolean; base: boolean },
  deps: CommitDeps = {},
): Promise<{ base?: CommitResult; celo?: CommitResult }> {
  const [baseRes, celoRes] = await Promise.allSettled([
    opts.base ? commitSnapshotDayBase(day, session, deps) : Promise.resolve(undefined),
    opts.celo ? commitSnapshotDay(day, session, deps) : Promise.resolve(undefined),
  ]);
  const unwrap = (r: PromiseSettledResult<CommitResult | undefined>): CommitResult | undefined =>
    r.status === "fulfilled" ? r.value : { status: "failed", day, error: String((r.reason as any)?.message ?? r.reason).slice(0, 200) };
  return { base: unwrap(baseRes), celo: unwrap(celoRes) };
}

// Recompute a day's hash from the stored snapshot and compare with chain.
// Where a day's commit tx can be: from 10 minutes before the snapshot was
// taken to 2 hours 10 minutes after (commits later than 2 hours are refused).
// Without a readable takenAt: 12:00 UTC that day to 02:30 UTC the next day.
export function commitWindow(day: string, snapshot: Pick<Snapshot, "takenAt"> | null): { fromMs: number; toMs: number } {
  const taken = snapshot ? Date.parse(snapshot.takenAt) : NaN;
  if (Number.isFinite(taken)) return { fromMs: taken - 10 * 60_000, toMs: taken + 130 * 60_000 };
  const start = Date.parse(`${day}T12:00:00.000Z`);
  return { fromMs: start - 10 * 60_000, toMs: start + 14.5 * 3600_000 };
}

export async function verifyDay(day: string, deps: CommitDeps = {}) {
  // The snapshot first: its takenAt bounds where the commit tx can be, so the
  // log search stays a few windows long on any chain.
  const snapshot = await fetchSnapshot(day, deps);
  const window = deps.window ?? commitWindow(day, snapshot);
  const [onchain, baseOnchain] = await Promise.all([
    readOnchainCommit(day, { ...deps, window }),
    Promise.race([
      readBaseOnchainCommit(day, { ...deps, window }).catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), 8000).unref?.()),
    ]),
  ]);
  const recomputedHash = snapshot ? snapshotCommitHash(snapshot) : null;
  const matchOf = (o: OnchainCommit | null) =>
    !!recomputedHash && !!o && recomputedHash.toLowerCase() === o.hash.toLowerCase();
  const chainResults = [
      {
        chain: "base",
        network: "eip155:8453",
        configured: !!(BASE_COMMIT_CONTRACT && BASE_COMMIT_DEPLOY_BLOCK && BASE_COMMIT_SENDER) || deps.baseRead !== undefined,
        contract: BASE_COMMIT_CONTRACT,
        hash: baseOnchain?.hash ?? null,
        tx: baseOnchain?.tx ?? null,
        explorer: baseOnchain?.tx ? basescanTx(baseOnchain.tx) : null,
        match: matchOf(baseOnchain),
      },
      {
        chain: "celo",
        network: "eip155:42220",
        configured: true,
        contract: COMMIT_CONTRACT,
        hash: onchain?.hash ?? null,
        tx: onchain?.tx ?? null,
        explorer: onchain?.celoscan ?? null,
        match: matchOf(onchain),
      },
    ];
  return {
    day,
    snapshotFound: !!snapshot,
    snapshotUrl: `${RAW_BASE}/snapshots/${day}.json`,
    recomputedHash,
    // Base first (primary), Celo second. Top-level fields below keep the
    // original Celo meaning for existing consumers.
    chains: chainResults,
    // Across chains: verified = at least one configured chain holds the
    // recomputed hash. A chain with no commit for the day is listed in
    // missingChains, one holding a different hash in mismatchedChains.
    verified: chainResults.some((c) => c.configured && c.match),
    matchedChains: chainResults.filter((c) => c.configured && c.match).map((c) => c.chain),
    missingChains: chainResults.filter((c) => c.configured && !c.hash).map((c) => c.chain),
    mismatchedChains: chainResults.filter((c) => c.configured && c.hash && !c.match).map((c) => c.chain),
    // Celo fields, kept with their original meaning for existing consumers:
    // onchainHash, match, tx, celoscan and contract describe Celo only.
    legacyFields: "onchainHash, match, tx, celoscan and contract describe the Celo commit only (original fields); verified and chains[] cover every chain.",
    onchainHash: onchain?.hash ?? null,
    match: matchOf(onchain),
    tx: onchain?.tx ?? null,
    celoscan: onchain?.celoscan ?? null,
    contract: COMMIT_CONTRACT,
    wallet: deps.wallet ?? SELLER_PAY_TO,
    how: "keccak256 of the RFC 8785 (JCS) canonical JSON (keys sorted by UTF-16 code units at every depth, no whitespace) of the snapshot file at snapshotUrl, compared with PredictionCommit.commits(sender, day) on Base first, then Celo. verified is true when any configured chain holds that hash.",
  };
}

let lastCommit: CommitResult | null = null;
export const lastCommitResult = () => lastCommit;
let lastByChain: { base?: CommitResult; celo?: CommitResult } = {};
let lastAt: { base?: string; celo?: string } = {};
let commitFlags: { celo: boolean; base: boolean } | null = null;

// An error message safe to show publicly: URLs cut to their host (an RPC URL
// can carry an API key in its path or query), long hex runs other than 32-byte
// hashes and addresses shortened, at most 200 characters.
export function publicError(message: unknown): string {
  return String(message ?? "")
    .replace(/https?:\/\/([^\s/?#"']+)[^\s"']*/gi, "https://$1/…")
    .replace(/0x[0-9a-fA-F]{65,}/g, (h) => `${h.slice(0, 10)}…`)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

// The commit job's latest result per chain, for GET /status (operators can
// see why a chain did not commit without reading the host's logs). Null when
// the job is off in this process.
export function commitJobStatus(): { enabled: { celo: boolean; base: boolean }; base: (CommitResult & { at: string }) | null; celo: (CommitResult & { at: string }) | null } | null {
  if (!commitFlags) return null;
  const view = (r: CommitResult | undefined, at: string | undefined) => (r ? { ...r, ...(r.error ? { error: publicError(r.error) } : {}), at: at ?? "" } : null);
  return { enabled: { ...commitFlags }, base: view(lastByChain.base, lastAt.base), celo: view(lastByChain.celo, lastAt.celo) };
}
// Test hook: set what commitJobStatus reports.
export function setCommitJobStateForTest(flags: { celo: boolean; base: boolean } | null, results: { base?: CommitResult; celo?: CommitResult } = {}, at = new Date(0).toISOString()) {
  commitFlags = flags;
  lastByChain = { ...results };
  lastAt = { ...(results.base ? { base: at } : {}), ...(results.celo ? { celo: at } : {}) };
}

// Idle only when every enabled chain has a terminal result for the day.
// A failed chain keeps the job ticking (with backoff) even when the other
// chain already committed, so its commit is retried the same day.
export function commitJobIdle(
  day: string,
  enabled: { celo: boolean; base: boolean },
  last: { base?: CommitResult; celo?: CommitResult },
): boolean {
  const terminal = (r?: CommitResult) => !!r && r.day === day && ((r.status !== "failed" && r.status !== "no-snapshot") || commitGaveUp(r, day));
  return (!enabled.base || terminal(last.base)) && (!enabled.celo || terminal(last.celo));
}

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
  const celoOn = process.env.COMMIT_ONCHAIN === "true";
  const baseOn = baseCommitEnabled();
  if (!celoOn && !baseOn) {
    console.log("onchain commit: off (COMMIT_ONCHAIN and COMMIT_ONCHAIN_BASE not true, or Base contract not configured)");
    return;
  }
  const session = IS_MAINNET ? loadAgentSession() : null;
  if (celoOn && !session) {
    console.log("onchain commit: Celo off (no session configured)");
    if (!baseOn) return;
  }
  commitFlags = { celo: celoOn && !!session, base: baseOn };
  const guard = createOverlapGuard();
  let failures = 0;
  const tick = async (): Promise<number> => {
    const day = await latestSnapshotDay();
    if (!day || commitJobIdle(day, { celo: celoOn, base: baseOn }, lastByChain)) {
      failures = 0;
      return commitBackoffMs(0);
    }
    const raw = await commitDayAllChains(day, session, { celo: celoOn && !commitGaveUp(lastByChain.celo, day), base: baseOn && !commitGaveUp(lastByChain.base, day) });
    const results = {
      ...(raw.base ? { base: annotateCommitFailure(raw.base, lastByChain.base, "base") } : {}),
      ...(raw.celo ? { celo: annotateCommitFailure(raw.celo, lastByChain.celo, "celo") } : {}),
    } as typeof raw;
    lastByChain = { ...lastByChain, ...Object.fromEntries(Object.entries(results).filter(([, r]) => r)) };
    const at = new Date().toISOString();
    if (results.base) lastAt.base = at;
    if (results.celo) lastAt.celo = at;
    lastCommit = results.celo ?? results.base!;
    for (const [chain, r] of [["base", results.base], ["celo", results.celo]] as const) {
      if (!r) continue;
      if (r.status === "committed") console.log(`onchain commit ${chain} ${day}: ${r.hash} tx ${r.tx}`);
      if (r.status === "failed") console.error(`onchain commit ${chain} ${day} failed: ${r.error}${r.code ? ` [${r.code}${r.retry === false ? ", not retried again today" : ""}]` : ""}`);
    }
    const anyFailed = [results.base, results.celo].some((r) => r?.status === "failed" && r.retry !== false);
    if (anyFailed) failures++;
    else failures = 0;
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
  console.log(`onchain commit: on (${[baseOn ? "Base" : null, celoOn ? "Celo" : null].filter(Boolean).join(" + ")}), commits the daily snapshot hash`);
  setTimeout(loop, 45_000).unref?.();
}
