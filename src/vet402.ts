// Optional question before the daily purchase: what does vet402 have on record
// for this seller URL on this network? Off unless VET402_API_KEY is set.
// Only a BLOCK stops the payment. No record, an error or a slow answer lets the
// purchase go ahead as it does without the key. The key is never logged.
export const VET402_DECISION_URL = "https://vet402.com/api/v1/decision";
export const VET402_TIMEOUT_MS = 5_000;

export async function vet402Recommendation(
  url: string,
  network: string, // CAIP-2, e.g. "eip155:42220"
  deps: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv } = {},
): Promise<string | null> {
  const key = (deps.env ?? process.env).VET402_API_KEY?.trim();
  if (!key) return null;
  try {
    const q = new URLSearchParams({ url, method: "POST", network });
    const res = await (deps.fetch ?? fetch)(`${VET402_DECISION_URL}?${q}`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(VET402_TIMEOUT_MS),
    });
    if (res.status !== 200) return null;
    const body: any = await res.json();
    return typeof body?.recommendation === "string" ? body.recommendation : null;
  } catch {
    return null;
  }
}
