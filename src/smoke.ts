// Live smoke test: checks the deployed service end to end without paying.
// Guards against regressions that unit tests cannot see (proxy, env, deploy).
// Run: npx tsx src/smoke.ts [baseUrl]   (default: the public Render URL)
const base = (process.argv[2] ?? process.env.SMOKE_URL ?? "https://x402-weather-agent.onrender.com").replace(/\/$/, "");
const USDC = "0xceba9300f2b948710d2653dd7b07f33a8b32118c";
const USDT = "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e";
const PAY_TO = "0x604052c4c5e1b179b24f470ac9ebdfcc2e8adc51";
// Paid routes offer Celo (USDC, USDT) and, since the Base-first release, Base
// USDC too, at the same price to the same wallet. Celo must always be offered.
const CELO = "eip155:42220";
const PAID_NETWORKS = [CELO, "eip155:8453"];
const onPaidNetworks = (acc: any[]) => acc.some((a) => a.network === CELO) && acc.every((a) => PAID_NETWORKS.includes(a.network));

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed++;
}
const get = (path: string, headers: Record<string, string> = {}) =>
  fetch(base + path, { headers, signal: AbortSignal.timeout(90_000) });

const health = await get("/health");
check("GET /health is 200", health.status === 200, String(health.status));

const info = await get("/", { accept: "application/json" });
const infoBody: any = await info.json().catch(() => ({}));
check("GET / returns JSON to agents", info.status === 200 && infoBody.service === "x402-weather-agent");
check("service info lists USDC and USDT", /USDC/.test(infoBody.price ?? "") && /USDT/.test(infoBody.price ?? ""), infoBody.price);
check("service info payTo is the agent wallet", String(infoBody.payTo).toLowerCase() === PAY_TO);
check("service info lists 16 cities", Array.isArray(infoBody.cities) && infoBody.cities.length === 16);

// Free routes (settlement checker, any-city weather).
const cities = await get("/settlement/cities");
const citiesBody: any = await cities.json().catch(() => ({}));
check("GET /settlement/cities lists 40+ markets", cities.status === 200 && Number(citiesBody.count) >= 40, `${cities.status} ${citiesBody.count}`);
const today = await get("/settlement/today");
const todayBody: any = await today.json().catch(() => ({}));
check("GET /settlement/today reports markets with stations and observations", today.status === 200 && todayBody.count >= 20 && todayBody.markets.every((m: any) => m.settlement?.station?.id && Array.isArray(m.brackets)), `${today.status} ${todayBody.count}`);
check("settlement payloads carry the disclaimer and no payment header", /not financial advice/i.test(todayBody.disclaimer ?? "") && !today.headers.get("payment-required"));
const london = await get("/settlement?city=London");
check("GET /settlement?city=London names EGLC", london.status === 200 && (await london.json().catch(() => ({})) as any).report?.settlement?.station?.id === "EGLC");
const wx = await get("/weather?city=Lagos");
const wxBody: any = await wx.json().catch(() => ({}));
check("GET /weather?city=Lagos answers free with MET Norway attribution", wx.status === 200 && wxBody.location?.country === "NG" && /MET Norway/.test(wxBody.attribution ?? ""), String(wx.status));

const page = await get("/", { accept: "text/html" });
const html = await page.text();
check("GET / returns the landing page to browsers", /text\/html/.test(page.headers.get("content-type") ?? "") && html.includes("x402 Weather Agent"));

const challenge = await get("/briefing?city=NYC");
check("GET /briefing without payment is 402", challenge.status === 402, String(challenge.status));
const header = challenge.headers.get("payment-required");
let req: any = {};
try {
  req = JSON.parse(Buffer.from(header ?? "", "base64").toString("utf8"));
} catch {}
check("402 uses x402 v2", req.x402Version === 2);
check("402 resource URL is https", String(req.resource?.url ?? "").startsWith("https://"), req.resource?.url);
const accepts: any[] = req.accepts ?? [];
const assets = accepts.map((a) => String(a.asset).toLowerCase());
check("402 offers USDC and USDT", assets.includes(USDC) && assets.includes(USDT), assets.join(","));
check("402 price is $0.01 to the agent wallet", accepts.length > 0 && accepts.every((a) => a.amount === "10000" && String(a.payTo).toLowerCase() === PAY_TO) && onPaidNetworks(accepts));

const bad = await get("/briefing?city=Gotham");
check("unknown city is a free 400, not a 402", bad.status === 400 && !bad.headers.get("payment-required"), String(bad.status));

const lower = await get("/briefing?city=london");
check("city names are case-insensitive", lower.status === 402, String(lower.status));

