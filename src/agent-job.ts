// The agent's daily job, run by the hosted service itself.
//
// Once a day the agent:
//   1. pays $0.01 USDT over x402, from its own smart wallet under its session
//      key, to a third-party seller (Chainstack Celo RPC on the buy marketplace)
//      for the current Celo block, which anchors the day's briefing;
//   2. builds the briefing for all cities its user trades;
//   3. keeps its ERC-8004 record pointing at the live service.
//
// Safety: one purchase per UTC day. Before paying it checks the chain for a
// payment already made today (so a restart never pays twice), and the session's
// onchain spend cap ($0.10 a day) bounds the worst case regardless.
import { createPublicClient, http, parseAbiItem, type Address } from "viem";
import { celo } from "viem/chains";
import {
  selectX402Requirement,
  signX402Payment,
  normalizeResource,
  setErc8004AgentUri,
  getErc8004Agent,
  encodeErc8004AgentUri,
  decodeErc8004AgentUri,
  withErc8004Registration,
  type Session,
} from "@altananetwork/sdk";
import { IS_MAINNET, RPC_URL, NETWORK_CONFIG, CHAIN_ID, USDT, CANONICAL_ORIGIN } from "./config.js";
import { REGISTRATION_PATH } from "./registration.js";
import { loadAgentSession } from "./agent-session.js";
import { buildBriefing, CITIES } from "./briefing.js";
import { checkBlockNumberResponse, recordDelivery, type DeliveryCheck } from "./delivery.js";

export const DATA_SELLER_URL = "https://gateway.usebuy.ai/chainstack/celo";
export const DATA_SELLER_PAY_TO: Address = "0x20faAca5F980E29639A0FCC6dcA6988E18ed333B";
export const PUBLIC_URL = process.env.PUBLIC_BASE_URL ?? "https://x402-weather-agent.onrender.com";
const AGENT_ID = 10170n;

export interface JobReport {
  date: string; // UTC day, YYYY-MM-DD
  // "skipped": nothing was attempted (the session key has expired or is about
  // to). Not retried the same day; it needs the owner to renew the grant.
  status: "paid" | "already-paid" | "failed" | "skipped";
  // When the job's outcome happened, ISO 8601 UTC. For "already-paid" this is
  // the onchain payment's block time, not the time of the check.
  at: string;
  // "already-paid" only: when the chain was checked, ISO 8601 UTC.
  checkedAt?: string;
  tx?: string;
  amount?: string;
  seller?: string;
  block?: number;
  cities?: number;
  error?: string;
  // Why a run was skipped.
  reason?: string;
  // What the seller delivered for the payment (see src/delivery.ts).
  delivery?: DeliveryCheck;
  // When a failed job will be retried (30 minutes after the failure).
  nextRetryAt?: string;
}

export const RETRY_MS = 30 * 60_000;
let last: JobReport | null = null;
export const lastJob = () => last;

const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
const client = createPublicClient({ chain: celo, transport: http(RPC_URL, { timeout: 10_000 }) });

// Was a USDT payment to the data seller already made today (UTC)? Scans the
// day's blocks in 5,000-block windows (the public RPC's getLogs limit).
export interface ExistingPayment {
  tx: string;
  block: number;
  // When the payment landed: the ISO 8601 UTC timestamp of its block, or
  // undefined when the block could not be read.
  at?: string;
}

// Celo RPC reads behind a load balancer can briefly lag: a block number one
// node reported may not be readable on the next node yet ("Block at number
// ... could not be found"). Such reads are retried a few times within the same
// tick instead of failing the whole daily job for 30 minutes. Only reads are
// retried here, never a payment.
export const CHAIN_READ_RETRY_DELAYS_MS = [1_000, 3_000, 6_000];
export function isTransientChainError(e: unknown): boolean {
  const m = String((e as any)?.shortMessage ?? (e as any)?.message ?? e ?? "");
  return /could not be found|BlockNotFound|header not found|unknown block|block not found|HTTP request failed|timed? ?out|fetch failed|ECONNRESET|socket hang up|429|502|503|504/i.test(
    m + " " + String((e as any)?.name ?? ""),
  );
}
export async function retryChainRead<T>(
  fn: () => Promise<T>,
  opts: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const delays = opts.delaysMs ?? CHAIN_READ_RETRY_DELAYS_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= delays.length || !isTransientChainError(e)) throw e;
      await sleep(delays[attempt]);
    }
  }
}

