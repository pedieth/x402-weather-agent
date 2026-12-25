// Base side of the agent's daily data purchase.
//
// The data seller (Chainstack Celo RPC on the buy gateway) sells the same
// product on Base under a Base-only alias: /chainstack-base/celo answers 402
// with one option, USDC on Base (eip155:8453), $0.01, paid to the same payTo as
// the Celo route. The Celo route itself accepts Celo tokens only.
//
// Why a separate signer: on Celo the agent wallet is an Altana smart account
// (EIP-7702 delegated), and the daily job pays with its scoped session key
// through ERC-1271. On Base the wallet has no code and the Altana relay does
// not serve Base mainnet, so a session-key signature cannot be valid there.
// An EIP-3009 authorization on Base must be a plain ECDSA signature of the
// paying account's own key. AGENT_BASE_BUYER_PRIVATE_KEY is therefore a
// dedicated low-balance Base buyer EOA (never the admin/agent-wallet key):
// whatever valid key the owner sets there is the buyer, funded with only a
// few dollars of Base USDC, and the limits below bound what it can spend.
// When it is unset, the key the Celo purchase already signs with
// (AGENT_SESSION_PRIVATE_KEY) is tried instead, but only if it derives to
// the agent wallet address; a scoped session key signing for some other
// address is never silently promoted to Base buyer, and Base stays off with
// the reason logged. The limits below are the same whichever key is used.
//
// Limits (code-enforced, there is no onchain session cap on Base):
// - asset pinned to Base USDC, payTo pinned to the seller's known address;
// - at most $0.01 per payment (stricter than the Celo path's $0.02 refusal);
// - the daily job makes at most one Base purchase per UTC day (and one on
//   Celo), checking Base (buyer and agent wallet) for a payment made today
//   before paying (scanning from the day's first block, found by timestamp),
//   and a durable record of the last paid UTC day (src/paid-guard.ts).
import { createPublicClient, http, parseAbiItem, erc20Abi, getAddress, toHex, type Address, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BASE_USDC, BASE_CHAIN_ID, SELLER_PAY_TO, BASE_BUILDER_CODE } from "./config.js";
import { BASE_LEDGER_RPC_URL, LOG_WINDOW } from "./base-ledger.js";

export const DATA_SELLER_BASE_URL = "https://gateway.usebuy.ai/chainstack-base/celo";
// Never pay more than this on Base (6-decimal USDC units): $0.01.
export const BASE_MAX_PRICE = 10_000n;
const BASE_NETWORK_NAMES = new Set(["base", "eip155:8453"]);

