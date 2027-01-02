// Discovery files for an x402 agent, generated from one spec:
//
//   /.well-known/agent-registration.json  ERC-8004 registration-v1 (x402Support: true)
//   /.well-known/agent-card.json          A2A agent card
//   /.well-known/x402                     x402 v2 discovery manifest
//   /llms.txt                             plain-text guide for LLM agents
//   /openapi.json                         OpenAPI 3.1 with the paid routes marked
//
// Plain objects and strings, no framework: serve them from any HTTP server.

export interface PaidEndpointSpec {
  method: "GET" | "POST";
  path: string; // "/quote"
  summary: string;
  description?: string;
  // Price in USD, display only ("0.01"); the route config holds base units.
  priceUsd: string;
  // x402 options, in @x402/hono route shape (see celoAccepts()).
  accepts: { scheme: string; network: string; payTo: string; price: { asset: string; amount: string; extra?: Record<string, unknown> } }[];
  // Query parameters (GET) or JSON body schema (POST).
  query?: { name: string; description?: string; required?: boolean; example?: string }[];
  bodySchema?: Record<string, unknown>;
  responseSchema?: Record<string, unknown>;
  mimeType?: string;
  example?: string; // full example URL or curl line
}

export interface FreeEndpointSpec {
  method?: "GET" | "POST";
  path: string;
  summary: string;
}

export interface AgentSpec {
  name: string;
  description: string;
  origin: string; // "https://agent.example.com"
  version: string;
  image?: string; // absolute URL
  provider?: { organization: string; url?: string };
  sourceUrl?: string;
  documentationUrl?: string;
  paid: PaidEndpointSpec[];
  free?: FreeEndpointSpec[];
  mcp?: { path: string; version: string };
  a2aVersion?: string; // default "0.3.0"
  // ERC-8004 identity: agent id and registry (CAIP-10 style parts).
  erc8004?: { agentId: number; chainId: number; registry: string };
  // Extra ERC-8004 services, inserted after web/MCP/A2A and before source.
  extraServices?: { name: string; endpoint: string; version?: string }[];
  supportedTrust?: string[];
  // Extra top-level fields for the registration file (e.g. attribution).
  registrationExtra?: Record<string, unknown>;
  skills?: { id: string; name: string; description: string; tags?: string[]; examples?: string[] }[];
  notes?: string[]; // extra lines for llms.txt
}

export const REGISTRATION_PATH = "/.well-known/agent-registration.json";
export const AGENT_CARD_PATH = "/.well-known/agent-card.json";
export const X402_MANIFEST_PATH = "/.well-known/x402";
export const LLMS_PATH = "/llms.txt";
export const OPENAPI_PATH = "/openapi.json";

const trim = (o: string) => o.replace(/\/$/, "");

export type RegistrationSpec = Omit<AgentSpec, "paid"> & Partial<Pick<AgentSpec, "paid">>;

export function erc8004Registration(spec: RegistrationSpec) {
  const origin = trim(spec.origin);
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: spec.name,
    description: spec.description,
    image: spec.image ?? `${origin}/logo.png`,
    services: [
      { name: "web", endpoint: origin },
      ...(spec.mcp ? [{ name: "MCP", endpoint: `${origin}${spec.mcp.path}`, version: spec.mcp.version }] : []),
      { name: "A2A", endpoint: `${origin}${AGENT_CARD_PATH}`, version: spec.a2aVersion ?? "0.3.0" },
      ...(spec.extraServices ?? []),
      ...(spec.sourceUrl ? [{ name: "source", endpoint: spec.sourceUrl, version: "1.0.0" }] : []),
    ],
    x402Support: true,
    active: true,
    supportedTrust: spec.supportedTrust ?? ["reputation"],
    registrations: spec.erc8004 ? [{ agentId: spec.erc8004.agentId, agentRegistry: `eip155:${spec.erc8004.chainId}:${spec.erc8004.registry}` }] : [],
    ...(spec.registrationExtra ?? {}),
  };
}

// Problems that would make a registration file unusable; [] when fine.
export function validateRegistration(file: any, expect?: { agentId?: number; registry?: string }): string[] {
  const p: string[] = [];
  if (file?.type !== "https://eips.ethereum.org/EIPS/eip-8004#registration-v1") p.push("type is not registration-v1");
  if (!file?.name) p.push("name is missing");
  if (file?.x402Support !== true) p.push("x402Support must be true");
  if (file?.active !== true) p.push("active must be true");
  if (!Array.isArray(file?.services) || !file.services.length) p.push("services is empty");
  if (typeof file?.image === "string" && !file.image.startsWith("https://")) p.push("image must be an https URL");
  if (expect?.agentId !== undefined && !(file?.registrations ?? []).some((r: any) => r.agentId === expect.agentId && (!expect.registry || String(r.agentRegistry).toLowerCase().endsWith(expect.registry.toLowerCase())))) {
    p.push(`no registration entry for agent ${expect.agentId}`);
  }
  return p;
}

