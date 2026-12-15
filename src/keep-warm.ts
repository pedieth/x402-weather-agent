// Keep-warm: the hosted service pings its own public URL so a Render free
// instance does not go to sleep.
//
// A Render free web service spins down after 15 minutes without inbound
// traffic, and the next request then waits for a cold start (5-60 s). A request
// from the instance to its own public onrender.com address goes out through
// Render's edge and comes back in as inbound traffic, so a ping every 10
// minutes keeps it awake. It is cheap: GET /health makes no upstream call and
// is not counted in /stats.
//
// .github/workflows/keep-warm.yml does the same from GitHub Actions, but GitHub
// starts scheduled runs late or not at all under load (2 runs of the
// every-10-minutes schedule in two days, Dec 2026), so it only helps wake an
// instance that is already asleep. This in-process timer is what keeps it up.
//
// Render's free tier includes 750 instance-hours a month per workspace; one
// always-on service uses about 744 in a 31-day month. If the workspace runs
// other free services, set KEEP_WARM=off.
//
// Env:
//   KEEP_WARM            off | 0 | false disables it (default: on)
//   KEEP_WARM_URL        base URL to ping (default: RENDER_EXTERNAL_URL, which
//                        Render sets; unset outside Render, so local runs and
//                        tests never ping)
//   KEEP_WARM_MINUTES    1-14, default 10 (Render sleeps after 15 idle minutes)

export const KEEP_WARM_DEFAULT_MINUTES = 10;
export const KEEP_WARM_PATH = "/health";
export const KEEP_WARM_TIMEOUT_MS = 30_000;
// Marks the ping so it can be told apart from real traffic in logs.
export const KEEP_WARM_USER_AGENT = "x402-weather-agent-keep-warm/1";

export interface KeepWarmConfig {
  url: string; // full URL of the route pinged
  intervalMs: number;
}

// Pure: reads the config from an env object. Undefined = do not run.
export function keepWarmConfig(env: Record<string, string | undefined> = process.env): KeepWarmConfig | undefined {
  const flag = (env.KEEP_WARM ?? "").trim().toLowerCase();
  if (flag === "off" || flag === "0" || flag === "false" || flag === "no") return undefined;
  const base = (env.KEEP_WARM_URL ?? env.RENDER_EXTERNAL_URL ?? "").trim();
  if (!base) return undefined;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const minutes = Number(env.KEEP_WARM_MINUTES ?? KEEP_WARM_DEFAULT_MINUTES);
  const m = Number.isFinite(minutes) ? Math.min(14, Math.max(1, minutes)) : KEEP_WARM_DEFAULT_MINUTES;
  return { url: new URL(KEEP_WARM_PATH, url.origin).toString(), intervalMs: Math.round(m * 60_000) };
}

export interface KeepWarmHandle {
  stop(): void;
  ping(): Promise<boolean>; // one ping now; true when it answered 2xx
  readonly config: KeepWarmConfig;
}

// Starts the timer. The timer is unref'd, so it never keeps a process alive on
// its own. Failures are logged (at most one line per failure streak) and never
// thrown.
export function startKeepWarm(
  config: KeepWarmConfig | undefined = keepWarmConfig(),
  deps: { fetch?: typeof fetch; log?: (msg: string) => void; setInterval?: typeof setInterval; clearInterval?: typeof clearInterval } = {},
): KeepWarmHandle | undefined {
  if (!config) return undefined;
  const doFetch = deps.fetch ?? fetch;
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const setI = deps.setInterval ?? setInterval;
  const clearI = deps.clearInterval ?? clearInterval;
  let failing = false;
  let inflight = false;
  const ping = async (): Promise<boolean> => {
    if (inflight) return false; // never stack pings behind a slow one
    inflight = true;
    try {
      const res = await doFetch(config.url, { headers: { "user-agent": KEEP_WARM_USER_AGENT, "cache-control": "no-cache" }, signal: AbortSignal.timeout(KEEP_WARM_TIMEOUT_MS) });
      await res.body?.cancel().catch(() => {});
      if (!res.ok) throw new Error(`answered ${res.status}`);
      if (failing) log(`keep-warm: ${config.url} answering again`);
      failing = false;
      return true;
    } catch (e: any) {
      if (!failing) log(`keep-warm: ping ${config.url} failed (${String(e?.message ?? e).slice(0, 120)}); will keep trying every ${Math.round(config.intervalMs / 60_000)} min`);
      failing = true;
      return false;
    } finally {
      inflight = false;
    }
  };
  const timer: any = setI(() => void ping(), config.intervalMs);
  timer?.unref?.();
  log(`keep-warm: pinging ${config.url} every ${Math.round(config.intervalMs / 60_000)} min (KEEP_WARM=off disables)`);
  return { stop: () => clearI(timer), ping, config };
}
