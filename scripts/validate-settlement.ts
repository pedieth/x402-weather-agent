// Checks the settlement checker against resolved Polymarket markets: for every
// city and each date given, the bracket holding the observed max (computed by
// src/settlement.ts from live aviationweather.gov data) must equal the winner
// gamma reports. Read-only, free APIs only.
//
//   npx tsx scripts/validate-settlement.ts 2026-12-13 2026-12-14
//
// aviationweather.gov keeps about 15 days, so use recent dates.
import { settlementFor } from "../src/settlement.js";
import { resolutionFromEvent } from "../src/scoreboard.js";
import { RESOLUTION_STATIONS } from "../src/settlement-stations.js";
const slugs = [...new Set(Object.values(RESOLUTION_STATIONS).map(s=>s.slug))].filter(s=>!["jinan","zhengzhou"].includes(s)).concat(["hong-kong"]);
const rows:any[]=[];
const dates = process.argv.slice(2).length ? process.argv.slice(2) : ["2026-12-13", "2026-12-14"];
const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];
for (const date of dates) {
  for (const slug of slugs) {
    const id = `highest-temperature-in-${slug}-on-${MONTHS[Number(date.slice(5,7))-1]}-${Number(date.slice(8))}-${date.slice(0,4)}`;
    try {
      const ev = await (await fetch(`https://gamma-api.polymarket.com/events?slug=${id}`)).json();
      const res = resolutionFromEvent(ev[0], Date.now());
      const r = (await settlementFor({ market: id })).report;
      const agree = !res?.winner ? "unresolved" : !r.observed ? "no-observations" : r.observedBracket === res.winner ? "OK" : "DIFF";
      rows.push([id.replace("highest-temperature-in-",""), r.phase, r.observed?.maxCelsius, r.observed?.maxMarketValue, r.observedBracket, res?.winner ?? "-", agree, r.risks.map(x=>x.code).join(",")]);
    } catch (e:any) { rows.push([id, "ERR", e.message]); }
    await new Promise(r=>setTimeout(r,150));
  }
}
for (const r of rows) console.log(r.join(" | "));
const c = (k:string)=>rows.filter(r=>r[6]===k).length;
console.log("OK", c("OK"), "DIFF", c("DIFF"), "no-observations", c("no-observations"), "unresolved", c("unresolved"));
