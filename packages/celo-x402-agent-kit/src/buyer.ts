// Buy one x402 resource from a capped session-key wallet, then check what
// came back.
//
// Flow: request without payment -> expect 402 -> keep only the allowed assets
// -> pick a requirement -> refuse above `maxAmount` and above the code-level
// daily budget -> sign with the session key -> repeat the request with the
// payment -> read the settlement transaction -> run the delivery check.
//
// Errors before anything signed leaves the process are BuyError with
// `beforeSigning: true` (safe to retry); after that, `beforeSigning: false`
// (the seller may have settled, so the caller must check the chain before
// paying again).
import type { Address } from "viem";
import type { SessionLike, DailyBudget } from "./session-wallet.js";
import type { DeliveryCheck } from "./delivery.js";

export class BuyError extends Error {
  constructor(message: string, readonly beforeSigning: boolean) {
    super(message);
    this.name = "BuyError";
  }
}

export interface X402Option {
  scheme?: string;
  network?: string;
  asset?: string;
  amount?: string;
  maxAmountRequired?: string;
  payTo?: string;
  [k: string]: unknown;
}

export interface PayX402Options {
  session: SessionLike;
  url: string;
  init?: RequestInit;
  // Only these assets may be paid (lowercase compare). Default: any offered.
  assets?: Address[];
  // Refuse a price above this, in base units.
  maxAmount: bigint;
  budget?: DailyBudget;
  preferRail?: "eip3009" | "permit2";
  // Words used in error messages, e.g. { seller: "data seller", asset: "USDT", max: "$0.02" }.
  labels?: { seller?: string; asset?: string; max?: string };
  timeouts?: { challengeMs?: number; paidMs?: number };
  check?: (body: unknown) => DeliveryCheck | Promise<DeliveryCheck>;
  fetch?: typeof fetch;
  // Defaults to Altana's selectX402Requirement / signX402Payment / normalizeResource.
  sdk?: {
    select: (options: any[], opts?: any) => any;
    sign: (session: any, req: any) => Promise<{ header: string }>;
    normalizeResource?: (resource: unknown, fallbackUrl?: string) => unknown;
  };
}

export interface PayX402Result {
  status: number;
  tx?: string;
  amount: bigint;
  asset: string;
  body: unknown; // parsed JSON, or null
  text: string;
  delivery?: DeliveryCheck;
}

async function altana() {
  const m: any = await import("@altananetwork/sdk");
  return { select: m.selectX402Requirement, sign: m.signX402Payment, normalizeResource: m.normalizeResource };
}

// x402 v2 servers may put the PaymentRequired in a base64 header instead of
// the body. Returns { accepts, resource, x402Version, mimeType } or null.
export function readPaymentRequired(body: any, header: string | null): any | null {
  if (body && Array.isArray(body.accepts)) return body;
  if (!header) return null;
  try {
    const pr = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    return pr && Array.isArray(pr.accepts) ? pr : null;
  } catch {
    return null;
  }
}

export function settlementTx(res: Response): string | undefined {
  const h = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
  if (!h) return undefined;
  try {
    const v = JSON.parse(Buffer.from(h, "base64").toString("utf8"));
    return typeof v?.transaction === "string" ? v.transaction : undefined;
  } catch {
    return undefined;
  }
}

export async function payX402(o: PayX402Options): Promise<PayX402Result> {
  const f = o.fetch ?? fetch;
  const seller = o.labels?.seller ?? "seller";
  const init = o.init ?? {};
  let header: string;
  let amount = 0n;
  let asset = "";
  let reserved = false;
  try {
    const sdk = o.sdk ?? (await altana());
    const challenge = await f(o.url, { ...init, signal: AbortSignal.timeout(o.timeouts?.challengeMs ?? 30_000) });
    if (challenge.status !== 402) throw new Error(`${seller} answered ${challenge.status}, expected 402`);
    const body: any = await challenge.json().catch(() => null);
    const pr = readPaymentRequired(body, challenge.headers.get("payment-required"));
    if (!pr) throw new Error(`${seller} sent no x402 payment requirements`);
    const resource = sdk.normalizeResource ? sdk.normalizeResource(pr.resource, o.url) : pr.resource;
    const allowed = o.assets?.map((a) => a.toLowerCase());
    const options = (pr.accepts as X402Option[])
      .filter((opt) => !allowed || allowed.includes(String(opt.asset).toLowerCase()))
      .map((opt) => ({
        x402Version: (opt as any).x402Version ?? pr.x402Version,
        ...(resource ? { resource } : {}),
        ...(typeof pr.mimeType === "string" ? { mimeType: pr.mimeType } : {}),
        ...opt,
      }));
    const req = sdk.select(options, { preferRail: o.preferRail ?? "eip3009" });
    if (!req) throw new Error(`${seller} offered no ${o.labels?.asset ?? "allowed"} option`);
    amount = BigInt(req.maxAmountRequired ?? req.amount ?? 0);
    asset = String(req.asset ?? "");
    if (amount > o.maxAmount) throw new Error(`${seller} price above ${o.labels?.max ?? `${o.maxAmount} base units`}, refusing`);
    if (o.budget) {
      if (!o.budget.reserve(asset, amount)) throw new Error(`daily budget for ${asset} would be exceeded, refusing`);
      reserved = true;
    }
    ({ header } = await sdk.sign(o.session, req));
  } catch (e: any) {
    if (reserved) o.budget!.release(asset, amount);
    throw new BuyError(String(e?.message ?? e), true);
  }
  const headers = new Headers(init.headers as HeadersInit | undefined);
  headers.set("X-PAYMENT", header); // x402 v1
  headers.set("PAYMENT-SIGNATURE", header); // x402 v2
  let paid: Response;
  try {
    paid = await f(o.url, { ...init, headers, signal: AbortSignal.timeout(o.timeouts?.paidMs ?? 60_000) });
  } catch (e: any) {
    throw new BuyError(String(e?.message ?? e), false);
  }
  if (paid.status !== 200) throw new BuyError(`paid request answered ${paid.status}`, false);
  const tx = settlementTx(paid);
  const text = await paid.text().catch(() => "");
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {}
  let delivery: DeliveryCheck | undefined;
  if (o.check) {
    try {
      delivery = await o.check(body);
    } catch {
      delivery = { status: "unchecked", reason: "delivery check could not run", checkedAt: new Date().toISOString() };
    }
  }
  return { status: paid.status, tx, amount, asset, body, text, ...(delivery ? { delivery } : {}) };
}