export function a2aAgentCard(spec: AgentSpec) {
  const origin = trim(spec.origin);
  return {
    name: spec.name,
    description: spec.description,
    url: origin,
    protocolVersion: spec.a2aVersion ?? "0.3.0",
    ...(spec.image ? { iconUrl: spec.image } : {}),
    ...(spec.documentationUrl || spec.sourceUrl ? { documentationUrl: spec.documentationUrl ?? spec.sourceUrl } : {}),
    ...(spec.provider ? { provider: spec.provider } : {}),
    version: spec.version,
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: spec.skills ?? spec.paid.map((e) => ({
      id: e.path.replace(/^\//, "").replace(/[^a-z0-9]+/gi, "-") || "root",
      name: `${e.summary} (paid, $${e.priceUsd})`,
      description: `${e.description ?? e.summary} Paid per request over x402: $${e.priceUsd}.`,
      tags: ["x402", ...new Set(e.accepts.map((a) => a.network))],
      examples: [e.example ?? `${e.method} ${origin}${e.path}`],
    })),
  };
}

export function x402Manifest(spec: AgentSpec) {
  const origin = trim(spec.origin);
  const networks = [...new Set(spec.paid.flatMap((e) => e.accepts.map((a) => a.network)))];
  return {
    x402Version: 2,
    name: spec.name,
    description: spec.description,
    resources: spec.paid.map((e) => ({
      resource: `${origin}${e.path}`,
      type: "http",
      method: e.method,
      description: e.description ?? e.summary,
      mimeType: e.mimeType ?? "application/json",
      accepts: e.accepts.map((a) => ({
        scheme: a.scheme,
        network: a.network,
        amount: a.price.amount,
        asset: a.price.asset,
        payTo: a.payTo,
        maxTimeoutSeconds: 300,
        extra: a.price.extra,
      })),
    })),
    freeResources: (spec.free ?? []).map((f) => ({ resource: `${origin}${f.path}`, description: f.summary })),
    networks,
    ...(spec.sourceUrl ? { docs: spec.sourceUrl } : {}),
  };
}

export function llmsTxt(spec: AgentSpec) {
  const origin = trim(spec.origin);
  const first = spec.paid[0];
  return [
    `# ${spec.name}`,
    "",
    `> ${spec.description}`,
    "",
    "## Paid (x402)",
    ...spec.paid.map((e) => `- [${e.summary}](${origin}${e.path}): ${e.method}, $${e.priceUsd} per request over x402 (${[...new Set(e.accepts.map((a) => a.network))].join(", ")}).${e.description ? ` ${e.description}` : ""}`),
    ...(first ? ["", "## How to pay", `- \`curl -i ${origin}${first.path}\` answers 402 with the x402 v2 terms (also base64 in the PAYMENT-REQUIRED header). Any x402 client signs an EIP-3009 authorization and retries; the buyer pays no gas.`] : []),
    ...(spec.free?.length ? ["", "## Free", ...spec.free.map((f) => `- [${f.summary}](${origin}${f.path})`)] : []),
    "",
    "## Discovery",
    `- [ERC-8004 registration](${origin}${REGISTRATION_PATH}), [A2A agent card](${origin}${AGENT_CARD_PATH}), [x402 manifest](${origin}${X402_MANIFEST_PATH}), [OpenAPI](${origin}${OPENAPI_PATH})${spec.mcp ? `, MCP: ${origin}${spec.mcp.path}` : ""}.`,
    ...(spec.notes?.length ? ["", "## Notes", ...spec.notes.map((n) => `- ${n}`)] : []),
    ...(spec.sourceUrl ? ["", "## Source", `- ${spec.sourceUrl}`] : []),
    "",
  ].join("\n");
}

export function openApiDocument(spec: AgentSpec) {
  const origin = trim(spec.origin);
  const paths: Record<string, any> = {};
  for (const e of spec.paid) {
    const op: any = {
      summary: `Paid ($${e.priceUsd} over x402): ${e.summary}`,
      ...(e.description ? { description: e.description } : {}),
      ...(e.query?.length ? { parameters: e.query.map((q) => ({ name: q.name, in: "query", required: !!q.required, schema: { type: "string", ...(q.example ? { example: q.example } : {}) }, ...(q.description ? { description: q.description } : {}) })) } : {}),
      ...(e.bodySchema ? { requestBody: { required: true, content: { "application/json": { schema: e.bodySchema } } } } : {}),
      responses: {
        "200": { description: "Paid response", content: { [e.mimeType ?? "application/json"]: { schema: e.responseSchema ?? { type: "object" } } } },
        "402": { description: "Payment required: x402 v2 terms in the body and the PAYMENT-REQUIRED header" },
      },
      security: [{ x402: [] }],
      "x-x402": { priceUsd: e.priceUsd, accepts: e.accepts },
    };
    (paths[e.path] ??= {})[e.method.toLowerCase()] = op;
  }
  for (const f of spec.free ?? []) {
    (paths[f.path] ??= {})[(f.method ?? "GET").toLowerCase()] = { summary: `Free: ${f.summary}`, security: [], responses: { "200": { description: "OK" } } };
  }
  return {
    openapi: "3.1.0",
    info: { title: spec.name, version: spec.version, description: spec.description },
    servers: [{ url: origin }],
    components: { securitySchemes: { x402: { type: "apiKey", in: "header", name: "PAYMENT-SIGNATURE", description: "x402 v2 payment payload (base64). Send the request without it first to get the terms." } } },
    paths,
  };
}

export interface DiscoveryFile {
  contentType: string;
  body: string;
}

// Every file, keyed by path, ready to serve.
export function discoveryFiles(spec: AgentSpec): Record<string, DiscoveryFile> {
  const json = (v: unknown): DiscoveryFile => ({ contentType: "application/json", body: JSON.stringify(v, null, 2) });
  return {
    [REGISTRATION_PATH]: json(erc8004Registration(spec)),
    [AGENT_CARD_PATH]: json(a2aAgentCard(spec)),
    [X402_MANIFEST_PATH]: json(x402Manifest(spec)),
    [LLMS_PATH]: { contentType: "text/plain; charset=utf-8", body: llmsTxt(spec) },
    [OPENAPI_PATH]: json(openApiDocument(spec)),
  };
}
