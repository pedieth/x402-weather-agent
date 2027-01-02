// MiniPay fallback: accept a plain ERC-20 transfer instead of x402.
//
// MiniPay (Opera's stablecoin wallet on Celo) cannot sign typed data, so it
// cannot produce the EIP-3009 authorization x402 "exact" needs. A page sends
// the price to the agent wallet with a normal transfer() call and posts the
// transaction hash; the server checks it on-chain and unlocks one answer.
//
// A transaction unlocks one answer when it is:
//   - mined and successful
//   - a direct call to an accepted token's transfer(to, amount) (x402
//     settlements use transferWithAuthorization and are rejected, so a paid
//     x402 call cannot be replayed here)
//   - to = payTo, amount >= price, matched by a Transfer log
//   - mined within the last `windowMs`
//   - not redeemed before (RedeemedStore; claim before checking, release on failure)
import { createPublicClient, decodeEventLog, decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, http, getAddress, type Address, type Hash } from "viem";
import { readFileSync, writeFileSync, renameSync } from "node:fs";

export const DEFAULT_REDEEM_WINDOW_MS = 30 * 60_000;
export const DEFAULT_MAX_REDEEMED = 5000;

export interface ChainReader {
  getTransaction(hash: Hash): Promise<{ to: Address | null; input: `0x${string}`; from: Address } | null>;
  getTransactionReceipt(hash: Hash): Promise<{ status: "success" | "reverted"; blockNumber: bigint; logs: { address: Address; topics: readonly `0x${string}`[]; data: `0x${string}` }[] } | null>;
  getBlockTimestamp(blockNumber: bigint): Promise<number>; // unix seconds
}

const notFound = (e: any) => /not be found|not found/i.test(String(e?.shortMessage ?? e?.message ?? "")) || e?.name === "TransactionNotFoundError" || e?.name === "TransactionReceiptNotFoundError";

// viem over JSON-RPC. No chain object: the generic formatter reads the fields
// used here from any Celo transaction type, fee-currency (CIP-64) included.
export function rpcChainReader(rpcUrl: string): ChainReader {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 8000 }) });
  return {
    async getTransaction(hash) {
      try {
        return (await client.getTransaction({ hash })) as any;
      } catch (e) {
        if (notFound(e)) return null;
        throw e;
      }
    },
    async getTransactionReceipt(hash) {
      try {
        return (await client.getTransactionReceipt({ hash })) as any;
      } catch (e) {
        if (notFound(e)) return null;
        throw e;
      }
    },
    async getBlockTimestamp(blockNumber) {
      return Number((await client.getBlock({ blockNumber })).timestamp);
    },
  };
}