export interface PaidTodayChain {
  getBlock: (args: any) => Promise<{ number: bigint | null; timestamp: bigint }>;
  getLogs: (args: any) => Promise<any[]>;
}

export async function paidToday(
  wallet: Address,
  chain: PaidTodayChain = client as unknown as PaidTodayChain,
  opts: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<ExistingPayment | null> {
  // The head block is read in one call (block tag "latest") instead of
  // getBlockNumber followed by getBlock(number): the two calls could reach
  // different RPC nodes, and a lagging node did not have the block yet.
  const head = await retryChainRead(() => chain.getBlock({ blockTag: "latest" }), opts);
  const latest = head.number as bigint;
  const secondsToday = Number(head.timestamp) % 86400;
  const from = latest - BigInt(secondsToday + 60); // Celo produces about one block a second
  const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
  for (let end = latest; end > from; end -= 5000n) {
    const start = end - 4999n > from ? end - 4999n : from;
    const logs = await retryChainRead(
      () => chain.getLogs({ address: USDT, event: transfer, args: { from: wallet, to: DATA_SELLER_PAY_TO }, fromBlock: start, toBlock: end }),
      opts,
    );
    if (logs.length) {
      const l = logs[logs.length - 1];
      let at: string | undefined;
      try {
        const b = l.blockNumber === latest ? head : await retryChainRead(() => chain.getBlock({ blockNumber: l.blockNumber! }), opts);
        at = new Date(Number(b.timestamp) * 1000).toISOString();
      } catch {}
      return { tx: l.transactionHash!, block: Number(l.blockNumber), at };
    }
  }
  return null;
}

// Pay the data seller in USDT with the session (same flow as src/buy-usdt.ts).
async function buyBlockNumber(session: Session) {
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "eth_blockNumber", params: [], id: 1 }),
  };
  const challenge = await fetch(DATA_SELLER_URL, { ...init, signal: AbortSignal.timeout(30_000) });
  if (challenge.status !== 402) throw new Error(`data seller answered ${challenge.status}, expected 402`);
  const body: any = await challenge.json();
  const resource = normalizeResource(body?.resource, DATA_SELLER_URL);
  const options = (body.accepts ?? [])
    .filter((o: any) => String(o.asset).toLowerCase() === USDT.toLowerCase())
    .map((o: any) => ({
      x402Version: o.x402Version ?? body?.x402Version,
      ...(resource ? { resource } : {}),
      ...(typeof body?.mimeType === "string" ? { mimeType: body.mimeType } : {}),
      ...o,
    }));
  const req = selectX402Requirement(options, { preferRail: "eip3009" });
  if (!req) throw new Error("data seller offered no USDT option");
  if (BigInt(req.maxAmountRequired ?? req.amount ?? 0) > 20000n) throw new Error("data seller price above $0.02, refusing");
  const { header } = await signX402Payment(session, req);
  const headers = new Headers(init.headers as Record<string, string>);
  headers.set("X-PAYMENT", header);
  headers.set("PAYMENT-SIGNATURE", header);
  const paid = await fetch(DATA_SELLER_URL, { ...init, headers, signal: AbortSignal.timeout(60_000) });
  if (paid.status !== 200) throw new Error(`paid request answered ${paid.status}`);
  const settlement = paid.headers.get("payment-response") ?? paid.headers.get("x-payment-response");
  let tx: string | undefined;
  try {
    tx = JSON.parse(Buffer.from(settlement ?? "", "base64").toString("utf8")).transaction;
  } catch {}
  // Paid at this point, so a bad answer is recorded as a failed delivery
  // instead of thrown.
  const text = await paid.text().catch(() => "");
  let result: any = null;
  try {
    result = JSON.parse(text);
  } catch {}
  const delivery = await checkDelivery(result);
  const block = typeof result?.result === "string" ? parseInt(result.result, 16) : NaN;
  return { tx, block: Number.isFinite(block) ? block : undefined, delivery };
}

