// Keep-warm self-ping (src/keep-warm.ts): config from env, timer, logging. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { keepWarmConfig, startKeepWarm, KEEP_WARM_USER_AGENT } from "../src/keep-warm.js";

test("keepWarmConfig: off outside Render, on with RENDER_EXTERNAL_URL, KEEP_WARM=off disables", () => {
  assert.equal(keepWarmConfig({}), undefined);
  assert.deepEqual(keepWarmConfig({ RENDER_EXTERNAL_URL: "https://x402-weather-agent.onrender.com" }), { url: "https://x402-weather-agent.onrender.com/health", intervalMs: 600_000 });
  for (const off of ["off", "0", "false", "OFF", " no "]) assert.equal(keepWarmConfig({ KEEP_WARM: off, RENDER_EXTERNAL_URL: "https://a.onrender.com" }), undefined, off);
  // KEEP_WARM_URL wins; a path on it is ignored (always /health on that origin).
  assert.equal(keepWarmConfig({ KEEP_WARM_URL: "https://b.example/x/y", RENDER_EXTERNAL_URL: "https://a.onrender.com" })!.url, "https://b.example/health");
  assert.equal(keepWarmConfig({ KEEP_WARM_URL: "not a url" }), undefined);
  assert.equal(keepWarmConfig({ KEEP_WARM_URL: "ftp://a.example" }), undefined);
});

test("keepWarmConfig: interval clamped to 1-14 minutes (Render sleeps after 15)", () => {
  const at = (m: string) => keepWarmConfig({ RENDER_EXTERNAL_URL: "https://a.onrender.com", KEEP_WARM_MINUTES: m })!.intervalMs;
  assert.equal(at("12"), 720_000);
  assert.equal(at("60"), 14 * 60_000);
  assert.equal(at("0"), 60_000);
  assert.equal(at("abc"), 600_000);
});

test("startKeepWarm: nothing without config; pings /health on the interval with an unref'd timer", async () => {
  assert.equal(startKeepWarm(undefined), undefined);
  const calls: any[] = [];
  const logs: string[] = [];
  let tick: (() => void) | undefined;
  let interval = 0;
  let unrefd = false;
  let cleared = false;
  const h = startKeepWarm(
    { url: "https://a.onrender.com/health", intervalMs: 600_000 },
    {
      fetch: (async (u: any, init: any) => {
        calls.push({ u: String(u), ua: init.headers["user-agent"] });
        return new Response("{}", { status: 200 });
      }) as any,
      log: (m) => logs.push(m),
      setInterval: ((fn: () => void, ms: number) => {
        tick = fn;
        interval = ms;
        return { unref: () => (unrefd = true) };
      }) as any,
      clearInterval: (() => (cleared = true)) as any,
    },
  )!;
  assert.equal(interval, 600_000);
  assert.ok(unrefd, "timer must not keep the process alive");
  assert.equal(calls.length, 0, "no ping at start (the instance was just woken)");
  tick!();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, [{ u: "https://a.onrender.com/health", ua: KEEP_WARM_USER_AGENT }]);
  assert.match(logs[0], /every 10 min/);
  h.stop();
  assert.ok(cleared);
});

test("startKeepWarm: failures never throw, log once per streak, recovery logged", async () => {
  const logs: string[] = [];
  let status = 503;
  let throwIt = false;
  const h = startKeepWarm(
    { url: "https://a.onrender.com/health", intervalMs: 600_000 },
    {
      fetch: (async () => {
        if (throwIt) throw new Error("ECONNRESET");
        return new Response("x", { status });
      }) as any,
      log: (m) => logs.push(m),
      setInterval: (() => ({})) as any,
      clearInterval: (() => {}) as any,
    },
  )!;
  assert.equal(await h.ping(), false);
  throwIt = true;
  assert.equal(await h.ping(), false);
  assert.equal(logs.filter((l) => /failed/.test(l)).length, 1, "one line per failure streak");
  throwIt = false;
  status = 200;
  assert.equal(await h.ping(), true);
  assert.ok(logs.some((l) => /answering again/.test(l)));
  assert.equal(await h.ping(), true);
  assert.equal(logs.filter((l) => /answering again/.test(l)).length, 1);
});

test("startKeepWarm: a slow ping is not stacked", async () => {
  let release!: () => void;
  let n = 0;
  const h = startKeepWarm(
    { url: "https://a.onrender.com/health", intervalMs: 600_000 },
    {
      fetch: (async () => {
        n++;
        await new Promise<void>((r) => (release = r));
        return new Response("{}", { status: 200 });
      }) as any,
      log: () => {},
      setInterval: (() => ({})) as any,
      clearInterval: (() => {}) as any,
    },
  )!;
  const first = h.ping();
  assert.equal(await h.ping(), false);
  release();
  assert.equal(await first, true);
  assert.equal(n, 1);
});
