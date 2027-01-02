// The agent's daily job, run by the hosted service itself.
//
// Once a day the agent:
//   1. pays $0.01 USDT over x402, from its own smart wallet under its session
//      key, to a third-party seller (Chainstack Celo RPC on the buy marketplace)
//      for the current Celo block, which anchors the day's briefing; and, with
//      the Base buyer key set, makes the same $0.01 purchase on Base in USDC
//      (one purchase on each network per UTC day);
//   2. builds the briefing for all cities its user trades;
//   3. keeps its ERC-8004 record pointing at the live service.
//
// Safety: one purchase per network per UTC day (Celo, and Base when its buyer
// key is set): $0.01 each, at most $0.02 a day. Before paying on a network it
// checks that chain for a payment already made today (so a restart or a retry
// never pays twice there); on Celo the session's onchain spend cap ($0.10 a
// day) bounds the worst case regardless, on Base the code caps in
// src/base-buy.ts and the buyer's low balance do.
import { createPublicClient, http, parseAbiItem, erc20Abi, type Address, type LocalAccount } from "viem";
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
import { IS_MAINNET, RPC_URL, NETWORK_CONFIG, CHAIN_ID, USDT, CANONICAL_ORIGIN, SELLER_PAY_TO } from "./config.js";
import { REGISTRATION_PATH } from "./registration.js";
import { loadAgentSession } from "./agent-session.js";
import { buildBriefing, CITIES } from "./briefing.js";
import { checkBlockNumberResponse, recordDelivery, type DeliveryCheck } from "./delivery.js";
import { BuyError, loadBaseBuyer, paidTodayBase, buyBlockNumberBase, rpcBaseChain, BASE_MAX_PRICE, DATA_SELLER_BASE_URL } from "./base-buy.js";
import { BUY_NETWORKS, type BuyNetwork } from "./buy-network.js";
import { productionBaseGuard, type PaidDayGuard } from "./paid-guard.js";
import { vet402Recommendation } from "./vet402.js";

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
  // Which network the purchase shown in tx/block/amount/seller was paid on
  // (the last successful one of the run). Reports from before Base buying
  // have none and were all on Celo.
  network?: BuyNetwork;
  // One entry per network for this run (the job pays once per network per
  // UTC day). Reports from before per-network buying have none.
  purchases?: Purchase[];
}

// One network's result in a run.
export interface Purchase {
  network: BuyNetwork;
  // "skipped": the network could not pay (Base buying off, balance below the
  // price); not a failure and not retried for it.
  status: "paid" | "already-paid" | "failed" | "skipped";
  // When the payment was made (paid: now; already-paid: its block time).
  at?: string;
  tx?: string;
  block?: number;
  amount?: string;
  seller?: string;
  delivery?: DeliveryCheck;
  error?: string;
  reason?: string;
}

// Labels for the report, per network. The product is the same on both: the
// seller's Base-only alias sells the Celo RPC call for Base USDC.
const SELLER_LABEL: Record<BuyNetwork, string> = { celo: "Chainstack Celo RPC via buy", base: "Chainstack Celo RPC via buy (paid on Base)" };
const AMOUNT_LABEL: Record<BuyNetwork, string> = { celo: "0.01 USDT", base: "0.01 USDC" };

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
  let header: string;
  try {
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
    ({ header } = await signX402Payment(session, req));
  } catch (e: any) {
    // Nothing signed was sent to the seller.
    throw new BuyError(String(e?.message ?? e), true);
  }
  const headers = new Headers(init.headers as Record<string, string>);
  headers.set("X-PAYMENT", header);
  headers.set("PAYMENT-SIGNATURE", header);
  let paid: Response;
  try {
    paid = await fetch(DATA_SELLER_URL, { ...init, headers, signal: AbortSignal.timeout(60_000) });
  } catch (e: any) {
    throw new BuyError(String(e?.message ?? e), false);
  }
  if (paid.status !== 200) throw new BuyError(`paid request answered ${paid.status}`, false);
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

