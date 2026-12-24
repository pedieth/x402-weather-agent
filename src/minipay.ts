// MiniPay payments: a plain ERC-20 transfer instead of x402.
//
// MiniPay (Opera's stablecoin wallet on Celo) cannot sign typed data, so it
// cannot produce the EIP-3009 authorization x402 "exact" needs. The /minipay
// page instead sends $0.01 USDT or USDC to the agent wallet with a normal
// `transfer` call, then posts the transaction hash here. This module checks the
// transaction on Celo and allows one briefing per transaction.
//
// What a transaction must be to unlock a briefing:
//   - mined and successful
//   - a direct call to the USDC or USDT contract's transfer(to, amount)
//     (x402 settlements use transferWithAuthorization and are rejected, so a
//     paid x402 call cannot be replayed here for a second briefing)
//   - to = the agent wallet, amount >= $0.01, matched by a Transfer log
//   - mined within the last REDEEM_WINDOW_MS (30 minutes)
//   - not redeemed before
//
// Replay protection and its tradeoff: redeemed hashes live in a bounded
// in-memory map, because the Render free tier has no persistent disk. The age
// window is what makes that safe enough: a hash older than 30 minutes is
// refused no matter what, so the map only ever has to remember the last 30
// minutes. The one gap is a restart inside that window, after which a hash
// redeemed in the previous process could be redeemed once more. At $0.01 per
// briefing that is an accepted risk; a database would close it.
import { createPublicClient, decodeEventLog, decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, http, getAddress, type Address, type Hash } from "viem";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { RPC_URL, USDC, USDT, BRIEFING_PRICE, IS_MAINNET } from "./config.js";

export const REDEEM_WINDOW_MS = 30 * 60_000;
export const MAX_REDEEMED = 5000;

// The few chain reads the check needs. The hosted app uses viem against Forno;
// tests pass a fake.
export interface ChainReader {
  getTransaction(hash: Hash): Promise<{ to: Address | null; input: `0x${string}`; from: Address } | null>;
  getTransactionReceipt(hash: Hash): Promise<{ status: "success" | "reverted"; blockNumber: bigint; logs: { address: Address; topics: readonly `0x${string}`[]; data: `0x${string}` }[] } | null>;
  getBlockTimestamp(blockNumber: bigint): Promise<number>; // unix seconds
}

// No chain object: importing viem/chains loads every chain definition, and the
// generic formatter reads the fields used here (to, input, from, logs) from any
// Celo transaction type, fee-currency (CIP-64) ones included.
export function rpcChainReader(rpcUrl = RPC_URL): ChainReader {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 8000 }) });
  const notFound = (e: any) => /not be found|not found/i.test(String(e?.shortMessage ?? e?.message ?? "")) || e?.name === "TransactionNotFoundError" || e?.name === "TransactionReceiptNotFoundError";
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

export const BLOCKSCOUT_API_URL = IS_MAINNET ? "https://celo.blockscout.com/api/v2" : "https://celo-sepolia.blockscout.com/api/v2";

