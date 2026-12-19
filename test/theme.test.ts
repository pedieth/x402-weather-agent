// Light theme + toggle on every HTML page; the dark theme keeps the original
// palette; JSON answers are unchanged. Offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator } from "./helpers.js";
setTestEnv("mainnet");
const { createApp } = await import("../src/app.js");
const { PAGE_CSS } = await import("../src/landing.js");
const T = await import("../src/theme.js");

const app = createApp({
  facilitator: mockFacilitator("eip155:42220").facilitator,
  briefing: async (city: string) => ({ city }),
  scoreboard: async () => ({ scoreboard: { updatedAt: "2026-12-19T00:00:00.000Z", model: "m", scoring: "", totals: { markets: 0, agentBrier: null, marketBrier: null, agentWins: 0, marketWins: 0, ties: 0, agentFavoriteHits: 0, marketFavoriteHits: 0 }, byModel: [], days: [], resolved: [], pending: [], snapshots: [], timeSource: "", storage: "", disclaimer: "" }, source: "test", fetchedAt: "2026-12-19T00:00:00.000Z", stale: false }) as any,
  status: async () => null as any,
  ledger: async () => null as any,
});
const html = { accept: "text/html" };
const PAGES = ["/", "/terms", "/scoreboard", "/minipay"];

test("every HTML page: pre-paint theme script in <head> before the CSS, toggle first in <body>, accessible label", async () => {
  for (const p of PAGES) {
    const body = await (await app.request(p, { headers: html })).text();
    const head = body.slice(0, body.indexOf("</head>"));
    assert.ok(head.includes(T.THEME_HEAD_SCRIPT), `${p}: head script`);
    assert.ok(head.indexOf(T.THEME_HEAD_SCRIPT) < head.indexOf("<style>"), `${p}: before the stylesheet`);
    assert.match(body, /<body>\n<button type="button" class="theme-toggle" id="theme-toggle" aria-label="Switch to light theme"/, p);
    assert.equal((body.match(/id="theme-toggle"/g) ?? []).length, 1, p);
    assert.match(body, /\.theme-toggle:focus-visible\{outline:2px solid var\(--accent\)/, p);
    assert.match(body, /prefers-color-scheme: light/, p);
  }
});

test("dark theme = the original palette; light theme only overrides variables", () => {
  assert.ok(PAGE_CSS.startsWith(":root{--bg:#0f1115;--card:#171a21;--line:#262b35;--text:#e8eaed;--muted:#9aa3b2;--accent:#35d07f;--accent2:#fcff52;"));
  // Former hard-coded dark colours are now variables with the same dark values.
  for (const [v, c] of [["--on-accent", "#0b0d10"], ["--pre-bg", "#0b0d10"], ["--pre-text", "#cfd6e0"], ["--warn-bg", "#1f1a0b"], ["--warn-text", "#f3dc8a"], ["--err", "#ff8a80"]])
    assert.ok(PAGE_CSS.slice(0, PAGE_CSS.indexOf("}")).includes(`${v}:${c}`), v);
  assert.match(T.THEME_CSS, /:root\[data-theme="light"\]\{--bg:#f5f6f8;/);
  assert.match(T.THEME_CSS, /:root:not\(\[data-theme="dark"\]\)/);
});

// WCAG relative luminance contrast.
const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const light = Object.fromEntries([...T.THEME_CSS.matchAll(/:root\[data-theme="light"\]\{([^}]*)\}/g)][0][1].split(";").map((kv) => kv.split(":")));

test("light palette contrast: text, muted, links and accents at least 4.5:1 (AA)", () => {
  for (const bg of [light["--bg"], light["--card"]]) {
    for (const fg of ["--text", "--muted", "--accent", "--accent2"]) assert.ok(contrast(light[fg], bg) >= 4.5, `${fg} on ${bg}: ${contrast(light[fg], bg).toFixed(2)}`);
  }
  assert.ok(contrast(light["--on-accent"], light["--accent"]) >= 4.5, "button text on accent");
  assert.ok(contrast(light["--pre-text"], light["--pre-bg"]) >= 4.5);
  assert.ok(contrast(light["--warn-text"], light["--warn-bg"]) >= 4.5);
  assert.ok(contrast(light["--err"], light["--bg"]) >= 4.5);
  // The dark accents would not be readable on white, hence the light overrides.
  assert.ok(contrast("#35d07f", "#ffffff") < 3 && contrast("#fcff52", "#ffffff") < 1.5);
});

test("JSON answers carry no theme markup", async () => {
  for (const p of ["/", "/scoreboard", "/health"]) {
    const t = await (await app.request(p, { headers: { accept: "application/json" } })).text();
    assert.ok(!/theme-toggle|data-theme|<script/.test(t), p);
  }
});

test("storage access is guarded (MiniPay webviews may have none)", () => {
  assert.match(T.THEME_HEAD_SCRIPT, /try\{t=localStorage\.getItem\(k\)\}catch\(e\)\{\}/);
  assert.match(T.THEME_TOGGLE, /try\{localStorage\.setItem\(k,next\)\}catch\(e\)\{\}/);
});