// Check the purchased block number against Celo: the block must exist and be
// from the last few hours. Never throws.
// A block the seller just reported can be a second or two ahead of Forno, so a
// missing block is looked up again a few times before the check fails.
export const DELIVERY_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
export async function checkDelivery(
  result: unknown,
  blockTime: (n: bigint) => Promise<number | null> = async (n: bigint) => Number((await client.getBlock({ blockNumber: n })).timestamp),
  opts: { retryDelaysMs?: number[]; sleep?: (ms: number) => Promise<void>; now?: number } = {},
): Promise<DeliveryCheck> {
  try {
    const { block: _b, ...check } = await checkBlockNumberResponse(result, { blockTime, retryDelaysMs: opts.retryDelaysMs ?? DELIVERY_RETRY_DELAYS_MS, sleep: opts.sleep, now: opts.now });
    return check;
  } catch {
    return { status: "unchecked", reason: "delivery check could not run", checkedAt: new Date().toISOString() };
  }
}

// The hosted registration file the on-chain agentURI points at once
// src/set-agent-uri.ts has run (an https URL instead of a data: URI).
export const HOSTED_AGENT_URIS = [...new Set([`${CANONICAL_ORIGIN}${REGISTRATION_PATH}`, `${PUBLIC_URL.replace(/\/$/, "")}${REGISTRATION_PATH}`])];

// What the daily job should do with the current on-chain agentURI:
// - "current": it already points at the hosted registration file (or, for a
//   legacy data: URI, its first service endpoint is the live URL). No-op.
// - "external": an http(s) URI other than the hosted file. It was set on
//   purpose by the owner, so the job never overwrites it with a data: URI.
// - "update": a legacy data: URI with a stale endpoint (the original behavior).
export type AgentUriAction = "current" | "external" | "update";
export function agentUriAction(agentUri: string, hosted: string[] = HOSTED_AGENT_URIS, publicUrl: string = PUBLIC_URL): AgentUriAction {
  const uri = String(agentUri ?? "").trim();
  if (/^https?:\/\//i.test(uri)) {
    const norm = (u: string) => u.replace(/\/+$/, "").toLowerCase();
    return hosted.some((h) => norm(h) === norm(uri)) ? "current" : "external";
  }
  const file: any = decodeErc8004AgentUri(uri);
  return file?.services?.[0]?.endpoint === publicUrl ? "current" : "update";
}

let warnedExternalUri = false;

