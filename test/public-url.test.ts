// The 402 `resource` URL must be the public https URL when the app runs behind
// a TLS-terminating proxy (Render), and stay unchanged for local dev.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTestEnv, mockFacilitator, decodeHeader } from "./helpers.js";

setTestEnv("mainnet");
delete process.env.PUBLIC_BASE_URL;
const { createApp } = await import("../src/app.js");
const { publicUrl } = await import("../src/public-url.js");

const fakeBriefing = async (city: string) => ({ city });

test("402 resource URL uses X-Forwarded-Proto and X-Forwarded-Host behind a proxy", async () => {
  const { facilitator } = mockFacilitator("eip155:42220");
  const app = createApp({ facilitator, briefing: fakeBriefing });

  // What Render forwards: plain http inside, original scheme and host in headers.
  const proxied = await app.request("http://x402-weather-agent.onrender.com/briefing?city=NYC", {
    headers: { "x-forwarded-proto": "https", "x-forwarded-host": "x402-weather-agent.onrender.com" },
  });
  assert.equal(proxied.status, 402);
  assert.equal(
    decodeHeader(proxied.headers.get("payment-required")).resource.url,
    "https://x402-weather-agent.onrender.com/briefing?city=NYC",
  );

  // Local dev: no proxy headers, URL is left as received.
  const local = await app.request("http://localhost:3000/briefing?city=NYC");
  assert.equal(local.status, 402);
  assert.equal(decodeHeader(local.headers.get("payment-required")).resource.url, "http://localhost:3000/briefing?city=NYC");
});

test("publicUrl falls back to PUBLIC_BASE_URL and ignores invalid header values", () => {
  const req = (headers: Record<string, string> = {}) =>
    new Request("http://10.0.0.5:10000/briefing?city=Miami", { headers });

  assert.equal(publicUrl(req(), "https://example.com"), "https://example.com/briefing?city=Miami");
  assert.equal(publicUrl(req(), undefined), "http://10.0.0.5:10000/briefing?city=Miami");
  assert.equal(publicUrl(req(), "not a url"), "http://10.0.0.5:10000/briefing?city=Miami");
  // Proxy chains append values; the first one is the client's.
  assert.equal(
    publicUrl(req({ "x-forwarded-proto": "https, http", "x-forwarded-host": "example.com, internal" })),
    "https://example.com/briefing?city=Miami",
  );
  // Garbage in the headers is ignored rather than trusted.
  assert.equal(
    publicUrl(req({ "x-forwarded-proto": "javascript", "x-forwarded-host": "evil.com/path" }), undefined),
    "http://10.0.0.5:10000/briefing?city=Miami",
  );
});
