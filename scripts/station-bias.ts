// Rolling per-station bias table (src/station-bias.ts) and its inputs.
//
//   npx tsx scripts/station-bias.ts [asOf YYYY-MM-DD]
//
// Writes data/station-bias.json: for each settlement station, source and lead
// (0, 1), the shrunk mean residual of the STATION_BIAS_DAYS local dates before
// asOf (default: today, UTC). Residual = forecast max minus the calibrated
// bias (data/calibration.json) minus the observed max, C, with the same
// archive and reading rules as scripts/calibrate.ts (scripts/history.ts:
// Open-Meteo previous-runs as a stand-in for MET Norway and the NWS, IEM METAR
// archive). Offline only; the live service reads the JSON when
// SIGNAL_BIAS=station.
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CITIES } from "../src/briefing.js";
import { SETTLEMENT_STATIONS, MARKET_CITIES } from "../src/stations.js";
import { loadCalibration, type Calibration } from "../src/model-v2.js";
import { US_CITIES, addDays } from "../src/signal.js";
import { STATION_BIAS_DAYS, STATION_BIAS_SHRINK, calBiasC, residualOf, rollingBias, type DailyResidual, type StationBiasTable } from "../src/station-bias.js";
import { PROXY_MODEL, dailyMaxByDate, dailyMaxTenths, datesBetween, iemReports, previousRuns } from "./history.js";

// Lead 0 <- temperature_2m (latest run), lead 1 <- about a day earlier.
export const BIAS_LEAD_COLS = ["temperature_2m", "temperature_2m_previous_day1"];

// residuals[icao][source][lead] = daily residuals start..end
export type Residuals = Record<string, Record<string, DailyResidual[][]>>;

export async function collectResiduals(start: string, end: string, cal: Calibration, cities: readonly string[] = MARKET_CITIES): Promise<Residuals> {
  const out: Residuals = {};
  for (const city of cities) {
    const st = SETTLEMENT_STATIONS[city];
    const tz = CITIES[city].tz;
    const obs = dailyMaxTenths(await iemReports(st.icao, start, addDays(end, 2)), tz);
    out[st.icao] = {};
    for (const source of US_CITIES.has(city) ? ["MET Norway", "NWS"] : ["MET Norway"]) {
      const daily = dailyMaxByDate(await previousRuns(st.lat, st.lon, PROXY_MODEL[source], addDays(start, -1), addDays(end, 1)), tz);
      out[st.icao][source] = BIAS_LEAD_COLS.map((col, lead) => {
        const rs: DailyResidual[] = [];
        for (const date of datesBetween(start, end)) {
          const o = obs.get(date);
          const f = daily[col]?.get(date);
          if (o && f !== undefined) rs.push({ date, residual: residualOf(f, o.max / 10, calBiasC(cal, st.icao, source, lead)) });
        }
        return rs;
      });
    }
  }
  return out;
}

export function buildTable(res: Residuals, asOf: string, days = STATION_BIAS_DAYS, shrink = STATION_BIAS_SHRINK): StationBiasTable {
  const stations: StationBiasTable["stations"] = {};
  for (const [icao, bySource] of Object.entries(res)) {
    stations[icao] = {};
    for (const [source, leads] of Object.entries(bySource))
      stations[icao][source] = leads.map((rs) => {
        const b = rollingBias(rs, asOf, days, shrink);
        return { bias: Math.round(b.bias * 1000) / 1000, n: b.n };
      });
  }
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    asOf,
    days,
    shrink,
    method: `Rolling residual of the daily high per settlement station, source and lead (0 = latest run, 1 = about a day earlier): forecast max (Open-Meteo previous-runs; ECMWF IFS 0.25 for MET Norway, NCEP NBM CONUS for the NWS) minus the calibrated bias in data/calibration.json minus the max routine METAR (IEM archive), C, clipped to +-8. Mean of the last ${days} local dates before ${asOf}, shrunk as sum/(n+${shrink}). Regenerate with scripts/station-bias.ts.`,
    stations,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const asOf = process.argv[2] ?? new Date().toISOString().slice(0, 10);
  const cal = loadCalibration();
  const res = await collectResiduals(addDays(asOf, -STATION_BIAS_DAYS - 1), addDays(asOf, -1), cal);
  const table = buildTable(res, asOf);
  mkdirSync("data", { recursive: true });
  writeFileSync("data/station-bias.json", JSON.stringify(table, null, 1) + "\n");
  console.log(`wrote data/station-bias.json (asOf ${asOf})`);
  for (const [icao, s] of Object.entries(table.stations)) console.log(icao, Object.entries(s).map(([src, l]) => `${src}: ${l.map((e) => `${e.bias}/n${e.n}`).join(" ")}`).join(" | "));
}
