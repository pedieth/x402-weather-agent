import { test } from "node:test";
import assert from "node:assert/strict";
import { landingHtml } from "../src/landing.js";

const base = { network: "eip155:8453", payTo: "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51", cities: ["NYC"], mainnet: true, baseUrl: "https://example.test" };

test("landing badge names Base and Celo in their own colours, no comma", () => {
  const html = landingHtml({ ...base, basePayments: true });
  assert.match(html, /<b>Live<\/b> on <span class="net-base">Base<\/span> and <span class="net-celo">Celo<\/span>/);
  assert.doesNotMatch(html, /Base, Celo/);
  assert.match(html, /\.net-base\{color:var\(--net-base/);
});

test("landing badge without Base payments is unchanged", () => {
  assert.match(landingHtml({ ...base, basePayments: false }), /<b>Live<\/b> on Celo mainnet/);
});