const mp = await get("/minipay", { accept: "text/html" });
await mp.text();
check("GET /minipay is 200 HTML", mp.status === 200 && /text\/html/.test(mp.headers.get("content-type") ?? ""), String(mp.status));
check("landing links to /minipay", html.includes('href="/minipay"'));
const bogus = await fetch(base + "/minipay/briefing", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ tx: "0x" + "0".repeat(63) + "1", city: "NYC" }),
  signal: AbortSignal.timeout(90_000),
});
const bogusBody: any = await bogus.json().catch(() => ({}));
check("POST /minipay/briefing with an unknown tx is a clean 404", bogus.status === 404 && typeof bogusBody.error === "string", `${bogus.status} ${bogusBody.error ?? ""}`);

// Polymarket market brief: 402 with $0.03 USDC + USDT, discovery metadata, free 400 for cities without a market.
const mb = await get("/market-brief?city=NYC");
check("GET /market-brief without payment is 402", mb.status === 402, String(mb.status));
let mbReq: any = {};
try {
  mbReq = JSON.parse(Buffer.from(mb.headers.get("payment-required") ?? "", "base64").toString("utf8"));
} catch {}
const mbAccepts: any[] = mbReq.accepts ?? [];
check("market-brief 402 offers USDC and USDT", [USDC, USDT].every((t) => mbAccepts.some((a) => String(a.asset).toLowerCase() === t)));
check("market-brief price is $0.03 exact to the agent wallet", mbAccepts.length > 0 && mbAccepts.every((a) => a.amount === "30000" && a.scheme === "exact" && String(a.payTo).toLowerCase() === PAY_TO) && onPaidNetworks(mbAccepts));
check("market-brief 402 resource URL is https", String(mbReq.resource?.url ?? "").startsWith("https://"), mbReq.resource?.url);
check("market-brief 402 carries bazaar discovery and the builder code", !!mbReq.extensions?.bazaar && (() => {
  const bc = mbReq.extensions?.["builder-code"]?.info ?? {};
  const s = Array.isArray(bc.s) ? bc.s : bc.s ? [bc.s] : [];
  const listsBase = mbAccepts.some((a) => a.network === "eip155:8453");
  // Base listed: Base Builder Code (bc_...) as app code, Celo code kept as service code.
  return listsBase ? /^bc_[a-z0-9]+$/.test(String(bc.a)) && s.includes("celo_94e8e232cbb1") : bc.a === "celo_94e8e232cbb1";
})());
const mbBad = await get("/market-brief?city=Boston");
check("market-brief for a city without a market is a free 400", mbBad.status === 400 && !mbBad.headers.get("payment-required"), String(mbBad.status));

// Weather Agent vs Market: paid /signal routes (402, $0.05 / $0.02), free 400 for a bad id, free /scoreboard.
const nyTomorrow = (() => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const d = new Date(Date.parse(`${today}T12:00:00Z`) + 86400_000);
  const month = d.toLocaleString("en-US", { month: "long", timeZone: "UTC" }).toLowerCase();
  return `highest-temperature-in-nyc-on-${month}-${d.getUTCDate()}-${d.getUTCFullYear()}`;
})();
for (const [path, amount] of [["/signal/weather-markets", "50000"], [`/signal/${nyTomorrow}`, "20000"]] as const) {
  const r = await get(path);
  let rq: any = {};
  try {
    rq = JSON.parse(Buffer.from(r.headers.get("payment-required") ?? "", "base64").toString("utf8"));
  } catch {}
  const acc: any[] = rq.accepts ?? [];
  check(`GET ${path} without payment is 402`, r.status === 402, String(r.status));
  check(`${path.startsWith("/signal/weather") ? "signals" : "signal"} 402: $${Number(amount) / 1e6} exact, USDC and USDT, to the agent wallet`, acc.length > 0 && [USDC, USDT].every((t) => acc.some((a) => String(a.asset).toLowerCase() === t)) && acc.every((a) => a.amount === amount && a.scheme === "exact" && String(a.payTo).toLowerCase() === PAY_TO) && onPaidNetworks(acc));
  check(`${path.split("/")[2].slice(0, 15)} 402 resource is https and says not financial advice`, String(rq.resource?.url ?? "").startsWith("https://") && /Not financial advice/.test(rq.resource?.description ?? "") && /Not affiliated with Polymarket/.test(rq.resource?.description ?? ""));
}
const sigBad = await get("/signal/highest-temperature-in-boston-on-january-1-2027");
check("signal for a city without a market is a free 400", sigBad.status === 400 && !sigBad.headers.get("payment-required"), String(sigBad.status));
const sbJson: any = await (await get("/scoreboard", { accept: "application/json" })).json().catch(() => ({}));
check("GET /scoreboard JSON has totals and the disclaimers", !!sbJson.totals && typeof sbJson.totals.markets === "number" && /Not financial advice/.test(sbJson.disclaimer ?? "") && /Not affiliated with Polymarket/.test(sbJson.disclaimer ?? ""), sbJson.note ?? `markets=${sbJson.totals?.markets}`);
const sbPage = await get("/scoreboard", { accept: "text/html" });
const sbHtml = await sbPage.text();
check("GET /scoreboard renders HTML with yesterday's result and disclaimers", sbPage.status === 200 && sbHtml.includes("Weather Agent vs Market") && sbHtml.includes("Yesterday") && sbHtml.includes("Not financial advice") && sbHtml.includes("Not affiliated with Polymarket"), String(sbPage.status));

