// Ownership proof for the Wever Labs agent directory listing.
// Served verbatim at GET /.well-known/wever-router.json. The file holds the
// exact proof text Wever issued (it is not JSON despite the name), so it is
// returned byte for byte as text. Missing or empty file means 404, so a stale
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