// The Base buyer key, or null with the reason Base buying is off.
// AGENT_BASE_BUYER_PRIVATE_KEY wins when set and may be any dedicated EOA
// (its address is the buyer; /ledger counts its purchases too). When it is
// unset the Celo buyer key (AGENT_SESSION_PRIVATE_KEY) is the fallback, used
// only if it derives to the agent wallet address. `source` names the env var
// whose key is used. The key is never logged.
export const BASE_BUYER_FALLBACK_ENV = "AGENT_SESSION_PRIVATE_KEY";
export function loadBaseBuyer(env: NodeJS.ProcessEnv = process.env, wallet: Address = SELLER_PAY_TO): { account: LocalAccount | null; reason?: string; source?: string } {
  if (env.AGENT_JOB_BASE === "off") return { account: null, reason: "AGENT_JOB_BASE=off" };
  const key = env.AGENT_BASE_BUYER_PRIVATE_KEY?.trim();
  if (!key) {
    const shared = env[BASE_BUYER_FALLBACK_ENV]?.trim();
    if (!shared) return { account: null, reason: `AGENT_BASE_BUYER_PRIVATE_KEY not set and no ${BASE_BUYER_FALLBACK_ENV} to fall back to` };
    if (!/^0x[0-9a-fA-F]{64}$/.test(shared)) return { account: null, reason: `AGENT_BASE_BUYER_PRIVATE_KEY not set; ${BASE_BUYER_FALLBACK_ENV} is not a 32-byte hex key` };
    let fallback: LocalAccount;
    try { fallback = privateKeyToAccount(shared as Hex); } catch { return { account: null, reason: `AGENT_BASE_BUYER_PRIVATE_KEY not set; ${BASE_BUYER_FALLBACK_ENV} is not a valid private key` }; }
    if (fallback.address.toLowerCase() !== wallet.toLowerCase()) {
      return { account: null, reason: `AGENT_BASE_BUYER_PRIVATE_KEY not set; the Celo buyer key ${BASE_BUYER_FALLBACK_ENV} signs for ${fallback.address}, not the agent wallet ${wallet}` };
    }
    return { account: fallback, source: BASE_BUYER_FALLBACK_ENV };
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return { account: null, reason: "AGENT_BASE_BUYER_PRIVATE_KEY is not a 32-byte hex key" };
  try {
    return { account: privateKeyToAccount(key as Hex), source: "AGENT_BASE_BUYER_PRIVATE_KEY" };
  } catch {
    // Static reason: a library error here can echo the key value into logs.
    return { account: null, reason: "AGENT_BASE_BUYER_PRIVATE_KEY is not a valid private key" };
  }
}

// An error from a purchase attempt. beforePayment is true when nothing signed
// was sent to the seller (nothing can have been paid).
export class BuyError extends Error {
  beforePayment: boolean;
  constructor(message: string, beforePayment: boolean) {
    super(message);
    this.beforePayment = beforePayment;
  }
}

// The Base option to pay from a 402 body: Base USDC to the pinned payTo, at
// most BASE_MAX_PRICE. Accepts the v1 body ("network":"base",
// maxAmountRequired) and v2 entries ("eip155:8453", amount).
export function selectBaseRequirement(body: any, payTo: Address): any | null {
  for (const o of Array.isArray(body?.accepts) ? body.accepts : []) {
    if (o?.scheme !== "exact" || !BASE_NETWORK_NAMES.has(String(o?.network))) continue;
    if (String(o?.asset).toLowerCase() !== BASE_USDC.toLowerCase()) continue;
    if (String(o?.payTo).toLowerCase() !== payTo.toLowerCase()) continue;
    const amount = BigInt(o.maxAmountRequired ?? o.amount ?? -1);
    if (amount <= 0n || amount > BASE_MAX_PRICE) continue;
    if (!o?.extra?.name || !o?.extra?.version) continue;
    return o;
  }
  return null;
}

// Signs the EIP-3009 authorization and returns the X-PAYMENT header, in the
// same envelope the Altana SDK sends on Celo (x402Version, scheme, network,
// accepted, resource, payload.{signature, authorization}).
export async function signBasePayment(
  account: LocalAccount,
  req: any,
  opts: { x402Version?: number; resource?: any; nowSec?: number; nonce?: Hex; builderCode?: string } = {},
): Promise<string> {
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const amount = BigInt(req.maxAmountRequired ?? req.amount);
  const validBefore = BigInt(now + (Number(req.maxTimeoutSeconds) > 0 ? Number(req.maxTimeoutSeconds) : 60));
  const nonce = opts.nonce ?? toHex(crypto.getRandomValues(new Uint8Array(32)));
  const authorization = { from: account.address, to: getAddress(req.payTo), value: amount, validAfter: 0n, validBefore, nonce };
  const signature = await account.signTypedData({
    domain: { name: req.extra.name, version: req.extra.version, chainId: BASE_CHAIN_ID, verifyingContract: BASE_USDC },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  const { x402Version: _v, resource: _r, mimeType: _m, ...accepted } = req;
  const payload = {
    x402Version: opts.x402Version ?? 1,
    scheme: req.scheme,
    network: req.network,
    accepted,
    ...(opts.resource ? { resource: opts.resource } : {}),
    payload: {
      signature,
      authorization: { ...authorization, value: amount.toString(), validAfter: "0", validBefore: validBefore.toString() },
    },
    // ERC-8021 attribution: the agent's Base Builder Code as the client
    // service code `s` (x402 builder-code extension). The seller's
    // facilitator submits the settlement tx, so the agent cannot append a
    // dataSuffix itself; a facilitator that supports the extension (CDP)
    // reads `s` on v1 and v2 payloads and encodes it in the suffix. Nothing
    // in the signed authorization changes.
    ...(opts.builderCode ? { extensions: { "builder-code": { info: { s: [opts.builderCode] } } } } : {}),
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

export interface BaseChain {
  head(): Promise<{ number: bigint; timestamp: bigint }>;
  // USDC transfers from -> to in the range (any method: a conservative check).
  transfers(from: Address, to: Address, fromBlock: bigint, toBlock: bigint): Promise<{ tx: Hex; block: bigint }[]>;
  blockTime(block: bigint): Promise<number>;
  usdcBalance(wallet: Address): Promise<bigint>;
}

export function rpcBaseChain(url = BASE_LEDGER_RPC_URL): BaseChain {
  const client = createPublicClient({ transport: http(url, { timeout: 10_000, retryCount: 2 }) });
  const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
  return {
    async head() {
      const b = await client.getBlock({ blockTag: "latest" });
      return { number: b.number as bigint, timestamp: b.timestamp };
    },
    async transfers(from, to, fromBlock, toBlock) {
      const logs = await client.getLogs({ address: BASE_USDC, event: TRANSFER, args: { from, to }, fromBlock, toBlock });
      return logs.map((l) => ({ tx: l.transactionHash!, block: l.blockNumber! }));
    },
    async blockTime(block) {
      return Number((await client.getBlock({ blockNumber: block })).timestamp);
    },
    usdcBalance: (wallet) => client.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
  };
}

// The first Base block of the UTC day that contains `head`, found by block
// timestamps (never by an assumed block time: Base went from 2 s to about
// 0.2 s blocks, and a fixed block-count lookback then covered only ~1.5 h of
// the day, so a restart paid the seller twice). The block rate measured over
// the last ~10k blocks gives a first guess, the guess is widened until it
// brackets the day start, then a binary search on timestamps finds the exact
// block: the returned block has timestamp >= day start and the one before it
// is earlier. Throws (never guesses) when the chain cannot be read or the
// search does not converge within `maxReads` block reads.
export async function utcDayStartBlock(
  chain: Pick<BaseChain, "blockTime">,
  head: { number: bigint; timestamp: bigint },
  opts: { maxReads?: number } = {},
): Promise<bigint> {
  const maxReads = opts.maxReads ?? 80;
  const dayStart = head.timestamp - (head.timestamp % 86400n);
  if (head.number === 0n) return 0n;
  let reads = 0;
  const cache = new Map<bigint, bigint>([[head.number, head.timestamp]]);
  const ts = async (b: bigint): Promise<bigint> => {
    const hit = cache.get(b);
    if (hit !== undefined) return hit;
    if (++reads > maxReads) throw new Error(`Base day-start search did not converge in ${maxReads} block reads`);
    const t = await chain.blockTime(b);
    if (!Number.isFinite(t) || t <= 0) throw new Error(`Base block ${b} has no valid timestamp`);
    const v = BigInt(Math.floor(t));
    cache.set(b, v);
    return v;
  };
  if (head.timestamp < dayStart) throw new Error("Base head timestamp before day start");
  // First guess from the measured block rate.
  const sampleBack = head.number < 10_000n ? head.number : 10_000n;
  const sampleTs = await ts(head.number - sampleBack);
  const span = head.timestamp - sampleTs;
  const secondsToday = head.timestamp - dayStart;
  let guessBack = span > 0n ? (secondsToday * sampleBack) / span : secondsToday;
  guessBack = guessBack + guessBack / 50n + 100n; // a little before the day start
  // lo: a block before the day start (or genesis); hi: a block at/after it.
  let lo = head.number > guessBack ? head.number - guessBack : 0n;
  let hi = head.number;
  let step = guessBack > 1000n ? guessBack / 10n : 1000n;
  while (lo > 0n && (await ts(lo)) >= dayStart) {
    hi = lo;
    lo = lo > step ? lo - step : 0n;
    step *= 2n;
  }
  if (lo === 0n && (await ts(0n)) >= dayStart) return 0n;
  // Invariant: ts(lo) < dayStart <= ts(hi).
  while (hi - lo > 1n) {
    const mid = lo + (hi - lo) / 2n;
    if ((await ts(mid)) >= dayStart) hi = mid;
    else lo = mid;
  }
  return hi;
}

// Was the data seller already paid on Base today (UTC)? Scans every block
// from the first block of the current UTC day (found by timestamp, see
// utcDayStartBlock) to the head for a USDC transfer wallet -> payTo.
// Throws when Base cannot be read or the day start cannot be found: the
// caller then fails the run without paying (never a blind payment) and
// retries later.
export async function paidTodayBase(wallet: Address, payTo: Address, chain: BaseChain = rpcBaseChain()): Promise<{ tx: string; block: number; at?: string } | null> {
  const head = await chain.head();
  const from = await utcDayStartBlock(chain, head);
  for (let end = head.number; end >= from; end -= LOG_WINDOW) {
    const start = end - LOG_WINDOW + 1n > from ? end - LOG_WINDOW + 1n : from;
    const found = await chain.transfers(wallet, payTo, start, end);
    if (found.length) {
      const l = found.reduce((a, b) => (b.block > a.block ? b : a));
      let at: string | undefined;
      try {
        at = new Date((await chain.blockTime(l.block)) * 1000).toISOString();
      } catch {}
      return { tx: l.tx, block: Number(l.block), at };
    }
    if (start === 0n) break;
  }
  return null;
}

// Buy the current Celo block number on Base. Every failure before the signed
// request is sent throws BuyError(beforePayment = true).
export async function buyBlockNumberBase(
  account: LocalAccount,
  payTo: Address,
  deps: { fetch?: typeof fetch; chain?: BaseChain; builderCode?: string | null } = {},
): Promise<{ tx?: string; result: any; text: string }> {
  const doFetch = deps.fetch ?? fetch;
  const chain = deps.chain ?? rpcBaseChain();
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "eth_blockNumber", params: [], id: 1 }),
  };
  let header: string;
  try {
    const challenge = await doFetch(DATA_SELLER_BASE_URL, { ...init, signal: AbortSignal.timeout(30_000) });
    if (challenge.status !== 402) throw new Error(`Base data seller answered ${challenge.status}, expected 402`);
    const body: any = await challenge.json();
    const req = selectBaseRequirement(body, payTo);
    if (!req) throw new Error("Base data seller offered no Base USDC option at or under $0.01");
    const amount = BigInt(req.maxAmountRequired ?? req.amount);
    const balance = await chain.usdcBalance(account.address);
    if (balance < amount) throw new Error(`Base USDC balance ${balance} below price ${amount}`);
    const resource = typeof req.resource === "string" ? { url: req.resource, ...(req.description ? { description: req.description } : {}), ...(req.mimeType ? { mimeType: req.mimeType } : {}) } : body?.resource;
    const builderCode = deps.builderCode === undefined ? BASE_BUILDER_CODE : deps.builderCode ?? undefined;
    header = await signBasePayment(account, req, { x402Version: Number(body?.x402Version) || 1, resource, builderCode });
  } catch (e: any) {
    throw new BuyError(String(e?.message ?? e), true);
  }
  const headers = new Headers(init.headers as Record<string, string>);
  headers.set("X-PAYMENT", header);
  headers.set("PAYMENT-SIGNATURE", header);
  let paid: Response;
  try {
    paid = await doFetch(DATA_SELLER_BASE_URL, { ...init, headers, signal: AbortSignal.timeout(60_000) });
  } catch (e: any) {
    throw new BuyError(`paid request on Base failed: ${String(e?.message ?? e)}`, false);
  }
  if (paid.status !== 200) throw new BuyError(`paid request on Base answered ${paid.status}`, false);
  const settlement = paid.headers.get("payment-response") ?? paid.headers.get("x-payment-response");
  let tx: string | undefined;
  try {
    tx = JSON.parse(Buffer.from(settlement ?? "", "base64").toString("utf8")).transaction;
  } catch {}
  const text = await paid.text().catch(() => "");
  let result: any = null;
  try {
    result = JSON.parse(text);
  } catch {}
  return { tx, result, text };
}
