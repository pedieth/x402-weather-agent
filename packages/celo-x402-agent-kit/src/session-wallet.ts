// Capped session-key buyer wallet.
//
// The agent never holds its owner's key. The owner grants a session key on a
// smart wallet (Altana, EIP-7702 delegated account) with:
//   - an allowlist of contracts the key may call (the stablecoins, plus any
//     extra targets such as the ERC-8004 registry), and
//   - a daily spend cap per token and for gas, enforced on-chain by the account.
// The server only needs the session private key and the expiry; the rest of
// the session (wallet address, public key, permissions) has no secret in it.
//
// The permissions rebuilt here must match the on-chain grant exactly, so the
// same `sessionPermissions()` output is used to grant and to load.
import { formatUnits, type Address } from "viem";

export interface SpendCap {
  // Token contract; omit for the native token (gas).
  token?: Address;
  symbol: string;
  decimals: number;
  // Cap per UTC day, in base units.
  perDay: bigint;
  // Label for status output, default `symbol` (`${symbol} (gas)` for native).
  label?: string;
}

export type CallTarget = { to: Address } | { signature: string } | { to: Address; signature: string };

export interface SessionPermissionsLike {
  calls: CallTarget[];
  spend: { token?: Address; limit: bigint; period: "day" }[];
}

// Call allowlist + daily caps in the shape Altana's grantSession expects.
// Every capped token is also an allowed call target.
export function sessionPermissions(opts: { caps: SpendCap[]; extraCalls?: CallTarget[]; trailingCalls?: CallTarget[] }): SessionPermissionsLike {
  const tokenCalls = opts.caps.filter((c) => c.token).map((c) => ({ to: c.token! }));
  return {
    calls: [...(opts.extraCalls ?? []), ...tokenCalls, ...(opts.trailingCalls ?? [])],
    spend: opts.caps.map((c) => ({ ...(c.token ? { token: c.token } : {}), limit: c.perDay, period: "day" as const })),
  };
}

export interface SessionInfo {
  expiry: number; // unix seconds
  expiresAt: string; // ISO 8601 UTC
  expired: boolean;
  hoursLeft: number; // 0 once expired
  warning?: string;
  caps: { asset: string; perDay: string }[];
}

export const DEFAULT_WARN_HOURS = 72;

export interface SessionMessages {
  expired(expiresAt: string): string;
  expiring(hoursLeft: number, expiresAt: string): string;
}

export const DEFAULT_SESSION_MESSAGES: SessionMessages = {
  expired: (at) => `Session key expired at ${at}. Purchases are paused until the owner renews the grant.`,
  expiring: (h, at) => `Session key expires in ${h} hours (${at}). Renew the grant to keep purchases running.`,
};

export function formatCap(c: SpendCap): { asset: string; perDay: string } {
  const raw = formatUnits(c.perDay, c.decimals);
  const perDay = c.decimals <= 6 ? Number(raw).toFixed(2) : raw;
  return { asset: c.label ?? (c.token ? c.symbol : `${c.symbol} (gas)`), perDay };
}

// Expiry and caps for a status page. Never throws.
export function sessionInfo(
  expiry: number,
  caps: SpendCap[],
  opts: { now?: number; warnHours?: number; messages?: SessionMessages } = {},
): SessionInfo {
  const now = opts.now ?? Date.now();
  const warnHours = opts.warnHours ?? DEFAULT_WARN_HOURS;
  const msg = opts.messages ?? DEFAULT_SESSION_MESSAGES;
  const expiresAt = new Date(expiry * 1000).toISOString();
  const expired = expiry * 1000 <= now;
  const hoursLeft = expired ? 0 : Math.floor((expiry * 1000 - now) / 360_000) / 10;
  const warning = expired ? msg.expired(expiresAt) : hoursLeft < warnHours ? msg.expiring(hoursLeft, expiresAt) : undefined;
  return { expiry, expiresAt, expired, hoursLeft, ...(warning ? { warning } : {}), caps: caps.map(formatCap) };
}

// The pieces of an Altana session. Typed structurally so the kit does not
// force a specific SDK version on callers.
export interface SessionLike {
  walletAddress: Address;
  signer: any;
  publicKey: `0x${string}`;
  permissions: any;
  expiry: number;
}

export interface LoadSessionOptions {
  privateKey: string | undefined;
  expiry: string | number | undefined;
  walletAddress: Address;
  permissions: SessionPermissionsLike;
  // Altana's signerFromPrivateKey (injected so tests and other SDKs can swap it).
  signerFromPrivateKey: (key: `0x${string}`) => { publicKey: `0x${string}` } & Record<string, any>;
}

// Rebuilds the session from two environment values. Returns null when either
// is missing or malformed: selling keeps working, only buying is off.
export function loadSession(opts: LoadSessionOptions): SessionLike | null {
  const key = typeof opts.privateKey === "string" ? opts.privateKey.trim() : "";
  const expiry = Number(opts.expiry);
  if (!/^0x[0-9a-fA-F]{64}$/.test(key) || !Number.isFinite(expiry) || expiry <= 0) return null;
  const signer = opts.signerFromPrivateKey(key as `0x${string}`);
  return { walletAddress: opts.walletAddress, signer, publicKey: signer.publicKey, permissions: opts.permissions, expiry };
}

// A second, code-level cap next to the on-chain one: per UTC day and per
// asset, in memory. It exists so a bug in the caller (a retry loop, a bad
// price) stops before it signs, instead of only at the on-chain limit.
export class DailyBudget {
  private day = "";
  private spent = new Map<string, bigint>();
  constructor(private readonly caps: Record<string, bigint>, private readonly now: () => number = Date.now) {}
  private roll() {
    const d = new Date(this.now()).toISOString().slice(0, 10);
    if (d !== this.day) {
      this.day = d;
      this.spent.clear();
    }
  }
  remaining(asset: string): bigint {
    this.roll();
    const cap = this.caps[asset.toLowerCase()] ?? this.caps[asset] ?? 0n;
    const used = this.spent.get(asset.toLowerCase()) ?? 0n;
    return cap > used ? cap - used : 0n;
  }
  // Reserves `amount`; false (and nothing reserved) when it would go over.
  reserve(asset: string, amount: bigint): boolean {
    if (amount > this.remaining(asset)) return false;
    const k = asset.toLowerCase();
    this.spent.set(k, (this.spent.get(k) ?? 0n) + amount);
    return true;
  }
  // Gives a reservation back (nothing signed left the process).
  release(asset: string, amount: bigint) {
    this.roll();
    const k = asset.toLowerCase();
    const used = this.spent.get(k) ?? 0n;
    this.spent.set(k, used > amount ? used - amount : 0n);
  }
}
