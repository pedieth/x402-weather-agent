// Public URL of an incoming request, as the client sees it.
//
// Behind a TLS-terminating proxy (Render, a load balancer) the app receives
// plain http, so the request URL reads http://host/... even though clients
// called https://. The x402 middleware puts that URL in the `resource` field
// of the 402 response, so it is rebuilt here from the proxy headers.
//
// Order: X-Forwarded-Proto / X-Forwarded-Host, then PUBLIC_BASE_URL, then the
// request URL unchanged (local dev).

const PROTO = /^https?$/;
const HOST = /^[A-Za-z0-9.-]+(:\d{1,5})?$/;

// Proxies may append to these headers ("https, http"); the first value is the client's.
const first = (v: string | null) => (v ? v.split(",")[0]!.trim() : "");

export function publicUrl(req: Request, publicBaseUrl: string | undefined = process.env.PUBLIC_BASE_URL): string {
  const url = new URL(req.url);

  const proto = first(req.headers.get("x-forwarded-proto")).toLowerCase();
  const host = first(req.headers.get("x-forwarded-host"));
  if (PROTO.test(proto) || HOST.test(host)) {
    const scheme = PROTO.test(proto) ? proto : url.protocol.slice(0, -1);
    return withOrigin(url, `${scheme}://${HOST.test(host) ? host : url.host}`);
  }

  if (publicBaseUrl) {
    try {
      return withOrigin(url, new URL(publicBaseUrl).origin);
    } catch {
      // Ignore a malformed PUBLIC_BASE_URL and keep the request URL.
    }
  }

  return url.toString();
}

// Same path and query, new scheme and host (the URL host setter would keep the old port).
const withOrigin = (url: URL, origin: string) => new URL(url.pathname + url.search, origin).toString();