// Keep the ERC-8004 record's service endpoint on the live URL. Reads first and
// writes only when a legacy data: URI is stale, so this is a no-op on every day
// but the first. An https agentURI (the hosted registration file) is treated as
// current and never replaced; nothing is signed or sent for it.
export async function ensureAgentUri(
  session: Session,
  deps: { getAgent?: () => Promise<{ agentUri: string }>; setUri?: (agentUri: string) => Promise<{ transactionHash?: string | null }> } = {},
): Promise<string | null> {
  const { agentUri } = await (deps.getAgent ?? (() => getErc8004Agent(NETWORK_CONFIG, AGENT_ID)))();
  const action = agentUriAction(agentUri);
  if (action === "current") return null;
  if (action === "external") {
    if (!warnedExternalUri) {
      warnedExternalUri = true;
      console.warn(`ERC-8004 agentURI is an external URL (${String(agentUri).slice(0, 120)}); left unchanged`);
    }
    return null;
  }
  const next = withErc8004Registration(
    {
      type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
      name: "x402 Weather Agent",
      description:
        "Buys data and sells weather briefings per request over x402 on Celo, paying from an Altana smart wallet. Built for Celo Agents Open for Business.",
      services: [
        { name: "briefing", endpoint: PUBLIC_URL, version: "1.0.0" },
        { name: "source", endpoint: "https://github.com/pedieth/x402-weather-agent", version: "1.0.0" },
      ],
      registrations: [],
    },
    AGENT_ID,
    CHAIN_ID,
  );
  const encoded = encodeErc8004AgentUri(next);
  const res = await (deps.setUri ?? ((u: string) => setErc8004AgentUri(session, { agentId: AGENT_ID, agentUri: u }, { network: NETWORK_CONFIG })))(encoded);
  return res.transactionHash ?? null;
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

// Do not start a purchase this close to the session's expiry: the payment
// authorization could be signed while valid and settled after it lapsed.
export const SESSION_MARGIN_MS = 10 * 60_000;

// The already-paid report for a payment found onchain. `at` is when that
// payment was made (its block time), not when this check ran: a restart re-runs
// the job, finds the day's payment and must not restamp it with the current
// time. `checkedAt` records the check itself.
export function alreadyPaidReport(date: string, existing: ExistingPayment, nowMs: number): JobReport {
  const checkedAt = new Date(nowMs).toISOString();
  return {
    date,
    status: "already-paid",
    at: existing.at ?? checkedAt,
    checkedAt,
    tx: existing.tx,
    block: existing.block,
    amount: "0.01 USDT",
    seller: "Chainstack Celo RPC via buy",
  };
}

export async function runDailyJob(
  session: Session,
  now: () => number = Date.now,
  deps: { paidToday?: (wallet: Address) => Promise<ExistingPayment | null>; ensureAgentUri?: (session: Session) => Promise<string | null> } = {},
): Promise<JobReport> {
  const date = utcDay(new Date(now()));
  // An expired session cannot pay or update the ERC-8004 record, so skip the
  // whole run (no chain reads, no signing) instead of failing and retrying
  // every 30 minutes, and say plainly what the owner has to do.
  if (session.expiry * 1000 - SESSION_MARGIN_MS <= now()) {
    const expiredAt = new Date(session.expiry * 1000).toISOString();
    const lapsed = session.expiry * 1000 <= now();
    last = {
      date,
      status: "skipped",
      at: new Date(now()).toISOString(),
      reason: `session key ${lapsed ? "expired" : "expires"} at ${expiredAt}; renew the session grant and AGENT_SESSION_EXPIRY to resume the daily job`,
    };
    console.warn(`daily job ${date} skipped: ${last.reason}`);
    return last;
  }
  try {
    const existing = await (deps.paidToday ?? paidToday)(session.walletAddress);
    if (existing) {
      last = alreadyPaidReport(date, existing, now());
      return last;
    }
    const { tx, block, delivery } = await buyBlockNumber(session);
    if (tx) recordDelivery(tx, delivery);
    const briefings = await Promise.allSettled(Object.keys(CITIES).map((c) => buildBriefing(c)));
    const cities = briefings.filter((b) => b.status === "fulfilled").length;
    last = { date, status: "paid", at: new Date().toISOString(), tx, block, amount: "0.01 USDT", seller: "Chainstack Celo RPC via buy", cities, delivery };
    console.log(`daily job ${date}: paid ${tx ?? "(no tx in response)"} at block ${block}, ${cities} briefings built, delivery ${delivery.status}${delivery.reason ? ` (${delivery.reason})` : ""}`);
  } catch (e: any) {
    const at = new Date();
    last = { date, status: "failed", at: at.toISOString(), error: String(e?.message ?? e).slice(0, 200), nextRetryAt: new Date(at.getTime() + RETRY_MS).toISOString() };
    console.error(`daily job ${date} failed: ${last.error}`);
  }
  try {
    const uriTx = await withTimeout((deps.ensureAgentUri ?? ensureAgentUri)(session), 120_000, "ERC-8004 update timed out after 120s");
    if (uriTx) console.log(`ERC-8004 record updated to ${PUBLIC_URL}: ${uriTx}`);
  } catch (e: any) {
    console.error(`ERC-8004 update failed: ${String(e?.message ?? e).slice(0, 200)}`);
  }
  return last!;
}

// Checks every 5 minutes; a failed job retries after 30 minutes, so a refill fixes the same day and runs once per UTC day, at or after AGENT_JOB_HOUR (UTC, default 6).
export function startDailyJob() {
  const session = IS_MAINNET && process.env.AGENT_JOB !== "off" ? loadAgentSession() : null;
  if (!session) {
    console.log("daily job: off (no session configured)");
    return;
  }
  const hour = Number(process.env.AGENT_JOB_HOUR ?? 6);
  let running = false;
  const tick = async () => {
    const now = new Date();
    if (running || now.getUTCHours() < hour || last?.date === utcDay(now) && last.status !== "failed") return;
    if (last?.date === utcDay(now) && last.status === "failed" && Date.now() - Date.parse(last.at) < RETRY_MS) return;
    running = true;
    try {
      await runDailyJob(session);
    } finally {
      running = false;
    }
  };
  console.log(`daily job: on, runs once a day after ${hour}:00 UTC`);
  setTimeout(tick, 30_000);
  setInterval(tick, 5 * 60_000).unref?.();
}