// Second source for the same reads. Forno has been seen answering "receipt not
// found" for a transaction it still returns (an 8-day-old one), so a null or an
// error from Forno is checked again against the Blockscout explorer API.
// Blockscout has no raw receipt logs endpoint that answers quickly, so the
// receipt's logs are rebuilt from its decoded ERC-20 token transfers: same
// token address, Transfer topics and value, which is all the check reads.
export function blockscoutChainReader(base = BLOCKSCOUT_API_URL, fetchImpl: typeof fetch = fetch): ChainReader {
  async function get(path: string): Promise<any | null> {
    const res = await fetchImpl(`${base}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`blockscout ${res.status}`);
    return res.json();
  }
  // A pending or unknown transaction has no block yet: treat it as not found.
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
// primary's error is thrown, which the caller turns into a 503. If the primary
// answered "not found" and the fallback could not be reached (Blockscout sits
// behind a Cloudflare bot check that answers 403 to some datacenter IPs), the
// primary's "not found" stands: a clean 404 the payer can retry, not a 503.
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

// What the app uses: Forno, then Blockscout.
export function viemChainReader(): ChainReader {
  return withFallback(rpcChainReader(), blockscoutChainReader());
}

export type RedeemResult =
  | { ok: true; token: "USDC" | "USDT"; amount: bigint; payer: Address }
  | { ok: false; status: 400 | 402 | 404 | 409 | 410 | 503; error: string };

const TOKENS: Record<string, "USDC" | "USDT"> = { [USDC.toLowerCase()]: "USDC", [USDT.toLowerCase()]: "USDT" };
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

// One briefing per transaction. claim() is synchronous so two requests for the
// same hash cannot both pass while the first is still reading the chain.
// Optional persistence: with `file` set, the claimed hashes are written to
// that JSON file on every change (atomic rename) and read back on start, so a
// process restart inside the 30-minute window cannot re-open a redeemed
// payment. On Render's free tier the disk survives a process restart but not a
// redeploy or a spin-down to a new instance, so this narrows the gap described
// above; it does not close it. A file that cannot be read or written is
// ignored (memory only), never fatal.
export class RedeemedStore {
  private seen = new Map<string, number>(); // hash -> time claimed (ms)
  constructor(private windowMs = REDEEM_WINDOW_MS, private max = MAX_REDEEMED, private now = () => Date.now(), private file?: string) {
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
    // Entries older than twice the window can never matter: their transactions
    // are refused by age anyway. Map keeps insertion order, oldest first.
    const cutoff = this.now() - 2 * this.windowMs;
    for (const [k, t] of this.seen) {
      if (t >= cutoff) break;
      this.seen.delete(k);
    }
  }
}

// Check a transaction hash. Does not claim it; the caller claims first and
// releases on failure, so a rejected or failed attempt can be retried.
export async function verifyMiniPayPayment(
  hash: string,
  opts: { payTo: Address; chain: ChainReader; now?: () => number; windowMs?: number },
): Promise<RedeemResult> {
  if (!TX_HASH.test(hash)) return { ok: false, status: 400, error: "tx must be a 0x-prefixed 32-byte transaction hash" };
  const now = opts.now ?? Date.now;
  const windowMs = opts.windowMs ?? REDEEM_WINDOW_MS;
  const payTo = getAddress(opts.payTo).toLowerCase();
  const price = BigInt(BRIEFING_PRICE);
  let receipt, tx;
  try {
    [receipt, tx] = await Promise.all([opts.chain.getTransactionReceipt(hash as Hash), opts.chain.getTransaction(hash as Hash)]);
  } catch {
    return { ok: false, status: 503, error: "could not read Celo right now, try again shortly" };
  }
  if (!receipt || !tx) return { ok: false, status: 404, error: "transaction not found on Celo (not mined yet, or not a Celo transaction)" };
  if (receipt.status !== "success") return { ok: false, status: 402, error: "transaction failed onchain" };

  const token = TOKENS[String(tx.to ?? "").toLowerCase()];
  if (!token) return { ok: false, status: 402, error: "not a USDC or USDT transfer" };
  let to: string, amount: bigint;
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data: tx.input });
    if (call.functionName !== "transfer") return { ok: false, status: 402, error: "not a direct transfer (x402 payments are redeemed at /briefing)" };
    [to, amount] = [String(call.args[0]).toLowerCase(), call.args[1] as bigint];
  } catch {
    return { ok: false, status: 402, error: "not a direct transfer" };
  }
  if (to !== payTo) return { ok: false, status: 402, error: "payment did not go to the agent wallet" };
  if (amount < price) return { ok: false, status: 402, error: "amount is below $0.01" };

  // The call data says what was asked; the Transfer log says what happened.
  const logged = receipt.logs.some((log) => {
    if (log.address.toLowerCase() !== String(tx.to).toLowerCase()) return false;
    try {
      const ev = decodeEventLog({ abi: erc20Abi, topics: log.topics as any, data: log.data });
      return ev.eventName === "Transfer" && String(ev.args.to).toLowerCase() === payTo && (ev.args.value as bigint) >= price;
    } catch {
      return false;
    }
  });
  if (!logged) return { ok: false, status: 402, error: "no matching Transfer event to the agent wallet" };

  let ts: number;
  try {
    ts = await opts.chain.getBlockTimestamp(receipt.blockNumber);
  } catch {
    return { ok: false, status: 503, error: "could not read Celo right now, try again shortly" };
  }
  if (now() - ts * 1000 > windowMs) return { ok: false, status: 410, error: `payment is older than ${Math.round(windowMs / 60_000)} minutes` };

  return { ok: true, token, amount, payer: getAddress(tx.from) };
}
