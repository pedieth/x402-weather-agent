import { runSettlementArchive } from "../src/settlement-archive.js";
const t = Date.now();
const r = await runSettlementArchive(process.argv[2] ?? "/tmp/arch");
console.log(JSON.stringify({ checked: r.checked, archived: r.archived.length, waiting: r.waiting, errors: r.errors, ms: Date.now() - t }));
