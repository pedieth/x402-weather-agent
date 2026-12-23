// Refreshes data/ledger-seed.json: the Celo and Base ledger entries read from
// the chain up to a recent block, so a fresh process only scans the blocks
// since then. Public chain data only; nothing is signed or sent.
//
//   X402_NETWORK=mainnet SELLER_PAY_TO=0x6040... BASE_BUYER=0x9D89... npx tsx scripts/ledger-seed.ts [celo|base|both]
//
// Re-run until it prints "complete"; each run resumes where the last stopped.
import { readFileSync, writeFileSync } from "node:fs";
import { getAddress, type Address } from "viem";
import { DEFAULT_SEED_FILE, LastGoodStore, setLedgerStore, type SnapshotFile } from "../src/ledger-resilience.js";
import { rpcCeloReader, scanCelo, CELO_LEDGER_FROM_BLOCK } from "../src/celo-ledger.js";
import { baseLedgerEntries, resetBaseLedger } from "../src/base-ledger.js";
import { SELLER_PAY_TO, BASE_PAY_TO } from "../src/config.js";
import { DATA_SELLER_PAY_TO } from "../src/agent-job.js";

const which = process.argv[2] ?? "both";
const file = process.env.LEDGER_SEED_FILE || DEFAULT_SEED_FILE;
let seed: SnapshotFile = {};
try {
  seed = JSON.parse(readFileSync(file, "utf8"));
} catch {}
const save = () => writeFileSync(file, JSON.stringify(seed, null, 1) + "\n");

if (which === "celo" || which === "both") {
  const wallet = SELLER_PAY_TO;
  const prev = seed.celo && seed.celo.wallet.toLowerCase() === wallet.toLowerCase() ? seed.celo : null;
  const state = { wallet, scannedTo: prev?.scannedTo ? BigInt(prev.scannedTo) : CELO_LEDGER_FROM_BLOCK - 1n, entries: prev?.entries ?? [] };
  const r = await scanCelo(rpcCeloReader(), state, { [DATA_SELLER_PAY_TO.toLowerCase()]: "Chainstack Celo RPC via buy" }, { maxWindows: Number(process.env.MAX_WINDOWS ?? 400), concurrency: Number(process.env.CONC ?? 8) });
  seed.celo = { wallet, asOf: r.complete ? new Date().toISOString() : prev?.asOf ?? new Date(0).toISOString(), scannedTo: state.scannedTo.toString(), entries: state.entries };
  save();
  console.log(`celo: scannedTo ${state.scannedTo} head ${r.head} entries ${state.entries.length} ${r.complete ? "complete" : "incomplete"}`);
}

if (which === "base" || which === "both") {
  const buyer = process.env.BASE_BUYER ? getAddress(process.env.BASE_BUYER) : null;
  const store = new LastGoodStore({ seed });
  resetBaseLedger(store);
  let out = null;
  for (let i = 0; i < Number(process.env.BASE_ROUNDS ?? 10); i++) {
    out = await baseLedgerEntries({ wallet: BASE_PAY_TO as Address, buyer, now: Date.now() + i * 10 * 60_000 });
    if (out?.complete) break;
  }
  const snap = store.get("base", BASE_PAY_TO);
  if (snap) seed.base = snap;
  setLedgerStore(null);
  save();
  console.log(`base: scannedTo ${snap?.scannedTo} entries ${snap?.entries.length} ${out?.complete ? "complete" : "incomplete"}`);
}
