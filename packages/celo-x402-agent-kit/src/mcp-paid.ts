// Paid MCP tools over x402.
//
// A call without a payment answers a tool result with isError and the x402
// PaymentRequired object in structuredContent (and as JSON text). An x402 MCP
// client signs a payment and repeats the call with it in
// params._meta["x402/payment"]; the wrapper verifies it with the facilitator,
// runs the tool and settles only when the tool succeeded. A failed tool is not
// charged.
//
// Optional free tier: a call without a payment is answered free while the
// caller has free calls left today (per client, per UTC day, shared by every
// tool given the same FreeQuota).
import { createHash, randomBytes } from "node:crypto";

export const MCP_PAYMENT_META_KEY = "x402/payment";

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean; structuredContent?: unknown; _meta?: Record<string, unknown> };

export const textResult = (value: unknown, isError = false): ToolResult => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
});

export interface PaymentRequirementsLike {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

// One "exact" requirement per token, for an MCP tool or any x402 resource.
export function toolRequirements(opts: { network: string; payTo: string; amount: string | bigint; tokens: { address: string; eip712: { name: string; version: string } }[]; maxTimeoutSeconds?: number }): PaymentRequirementsLike[] {
  return opts.tokens.map((t) => ({
    scheme: "exact",
    network: opts.network,
    amount: String(opts.amount),
    asset: t.address,
    payTo: opts.payTo,
    maxTimeoutSeconds: opts.maxTimeoutSeconds ?? 300,
    extra: { ...t.eip712 },
  }));
}

// A PaymentRequired object (x402 v2) for a tool, and the tool result that
// carries it. Use these when serving MCP without @x402/mcp.
export function paymentRequired(opts: { resourceUrl: string; description: string; accepts: PaymentRequirementsLike[]; error?: string; mimeType?: string }) {
  return {
    x402Version: 2,
    error: opts.error ?? "Payment required",
    resource: { url: opts.resourceUrl, description: opts.description, mimeType: opts.mimeType ?? "application/json" },
    accepts: opts.accepts,
  };
}

export function paymentRequiredResult(pr: ReturnType<typeof paymentRequired>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(pr) }], isError: true, structuredContent: pr };
}

export const toolResourceUrl = (name: string) => `mcp://tool/${name}`;

// Free calls per client per UTC day. Client ids are kept only as salted
// hashes, in memory, for the current day.
export class FreeQuota {
  private day = "";
  private used = new Map<string, number>();
  private readonly salt = randomBytes(16).toString("hex");
  constructor(readonly limit: number, private readonly now: () => number = Date.now) {}
  private key(client: string) {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.used.clear();
    }
    return createHash("sha256").update(`${this.salt}|${client}`).digest("hex").slice(0, 32);
  }
  resetsAt(): string {
    const d = new Date(this.now());
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
  }
  // Takes one free call; ok false when the client has none left today.
  // `limit` overrides the default for this caller (e.g. a higher quota for a
  // verified agent).
  take(client: string, limit: number = this.limit): { ok: boolean; remaining: number } {
    if (limit <= 0) return { ok: false, remaining: 0 };
    const k = this.key(client);
    const n = this.used.get(k) ?? 0;
    if (n >= limit) return { ok: false, remaining: 0 };
    if (this.used.size > 200000) this.used.clear();
    this.used.set(k, n + 1);
    return { ok: true, remaining: limit - n - 1 };
  }
  refund(client: string) {
    const k = this.key(client);
    const n = this.used.get(k) ?? 0;
    if (n > 0) this.used.set(k, n - 1);
  }
}

export interface PaidToolOptions<A> {
  // An x402ResourceServer from @x402/core (or @x402/hono), registered for the network.
  server: any;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  accepts: PaymentRequirementsLike[];
  run: (args: A) => Promise<unknown>;
  // Return a message to reject bad input before any payment is asked for.
  validate?: (args: any) => string | null;
  freeQuota?: FreeQuota;
  resource?: { serviceName?: string; tags?: string[]; iconUrl?: string };
  extensions?: Record<string, unknown>;
  // @x402/mcp createPaymentWrapper / createToolResourceUrl (injected for tests).
  wrapper?: { createPaymentWrapper: (server: any, cfg: any) => (handler: any) => any; createToolResourceUrl?: (name: string) => string };
}

export interface PaidToolCallContext {
  client?: string;
  // Free calls for this caller today (overrides the quota's default).
  freeLimit?: number;
}

export function createPaidTool<A = any>(o: PaidToolOptions<A>) {
  let wrapped: ((args: any, extra: any) => Promise<ToolResult>) | null = null;
  let init: Promise<void> | null = null;
  async function paid() {
    if (wrapped) return wrapped;
    const w = o.wrapper ?? ((await import("@x402/mcp")) as any);
    const url = (w.createToolResourceUrl ?? toolResourceUrl)(o.name);
    wrapped = w.createPaymentWrapper(o.server, {
      accepts: o.accepts,
      resource: { url, description: o.description, mimeType: "application/json", ...(o.resource ?? {}) },
      ...(o.extensions ? { extensions: o.extensions } : {}),
    })(async (args: A) => {
      try {
        return textResult(await o.run(args));
      } catch (e: any) {
        return textResult(`${o.name} failed: ${String(e?.message ?? e).slice(0, 200)}. You were not charged.`, true);
      }
    });
    return wrapped!;
  }
  // The resource server loads the facilitator's supported kinds lazily; a
  // paid MCP call may come before any paid HTTP request.
  async function ensureInitialized() {
    const net = o.accepts[0]?.network;
    if (typeof o.server?.getSupportedKind === "function" && net && o.server.getSupportedKind(2, net, "exact")) return;
    if (typeof o.server?.initialize !== "function") return;
    init ??= o.server.initialize().finally(() => (init = null));
    await init;
  }

  async function call(args: any, meta?: Record<string, unknown>, ctx: PaidToolCallContext = {}): Promise<ToolResult> {
    const bad = o.validate?.(args);
    if (bad) return textResult(`${bad} No payment was requested.`, true);
    const paying = !!meta?.[MCP_PAYMENT_META_KEY];
    const client = ctx.client ?? "local";
    if (!paying && o.freeQuota) {
      const got = o.freeQuota.take(client, ctx.freeLimit);
      if (got.ok) {
        try {
          const out = await o.run(args);
          const freeTier = { price: "free", remainingToday: got.remaining, dailyLimit: ctx.freeLimit ?? o.freeQuota.limit, resetsAt: o.freeQuota.resetsAt() };
          return textResult(out && typeof out === "object" && !Array.isArray(out) ? { ...(out as object), freeTier } : { result: out, freeTier });
        } catch (e: any) {
          o.freeQuota.refund(client);
          return textResult(`${o.name} failed: ${String(e?.message ?? e).slice(0, 200)}. Nothing was charged and the free call was not counted.`, true);
        }
      }
    }
    if (paying) await ensureInitialized();
    return (await paid())(args, { _meta: meta });
  }

  return {
    tool: { name: o.name, description: o.description, inputSchema: o.inputSchema },
    call,
  };
}