// MCP over Streamable HTTP: free and paid tools listed; a paid tool without payment returns x402 requirements.
const rpc = (body: unknown) =>
  fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) }).then((r) => r.json() as Promise<any>).catch(() => ({}));
const tools: string[] = ((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result?.tools ?? []).map((t: any) => t.name);
// Free tools are accepted under either name: the original hyphenated ones
// (list-cities, ...) and the snake_case ones added beside them, so this passes
// against a deploy from before or after the aliases.
const FREE_TOOL_NAMES = [["list-cities", "list_cities"], ["sample-briefing", "sample_briefing"], ["payment-info", "payment_info"]];
const freeTool = (names: string[]) => names.find((n) => tools.includes(n));
check("MCP lists free and paid tools", FREE_TOOL_NAMES.every((n) => !!freeTool(n)) && ["get_weather_briefing", "get_market_brief"].every((t) => tools.includes(t)), tools.join(","));
const listCitiesName = freeTool(FREE_TOOL_NAMES[0]);
if (listCitiesName) {
  const lc = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: listCitiesName, arguments: {} } });
  check(`MCP free tool ${listCitiesName} answers without payment`, !!lc.result && lc.result.isError !== true && (lc.result.content ?? []).length > 0);
}
const paidCall = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_market_brief", arguments: { city: "NYC" } } });
const pr = paidCall.result?.structuredContent;
// Since v1.3.0 the MCP tier answers paid tools free up to MCP_FREE_DAILY_LIMIT
// calls a day per client; after that (or with the tier off) it must ask for
// x402 at $0.03. Either is correct; anything else is a regression.
let paidText: any = {};
try {
  paidText = JSON.parse(paidCall.result?.content?.[0]?.text ?? "{}");
} catch {}
const freeTierAnswer = paidCall.result?.isError !== true && paidText?.freeTier?.price === "free" && Number(paidText.freeTier.dailyLimit) > 0 && !!paidText.market;
const x402Answer = paidCall.result?.isError === true && pr?.x402Version === 2 && (pr?.accepts ?? []).length > 0 && pr.accepts.every((a: any) => a.amount === "30000");
check("MCP paid tool without payment: free-tier brief or x402 requirements ($0.03)", freeTierAnswer || x402Answer, freeTierAnswer ? "free tier" : x402Answer ? "x402" : JSON.stringify(paidCall).slice(0, 200));

// /status (PR #18, #21): the session must not be expired, and an already-paid job keeps the payment time,
// not the time of the check after a restart. Read-only; lastJob is null right after a boot, which is fine.
const st: any = await (await get("/status")).json().catch(() => ({}));
check("GET /status has a session that is not expired", st.session && st.session.expired === false, st.session?.expiresAt);
if (st.session?.warning) console.log(`warn ${st.session.warning}`);
const lj = st.lastJob;
check("lastJob.at is the payment time, not the check time (PR #21)", !lj || lj.status !== "already-paid" || !lj.checkedAt || lj.at !== lj.checkedAt, lj ? `at=${lj.at} checkedAt=${lj.checkedAt}` : "no job yet");

const card: any = await (await get("/.well-known/agent-card.json")).json().catch(() => ({}));
check("agent card lists the market-brief skill", (card.skills ?? []).some((s: any) => s.id === "market-brief") && card.identity?.agentId === 10170);
check("agent card lists the signal and scoreboard skills", ["weather-market-signal", "scoreboard"].every((id) => (card.skills ?? []).some((s: any) => s.id === id)));
const reg: any = await (await get("/.well-known/agent-registration.json")).json().catch(() => ({}));
check("ERC-8004 registration file is served", reg.x402Support === true && reg.active === true && (reg.services ?? []).some((s: any) => s.name === "MCP"));

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