// The same reads from a Blockscout API v2. Receipt logs are rebuilt from the
// decoded token transfers (token address, Transfer topics and value).
export function blockscoutChainReader(base: string, fetchImpl: typeof fetch = fetch): ChainReader {
  async function get(path: string): Promise<any | null> {
    const res = await fetchImpl(`${base}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`blockscout ${res.status}`);
    return res.json();
  }
  const mined = (t: any) => t && t.block_number != null && t.block_number !== "";
  return {
    async getTransaction(hash) {
      const t = await get(`/transactions/${hash}`);
      if (!mined(t) || !t.from?.hash || typeof t.raw_input !== "string") return null;
      return { to: t.to?.hash ? getAddress(t.to.hash) : null, input: t.raw_input as `0x${string}`, from: getAddress(t.from.hash) };
    },
    async getTransactionReceipt(hash) {
      const t = await get(`/transactions/${hash}`);
      if (!mined(t)) return null;
      const status = t.result === "success" && t.status === "ok" ? "success" : "reverted";
      const transfers = status === "success" ? ((await get(`/transactions/${hash}/token-transfers`))?.items ?? []) : [];
      const logs = transfers
        .filter((it: any) => it?.token?.address_hash && it?.from?.hash && it?.to?.hash && /^\d+$/.test(String(it?.total?.value ?? "")))
        .map((it: any) => ({
          address: getAddress(it.token.address_hash),
          topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: getAddress(it.from.hash), to: getAddress(it.to.hash) } }),
          data: encodeAbiParameters([{ type: "uint256" }], [BigInt(it.total.value)]),
        }));
      return { status, blockNumber: BigInt(t.block_number), logs };
    },
    async getBlockTimestamp(blockNumber) {
      const b = await get(`/blocks/${blockNumber}`);
      const ms = Date.parse(String(b?.timestamp ?? ""));
      if (!Number.isFinite(ms)) throw new Error("blockscout: block not found");
      return Math.floor(ms / 1000);
    },
  };
}

// Primary first; on a null or an error, the fallback. If both error, the
// primary's error is thrown. If the primary said "not found" and the fallback
// could not be reached, "not found" stands.
export function withFallback(primary: ChainReader, fallback: ChainReader): ChainReader {
  async function either<T>(a: () => Promise<T | null>, b: () => Promise<T | null>): Promise<T | null> {
    let first: unknown;
    try {
      const r = await a();
      if (r != null) return r;
    } catch (e) {
      first = e;
    }
    try {
      const r = await b();
      if (r != null || first === undefined) return r;
    } catch {
      if (first === undefined) return null;
    }
    throw first;
  }
  return {
    getTransaction: (h) => either(() => primary.getTransaction(h), () => fallback.getTransaction(h)),
    getTransactionReceipt: (h) => either(() => primary.getTransactionReceipt(h), () => fallback.getTransactionReceipt(h)),
    getBlockTimestamp: async (n) => (await either(() => primary.getBlockTimestamp(n), () => fallback.getBlockTimestamp(n))) as number,
  };
}

export type PlainTransferResult<T extends string = string> =
  | { ok: true; token: T; amount: bigint; payer: Address }
  | { ok: false; status: 400 | 402 | 404 | 409 | 410 | 503; error: string };

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

export interface VerifyPlainTransferOptions<T extends string> {
  payTo: Address;
  // Token contract -> symbol.
  tokens: Record<string, T>;
  price: bigint;
  chain: ChainReader;
  now?: () => number;
  windowMs?: number;
  chainName?: string; // "Celo"
  priceLabel?: string; // "$0.01"
  tokensLabel?: string; // "USDC or USDT"
  redeemHint?: string; // where x402 payments go instead
}

// Checks a transaction hash. Does not claim it.
export async function verifyPlainTransfer<T extends string>(hash: string, o: VerifyPlainTransferOptions<T>): Promise<PlainTransferResult<T>> {
  const chainName = o.chainName ?? "Celo";
  if (!TX_HASH.test(hash)) return { ok: false, status: 400, error: "tx must be a 0x-prefixed 32-byte transaction hash" };
  const now = o.now ?? Date.now;
  const windowMs = o.windowMs ?? DEFAULT_REDEEM_WINDOW_MS;
  const payTo = getAddress(o.payTo).toLowerCase();
  const tokens = Object.fromEntries(Object.entries(o.tokens).map(([k, v]) => [k.toLowerCase(), v])) as Record<string, T>;
  let receipt, tx;
  try {
    [receipt, tx] = await Promise.all([o.chain.getTransactionReceipt(hash as Hash), o.chain.getTransaction(hash as Hash)]);
  } catch {
    return { ok: false, status: 503, error: `could not read ${chainName} right now, try again shortly` };
  }
  if (!receipt || !tx) return { ok: false, status: 404, error: `transaction not found on ${chainName} (not mined yet, or not a ${chainName} transaction)` };
  if (receipt.status !== "success") return { ok: false, status: 402, error: "transaction failed onchain" };

  const token = tokens[String(tx.to ?? "").toLowerCase()];
  if (!token) return { ok: false, status: 402, error: `not a ${o.tokensLabel ?? [...new Set(Object.values(tokens))].join(" or ")} transfer` };
  let to: string, amount: bigint;
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data: tx.input });
    if (call.functionName !== "transfer") return { ok: false, status: 402, error: `not a direct transfer${o.redeemHint ? ` (${o.redeemHint})` : ""}` };
    [to, amount] = [String(call.args[0]).toLowerCase(), call.args[1] as bigint];
  } catch {
    return { ok: false, status: 402, error: "not a direct transfer" };
  }
  if (to !== payTo) return { ok: false, status: 402, error: "payment did not go to the agent wallet" };
  if (amount < o.price) return { ok: false, status: 402, error: `amount is below ${o.priceLabel ?? `${o.price} base units`}` };

  const logged = receipt.logs.some((log) => {
    if (log.address.toLowerCase() !== String(tx.to).toLowerCase()) return false;
    try {
      const ev = decodeEventLog({ abi: erc20Abi, topics: log.topics as any, data: log.data });
      return ev.eventName === "Transfer" && String(ev.args.to).toLowerCase() === payTo && (ev.args.value as bigint) >= o.price;
    } catch {
      return false;
    }
  });
  if (!logged) return { ok: false, status: 402, error: "no matching Transfer event to the agent wallet" };

  let ts: number;
  try {
    ts = await o.chain.getBlockTimestamp(receipt.blockNumber);
  } catch {
    return { ok: false, status: 503, error: `could not read ${chainName} right now, try again shortly` };
  }
  if (now() - ts * 1000 > windowMs) return { ok: false, status: 410, error: `payment is older than ${Math.round(windowMs / 60_000)} minutes` };
  return { ok: true, token, amount, payer: getAddress(tx.from) };
}

// One answer per transaction. claim() is synchronous so two requests for the
// same hash cannot both pass while the first is still reading the chain.
// With `file` set, claimed hashes are written there (atomic rename) and read
// back on start, so a restart inside the window cannot re-open a payment.
export class RedeemedStore {
  private seen = new Map<string, number>();
  constructor(private windowMs = DEFAULT_REDEEM_WINDOW_MS, private max = DEFAULT_MAX_REDEEMED, private now = () => Date.now(), private file?: string) {
    if (file) {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8"));
        const cutoff = this.now() - 2 * this.windowMs;
        for (const [k, t] of Object.entries(saved?.claimed ?? {}).sort((a: any, b: any) => a[1] - b[1])) if (typeof t === "number" && t >= cutoff && /^0x[0-9a-f]{64}$/.test(k)) this.seen.set(k, t);
      } catch {
        // no file yet, or unreadable: start empty
      }
    }
  }
  private persist() {
    if (!this.file) return;
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ claimed: Object.fromEntries(this.seen) }), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      // disk unavailable: keep serving from memory
    }
  }
  has(hash: string) {
    return this.seen.has(hash.toLowerCase());
  }
  claim(hash: string): boolean {
    this.prune();
    const key = hash.toLowerCase();
    if (this.seen.has(key)) return false;
    this.seen.set(key, this.now());
    while (this.seen.size > this.max) this.seen.delete(this.seen.keys().next().value as string);
    this.persist();
    return true;
  }
  release(hash: string) {
    if (this.seen.delete(hash.toLowerCase())) this.persist();
  }
  get size() {
    return this.seen.size;
  }
  private prune() {
    const cutoff = this.now() - 2 * this.windowMs;
    for (const [k, t] of this.seen) {
      if (t >= cutoff) break;
      this.seen.delete(k);
    }
  }
}
