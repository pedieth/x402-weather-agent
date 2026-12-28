// Per-directory attribution (GET /stats/sources, plus an `attribution` block in
// GET /stats).
//
// Each MCP directory or listing gets its own tagged link, e.g.
//   https://x402-weather-agent.onrender.com/mcp?ref=glama   (MCP clients)
//   https://x402-weather-agent.onrender.com/?ref=glama      (people)
// and the server counts, per UTC day:
//   ref:mcp:<tag>   MCP initialize calls by ref tag ("direct" = no ref)
//   ref:call:<tag>  MCP tools/call by ref tag (real use, not just handshakes)
//   ref:web:<tag>   landing page visits by ref tag ("direct" = no ref)
//   ua:<family>     User-Agent family on MCP initialize (claude, cursor, glama...)
//   client:<name>   MCP clientInfo.name on initialize (sanitized, at most 15 names)
//   referer:<tag>   Referer host on MCP initialize and landing visits, mapped to
//                   a known directory tag (or "_other"); absent Referer is not counted
//
// Privacy: nothing here stores or logs an IP address, a full User-Agent, a full
// Referer URL or a path. Only the bucket names above are kept, as counters in
// the same UsageCounter as the free-route counts (src/usage.ts), so they are
// persisted the same way. Unknown ref tags fold into "_other" and the bucket
// lists are fixed, so clients cannot grow the counters without bound.

export const REF_TAGS = [
  "glama",
  "mcpindex",
  "open402",
  "mcpdirectory",
  "smithery",
  "mcpso",
  "mcpservers",
  "pulsemcp",
  "registry",
  "awesome",
  "x402scan",
  "payapi",
  "readme",
  "citypage",
  "llms",
  "landing",
  "cursor",
  "vscode",
] as const;
export type RefTag = (typeof REF_TAGS)[number];
const REF_SET = new Set<string>(REF_TAGS);
export const REF_DIRECT = "direct";
export const REF_OTHER = "_other";

export const ATTRIBUTION_PREFIXES = ["ref:mcp:", "ref:call:", "ref:web:", "ua:", "client:", "referer:"] as const;
export const isAttributionKey = (k: string) => ATTRIBUTION_PREFIXES.some((p) => k.startsWith(p));

// A few common spellings people use for the same directory.
const REF_SYNONYMS: Record<string, RefTag> = {
  "glama.ai": "glama",
  themcpindex: "mcpindex",
  "the-mcp-index": "mcpindex",
  "mcp-index": "mcpindex",
  "open-402": "open402",
  "mcp.directory": "mcpdirectory",
  "mcp-directory": "mcpdirectory",
  "mcp.so": "mcpso",
  "mcpservers.org": "mcpservers",
  "mcp-registry": "registry",
  "awesome-mcp-servers": "awesome",
  github: "readme",
};

// ?ref= value -> a known tag, "_other" for anything else, "direct" when absent.
export function refTag(raw: string | null | undefined): string {
  if (raw == null) return REF_DIRECT;
  const s = String(raw).trim().toLowerCase().slice(0, 40);
  if (!s) return REF_DIRECT;
  if (REF_SET.has(s)) return s;
  return REF_SYNONYMS[s] ?? REF_OTHER;
}

// Referer host -> directory tag. Only the host is looked at, and only the tag is kept.
const REFERER_HOSTS: [RegExp, string][] = [
  [/(^|\.)glama\.ai$/, "glama"],
  [/(^|\.)themcpindex\.com$/, "mcpindex"],
  [/(^|\.)open402\./, "open402"],
  [/(^|\.)mcp\.directory$/, "mcpdirectory"],
  [/(^|\.)smithery\.ai$/, "smithery"],
  [/(^|\.)mcp\.so$/, "mcpso"],
  [/(^|\.)mcpservers\.org$/, "mcpservers"],
  [/(^|\.)pulsemcp\.com$/, "pulsemcp"],
  [/(^|\.)modelcontextprotocol\.io$/, "registry"],
  [/(^|\.)x402scan\.com$/, "x402scan"],
  [/(^|\.)github\.com$/, "github"],
  [/(^|\.)(t\.me|telegram\.org)$/, "telegram"],
  [/(^|\.)(x\.com|twitter\.com|t\.co)$/, "x"],
  [/(^|\.)(farcaster\.xyz|warpcast\.com)$/, "farcaster"],
  [/(^|\.)(google|bing|duckduckgo)\./, "search"],
];
export const REFERER_TAGS: readonly string[] = [...new Set(REFERER_HOSTS.map(([, t]) => t)), "self", REF_OTHER];

