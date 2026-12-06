// Live smoke test: checks the deployed service end to end without paying.
// Guards against regressions that unit tests cannot see (proxy, env, deploy).
// Run: npx tsx src/smoke.ts [baseUrl]   (default: the public Render URL)
const base = (process.argv[2] ?? process.env.SMOKE_URL ?? "https://x402-weather-agent.onrender.com").replace(/\/$/, "");
const USDC = "0xceba9300f2b948710d2653dd7b07f33a8b32118c";
const USDT = "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e";
const PAY_TO = "0x604052c4c5e1b179b24f470ac9ebdfcc2e8adc51";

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
check("service info lists 12 cities", Array.isArray(infoBody.cities) && infoBody.cities.length === 12);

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
check("402 price is $0.01 to the agent wallet", accepts.length > 0 && accepts.every((a) => a.amount === "10000" && String(a.payTo).toLowerCase() === PAY_TO && a.network === "eip155:42220"));

const bad = await get("/briefing?city=Atlantis");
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

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