// Pay the data seller on Base with the wallet's own key (src/base-buy.ts) and
// check the delivered Celo block exactly like the Celo purchase.
async function buyBase(account: LocalAccount) {
  const { tx, result } = await buyBlockNumberBase(account, DATA_SELLER_PAY_TO);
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
export function alreadyPaidReport(date: string, existing: ExistingPayment, nowMs: number, network: BuyNetwork = "celo"): JobReport {
  const checkedAt = new Date(nowMs).toISOString();
  return {
    date,
    status: "already-paid",
    at: existing.at ?? checkedAt,
    checkedAt,
    tx: existing.tx,
    block: existing.block,
    amount: AMOUNT_LABEL[network],
    seller: SELLER_LABEL[network],
    network,
  };
}

// One durable Base paid-day record per process.
let baseGuardCache: PaidDayGuard | null = null;
const productionGuard = () => (baseGuardCache ??= productionBaseGuard());

// The dedicated Base buyer key, read once (null: Base buying is off).
let baseBuyerCache: { account: LocalAccount | null; reason?: string; source?: string } | null = null;
export const baseBuyer = () => (baseBuyerCache ??= loadBaseBuyer());

// Is there enough Celo USDT for one purchase? Unknown (read failed) counts as
// yes, which is how the job behaved before balances were checked.
export const CELO_PRICE_UNITS = 10_000n;
async function celoUsdtEnough(wallet: Address): Promise<boolean> {
  try {
    const bal = await retryChainRead(() => client.readContract({ address: USDT, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }));
    return bal >= CELO_PRICE_UNITS;
  } catch {
    return true;
  }
}

// Is there enough Base USDC on the buyer for one purchase? Unknown (read
// failed) counts as yes: the purchase itself checks the balance again before
// signing anything.
async function baseUsdcEnough(wallet: Address): Promise<boolean> {
  try {
    return (await rpcBaseChain().usdcBalance(wallet)) >= BASE_MAX_PRICE;
  } catch {
    return true;
  }
}

type Bought = { tx?: string; block?: number; delivery: DeliveryCheck };

export async function runDailyJob(
  session: Session,
  now: () => number = Date.now,
  deps: {
    paidToday?: (wallet: Address) => Promise<ExistingPayment | null>;
    ensureAgentUri?: (session: Session) => Promise<string | null>;
    // Base buying (tests inject these; production reads the env and chains).
    baseBuyer?: LocalAccount | null;
    paidTodayBase?: (wallet: Address) => Promise<ExistingPayment | null>;
    // Durable "Base already paid on this UTC day" record. Production uses
    // productionBaseGuard() (local state file + public job history); tests
    // that inject paidTodayBase get no guard unless they pass one.
    baseGuard?: PaidDayGuard | null;
    celoFunded?: (wallet: Address) => Promise<boolean>;
    baseFunded?: (wallet: Address) => Promise<boolean>;
    buyCelo?: (session: Session) => Promise<Bought>;
    buyBase?: (account: LocalAccount) => Promise<Bought>;
    buildBriefings?: () => Promise<number>;
    // Optional seller check before paying (src/vet402.ts); null when it is off.
    checkSeller?: (url: string, network: string) => Promise<string | null>;
  } = {},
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
  // One purchase per network per UTC day: Celo and Base are handled one after
  // the other, each on its own. Before paying on a network its own chain is
  // checked for a payment made today (a restart or a retry never pays twice
  // there), and a failure on one network does not stop the other.
  let buyer: LocalAccount | null = null;
  let buyerError: string | undefined;
  try {
    buyer = deps.baseBuyer !== undefined ? deps.baseBuyer : baseBuyer().account;
  } catch (e: any) {
    buyerError = String(e?.message ?? e).slice(0, 200);
  }
  const baseGuard: PaidDayGuard | null = deps.baseGuard !== undefined ? deps.baseGuard : deps.paidTodayBase ? null : productionGuard();
  const purchases: Purchase[] = [];
  for (const network of BUY_NETWORKS) {
    try {
      let existing: ExistingPayment | null;
      if (network === "celo") {
        existing = await (deps.paidToday ?? paidToday)(session.walletAddress);
      } else {
        if (!buyer) {
          if (buyerError) throw new Error(buyerError);
          purchases.push({ network, status: "skipped", reason: "Base buying off" });
          continue;
        }
        // Check the buyer and the agent wallet: a payment made today before
        // the buyer key was set or rotated must still block a second purchase.
        // A failed read fails Base for this run without paying (never blind).
        // The durable record is read first: a day recorded as paid is never
        // paid again, whatever the chain scan says. An unreadable record does
        // not block and does not allow: the chain check below still decides.
        const recorded = baseGuard ? await baseGuard.paidOn(date).catch(() => null) : null;
        if (recorded) {
          console.log(`daily job ${date}: base already paid (recorded ${recorded.tx}), not paying again`);
        }
        const checkBase = deps.paidTodayBase ?? ((w: Address) => paidTodayBase(w, DATA_SELLER_PAY_TO));
        existing = recorded ?? (await checkBase(buyer.address)) ??
          (buyer.address.toLowerCase() !== session.walletAddress.toLowerCase() ? await checkBase(session.walletAddress) : null);
        if (existing && !recorded) baseGuard?.record(date, existing);
      }
      if (existing) {
        const r = alreadyPaidReport(date, existing, now(), network);
        purchases.push({ network, status: "already-paid", at: r.at, tx: r.tx, block: r.block, amount: r.amount, seller: r.seller });
        continue;
      }
      // A network without the balance for one purchase is skipped, not failed.
      // Without a Base buyer Celo is always attempted, as the job always was.
      const funded = network === "celo"
        ? (buyer ? await (deps.celoFunded ?? celoUsdtEnough)(session.walletAddress) : true)
        : await (deps.baseFunded ?? baseUsdcEnough)(buyer!.address);
      if (!funded) {
        purchases.push({ network, status: "skipped", reason: network === "celo" ? "Celo USDT below $0.01" : "Base USDC below $0.01" });
        console.log(`daily job ${date}: ${network} skipped (${network === "celo" ? "Celo USDT" : "Base USDC"} below $0.01)`);
        continue;
      }
      const [sellerUrl, chainId] = network === "base" ? [DATA_SELLER_BASE_URL, "eip155:8453"] : [DATA_SELLER_URL, "eip155:42220"];
      const verdict = await (deps.checkSeller ?? vet402Recommendation)(sellerUrl, chainId);
      if (verdict) console.log(`daily job ${date}: vet402 answers ${verdict} for ${sellerUrl} on ${network}`);
      if (verdict === "BLOCK") throw new Error(`vet402 answers BLOCK for ${sellerUrl}, not paying`);
      const bought = network === "base"
        ? await (deps.buyBase ?? buyBase)(buyer!)
        : await (deps.buyCelo ?? buyBlockNumber)(session);
      if (network === "base") baseGuard?.record(date, { tx: bought.tx ?? "(no tx in response)", block: bought.block ?? 0, at: new Date().toISOString() });
      if (bought.tx) recordDelivery(bought.tx, bought.delivery);
      purchases.push({ network, status: "paid", at: new Date().toISOString(), tx: bought.tx, block: bought.block, amount: AMOUNT_LABEL[network], seller: SELLER_LABEL[network], delivery: bought.delivery });
      console.log(`daily job ${date}: paid ${bought.tx ?? "(no tx in response)"} on ${network} at block ${bought.block}, delivery ${bought.delivery.status}${bought.delivery.reason ? ` (${bought.delivery.reason})` : ""}`);
    } catch (e: any) {
      const error = String(e?.message ?? e).slice(0, 200);
      purchases.push({ network, status: "failed", error });
      console.error(`daily job ${date}: ${network} failed: ${error}`);
    }
  }
  last = summarizeRun(date, purchases, now);
  // Every usable network was already paid today: nothing else to do (as before,
  // the ERC-8004 step runs with a purchase or a failure, not on a re-check).
  if (last.status === "already-paid") return last;
  // The briefings are built once per run, after any purchase made in it.
  if (purchases.some((p) => p.status === "paid")) {
    try {
      last.cities = await (deps.buildBriefings ?? buildAllBriefings)();
      console.log(`daily job ${date}: ${last.cities} briefings built`);
    } catch {}
  }
  if (last.status === "failed") console.error(`daily job ${date} failed: ${last.error}`);
  try {
    const uriTx = await withTimeout((deps.ensureAgentUri ?? ensureAgentUri)(session), 120_000, "ERC-8004 update timed out after 120s");
    if (uriTx) console.log(`ERC-8004 record updated to ${PUBLIC_URL}: ${uriTx}`);
  } catch (e: any) {
    console.error(`ERC-8004 update failed: ${String(e?.message ?? e).slice(0, 200)}`);
  }
  return last!;
}

async function buildAllBriefings(): Promise<number> {
  const briefings = await Promise.allSettled(Object.keys(CITIES).map((c) => buildBriefing(c)));
  return briefings.filter((b) => b.status === "fulfilled").length;
}

// One run's report from its per-network results (pure).
// - "failed" when any network that was due failed (retried after RETRY_MS;
//   the retry skips networks already paid, found by the chain checks), or when
//   no network could pay at all;
// - "paid" when a purchase was made in this run;
// - "already-paid" when every usable network had already been paid today.
// The single-purchase fields (tx, block, network, amount, seller, delivery)
// are filled from the last successful purchase, a new payment first, so
// everything that reads them keeps working; `purchases` has every network.
export function summarizeRun(date: string, purchases: Purchase[], now: () => number = Date.now): JobReport {
  const failed = purchases.filter((p) => p.status === "failed");
  const paid = purchases.filter((p) => p.status === "paid");
  const already = purchases.filter((p) => p.status === "already-paid");
  const shown = paid.at(-1) ?? already.at(-1);
  const fields: Partial<JobReport> = shown
    ? {
        tx: shown.tx,
        block: shown.block,
        amount: shown.amount,
        seller: shown.seller,
        network: shown.network,
        ...(shown.delivery ? { delivery: shown.delivery } : {}),
      }
    : {};
  if (failed.length || (!paid.length && !already.length)) {
    const at = new Date();
    const error = failed.length
      ? failed.map((p) => `${p.network}: ${p.error}`).join("; ").slice(0, 200)
      : "no network can pay today (Celo USDT below $0.01 and Base buying off or unfunded)";
    return { date, status: "failed", at: at.toISOString(), error, nextRetryAt: new Date(at.getTime() + RETRY_MS).toISOString(), ...fields, purchases };
  }
  if (paid.length) return { date, status: "paid", at: new Date().toISOString(), ...fields, purchases };
  const checkedAt = new Date(now()).toISOString();
  return { date, status: "already-paid", at: shown!.at ?? checkedAt, checkedAt, ...fields, purchases };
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
  const b = baseBuyer();
  console.log(b.account ? `daily job: pays on Celo and Base, one purchase on each per UTC day (Base on, signs with ${b.account.address}${b.source ? ` via ${b.source}` : ""})` : `daily job: pays on Celo; Base off (${b.reason})`);
  if (b.account && b.source === "AGENT_BASE_BUYER_PRIVATE_KEY" && b.account.address.toLowerCase() === SELLER_PAY_TO.toLowerCase()) {
    console.warn("daily job: WARNING AGENT_BASE_BUYER_PRIVATE_KEY is the agent wallet key itself, not a dedicated low-balance buyer; replace it with a fresh EOA key");
  }
  setTimeout(tick, 30_000);
  setInterval(tick, 5 * 60_000).unref?.();
}