// Returns undefined when there is no usable Referer (nothing is counted then).
export function refererTag(referer: string | null | undefined, selfHost?: string): string | undefined {
  if (!referer) return undefined;
  let host: string;
  try {
    host = new URL(referer).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
  if (!host) return undefined;
  if (selfHost && host === selfHost.toLowerCase().replace(/^www\./, "").replace(/:\d+$/, "")) return "self";
  if (host.endsWith(".onrender.com") && host.startsWith("x402-weather-agent")) return "self";
  for (const [re, tag] of REFERER_HOSTS) if (re.test(host)) return tag;
  return REF_OTHER;
}

// User-Agent (and the MCP clientInfo name, when given) -> a coarse family.
const UA_FAMILIES: [RegExp, string][] = [
  [/glama/i, "glama"],
  [/smithery/i, "smithery"],
  [/pulsemcp/i, "pulsemcp"],
  [/mcpindex|themcpindex/i, "mcpindex"],
  [/inspector/i, "mcp-inspector"],
  [/mcp-remote/i, "mcp-remote"],
  [/claude|anthropic/i, "claude"],
  [/openai|chatgpt/i, "openai"],
  [/cursor/i, "cursor"],
  [/windsurf|codeium/i, "windsurf"],
  [/copilot|vscode|visual studio code/i, "vscode"],
  [/cline|roo-?code/i, "cline"],
  [/bot\b|crawler|spider|uptime|monitor|probe|check/i, "bot"],
  [/python|httpx|aiohttp|requests\//i, "python"],
  [/node|undici|axios|got\b|deno|bun/i, "node"],
  [/go-http-client/i, "go"],
  [/curl|wget/i, "curl"],
  [/mozilla|safari|chrome|firefox/i, "browser"],
];
export const UA_TAGS: readonly string[] = [...new Set(UA_FAMILIES.map(([, t]) => t)), "other", "none"];

export function uaFamily(ua: string | null | undefined, clientName?: unknown): string {
  // The MCP client's own name is a better signal than a generic HTTP library UA.
  const name = typeof clientName === "string" ? clientName.slice(0, 80) : "";
  const s = String(ua ?? "").slice(0, 300);
  for (const src of [name, s]) {
    if (!src) continue;
    for (const [re, tag] of UA_FAMILIES) if (re.test(src)) return tag;
  }
  return s || name ? "other" : "none";
}

export const CLIENT_PREFIX = "client:";
export const MAX_CLIENT_NAMES = 15;
export const CLIENT_OTHER = `${CLIENT_PREFIX}_other`;
export function clientNameKey(name: unknown): string {
  const s = String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 40);
  return `${CLIENT_PREFIX}${s || "_unnamed"}`;
}

export interface AttributionSummary {
  mcpInitializeByRef: Record<string, number>;
  mcpToolCallsByRef: Record<string, number>;
  landingVisitsByRef: Record<string, number>;
  userAgents: Record<string, number>;
  clients: Record<string, number>;
  referers: Record<string, number>;
}

export function emptyAttribution(): AttributionSummary {
  return { mcpInitializeByRef: {}, mcpToolCallsByRef: {}, landingVisitsByRef: {}, userAgents: {}, clients: {}, referers: {} };
}

const sorted = (c: Record<string, number>) => Object.fromEntries(Object.entries(c).sort(([, a], [, b]) => b - a));

export function summarizeAttribution(c: Record<string, number>): AttributionSummary {
  const out = emptyAttribution();
  const put = (bucket: Record<string, number>, k: string, n: number) => (bucket[k] = (bucket[k] ?? 0) + n);
  for (const [k, n] of Object.entries(c)) {
    if (k.startsWith("ref:mcp:")) put(out.mcpInitializeByRef, k.slice(8), n);
    else if (k.startsWith("ref:call:")) put(out.mcpToolCallsByRef, k.slice(9), n);
    else if (k.startsWith("ref:web:")) put(out.landingVisitsByRef, k.slice(8), n);
    else if (k.startsWith("ua:")) put(out.userAgents, k.slice(3), n);
    else if (k.startsWith(CLIENT_PREFIX)) put(out.clients, k.slice(CLIENT_PREFIX.length), n);
    else if (k.startsWith("referer:")) put(out.referers, k.slice(8), n);
  }
  return {
    mcpInitializeByRef: sorted(out.mcpInitializeByRef),
    mcpToolCallsByRef: sorted(out.mcpToolCallsByRef),
    landingVisitsByRef: sorted(out.landingVisitsByRef),
    userAgents: sorted(out.userAgents),
    clients: sorted(out.clients),
    referers: sorted(out.referers),
  };
}

// The tagged links to give each directory.
export function directoryLinks(origin: string): Record<string, { mcp: string; web: string }> {
  const o = origin.replace(/\/$/, "");
  return Object.fromEntries(REF_TAGS.map((t) => [t, { mcp: `${o}/mcp?ref=${t}`, web: `${o}/?ref=${t}` }]));
}

// Keys recorded for one MCP request (no client address; never counted as requests).
export function mcpAttributionKeys(req: { method?: unknown; ref?: string | null; ua?: string | null; referer?: string | null; clientName?: unknown; selfHost?: string }): string[] {
  const tag = refTag(req.ref);
  if (req.method === "tools/call") return [`ref:call:${tag}`];
  if (req.method !== "initialize") return [];
  const keys = [`ref:mcp:${tag}`, `ua:${uaFamily(req.ua, req.clientName)}`];
  if (req.clientName !== undefined) keys.push(clientNameKey(req.clientName));
  const r = refererTag(req.referer, req.selfHost);
  if (r) keys.push(`referer:${r}`);
  return keys;
}

// Keys recorded for one landing page visit.
export function webAttributionKeys(req: { ref?: string | null; referer?: string | null; selfHost?: string }): string[] {
  const keys = [`ref:web:${refTag(req.ref)}`];
  const r = refererTag(req.referer, req.selfHost);
  if (r && r !== "self") keys.push(`referer:${r}`);
  return keys;
}
