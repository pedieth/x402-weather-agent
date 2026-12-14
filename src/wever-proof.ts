// Ownership proof for the Wever Labs agent directory listing.
// Served verbatim at GET /.well-known/wever-router.json. The file holds the
// proof_file object Wever issued ({"proof": "..."}), returned byte for byte;
// a non-JSON body (the bare proof text) is served as text/plain. Missing or empty file means 404, so a stale
// or absent proof never breaks the rest of the app.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const DEFAULT_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "wever-router.json");

export function readWeverProof(path: string = process.env.WEVER_ROUTER_PROOF_FILE || DEFAULT_PATH): string | null {
  const fromEnv = process.env.WEVER_ROUTER_PROOF;
  if (fromEnv && fromEnv.trim()) return fromEnv;
  try {
    const text = readFileSync(path, "utf8");
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

export function weverProofContentType(body: string): string {
  try {
    JSON.parse(body);
    return "application/json; charset=utf-8";
  } catch {
    return "text/plain; charset=utf-8";
  }
}
