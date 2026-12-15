// Offline place lookup for the any-city weather route (/weather) and for the
// time zone of a settlement station that is not in the station table.
//
// Data: GeoNames cities5000 (every place with 5,000+ people, about 65,000
// rows), CC BY 4.0, https://www.geonames.org/ . Built into
// data/geonames-cities.tsv.gz by scripts/build-geonames.py. Bundled so a city
// lookup needs no network call and no geocoding service with usage limits.
//
// The file is read and indexed once, on first use (about 1.4 MB gzip).
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export const GEONAMES_ATTRIBUTION = "Place names from GeoNames (geonames.org), licensed under CC BY 4.0";

export interface Place {
  name: string;
  asciiName: string;
  country: string; // ISO 3166-1 alpha-2
  countryName: string;
  admin1: string; // state / province / region, may be ""
  lat: number;
  lon: number;
  population: number;
  timezone: string; // IANA
}

interface Index {
  places: Place[];
  byName: Map<string, number[]>;
  countries: Map<string, string>; // normalised country name or code -> code
}

let index: Index | null = null;

// Lowercase, no accents, single spaces, punctuation folded to spaces.
export function normalizeName(s: string): string {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[’'`.]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

// US state codes, so "Springfield, IL" works (GeoNames stores the state name).
const US_STATES: Record<string, string> = { al: "alabama", ak: "alaska", az: "arizona", ar: "arkansas", ca: "california", co: "colorado", ct: "connecticut", de: "delaware", dc: "district of columbia", fl: "florida", ga: "georgia", hi: "hawaii", id: "idaho", il: "illinois", in: "indiana", ia: "iowa", ks: "kansas", ky: "kentucky", la: "louisiana", me: "maine", md: "maryland", ma: "massachusetts", mi: "michigan", mn: "minnesota", ms: "mississippi", mo: "missouri", mt: "montana", ne: "nebraska", nv: "nevada", nh: "new hampshire", nj: "new jersey", nm: "new mexico", ny: "new york", nc: "north carolina", nd: "north dakota", oh: "ohio", ok: "oklahoma", or: "oregon", pa: "pennsylvania", ri: "rhode island", sc: "south carolina", sd: "south dakota", tn: "tennessee", tx: "texas", ut: "utah", vt: "vermont", va: "virginia", wa: "washington", wv: "west virginia", wi: "wisconsin", wy: "wyoming" };

// A few everyday names the GeoNames rows do not carry as a main or ascii name.
const ALIASES: Record<string, string> = {
  nyc: "new york city",
  "new york": "new york city",
  la: "los angeles",
  sf: "san francisco",
  dc: "washington",
  "washington dc": "washington",
  kiev: "kyiv",
};

export function loadIndex(file = new URL("../data/geonames-cities.tsv.gz", import.meta.url)): Index {
  if (index) return index;
  const text = gunzipSync(readFileSync(file)).toString("utf8");
  const lines = text.split("\n");
  let tzs: string[] = [];
  const countryNames = new Map<string, string>();
  const places: Place[] = [];
  const byName = new Map<string, number[]>();
  const add = (key: string, i: number) => {
    if (!key) return;
    const list = byName.get(key);
    if (!list) byName.set(key, [i]);
    else if (list[list.length - 1] !== i) list.push(i);
  };
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#tz\t")) {
      tzs = line.split("\t").slice(1);
      continue;
    }
    if (line.startsWith("#cc\t")) {
      for (const kv of line.split("\t").slice(1)) {
        const eq = kv.indexOf("=");
        if (eq > 0) countryNames.set(kv.slice(0, eq), kv.slice(eq + 1));
      }
      continue;
    }
    const [name, ascii, cc, admin1, lat, lon, pop, tz, alts] = line.split("\t");
    const i = places.length;
    places.push({
      name,
      asciiName: ascii || name,
      country: cc,
      countryName: countryNames.get(cc) ?? cc,
      admin1: admin1 ?? "",
      lat: Number(lat),
      lon: Number(lon),
      population: Number(pop) || 0,
      timezone: tzs[Number(tz)] ?? "UTC",
    });
    add(normalizeName(name), i);
    if (ascii) add(normalizeName(ascii), i);
    if (alts) for (const a of alts.split("|")) add(normalizeName(a), i);
  }
  const countries = new Map<string, string>();
  for (const [code, name] of countryNames) {
    countries.set(code.toLowerCase(), code);
    countries.set(normalizeName(name), code);
  }
  for (const [k, v] of Object.entries({ usa: "US", "united states of america": "US", us: "US", uk: "GB", england: "GB", scotland: "GB", wales: "GB", "great britain": "GB", uae: "AE", "south korea": "KR", korea: "KR", russia: "RU", iran: "IR", turkey: "TR", turkiye: "TR", vietnam: "VN", "czech republic": "CZ", holland: "NL" })) countries.set(k, v);
  index = { places, byName, countries };
  return index;
}

export interface GeocodeResult {
  place: Place;
  matchedBy: "name" | "name+qualifier";
  // Other places with the same name, most populous first (up to 3), so a
  // caller can see the lookup was ambiguous.
  alternatives: { name: string; admin1: string; country: string; population: number }[];
}

// "Paris", "Paris, FR", "Paris, Texas", "Springfield, IL, US", "São Paulo".
// Picks the most populous place with that name, narrowed by any qualifiers
// (country code or name, admin1 name). Undefined when nothing matches.
export function geocode(query: string | undefined | null): GeocodeResult | undefined {
  const raw = String(query ?? "").trim();
  if (!raw || raw.length > 120) return undefined;
  const idx = loadIndex();
  const parts = raw.split(",").map((p) => normalizeName(p)).filter(Boolean);
  if (!parts.length) return undefined;
  let name = parts[0];
  const qualifiers = parts.slice(1);
  let ids = idx.byName.get(name);
  if (!ids?.length && ALIASES[name]) ids = idx.byName.get((name = ALIASES[name]));
  if (!ids?.length) return undefined;
  let candidates = ids.map((i) => idx.places[i]);
  for (const q of qualifiers) {
    const cc = idx.countries.get(q);
    const state = US_STATES[q];
    const narrowed = candidates.filter((p) => {
      const a1 = normalizeName(p.admin1);
      return (cc && p.country === cc) || a1 === q || a1.startsWith(q + " ") || (state && p.country === "US" && a1 === state);
    });
    if (!narrowed.length) return undefined;
    candidates = narrowed;
  }
  candidates.sort((a, b) => b.population - a.population);
  const place = candidates[0];
  return {
    place,
    matchedBy: qualifiers.length ? "name+qualifier" : "name",
    alternatives: ids
      .map((i) => idx.places[i])
      .filter((p) => p !== place)
      .sort((a, b) => b.population - a.population)
      .slice(0, 3)
      .map((p) => ({ name: p.name, admin1: p.admin1, country: p.country, population: p.population })),
  };
}

const toRad = (d: number) => (d * Math.PI) / 180;
export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Nearest bundled place to a point (linear scan, a few ms).
export function nearestPlace(lat: number, lon: number): { place: Place; distanceKm: number } | undefined {
  const idx = loadIndex();
  let best: Place | undefined;
  let bestD = Infinity;
  for (const p of idx.places) {
    // Cheap prefilter on latitude before the haversine.
    if (Math.abs(p.lat - lat) > 10 && best) continue;
    const d = distanceKm(lat, lon, p.lat, p.lon);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best ? { place: best, distanceKm: Math.round(bestD * 10) / 10 } : undefined;
}

// Time zone for a point: the nearest place's zone when it is within 300 km,
// else a whole-hour zone from the longitude (open sea).
export function timezoneFor(lat: number, lon: number): { timezone: string; source: string } {
  const near = nearestPlace(lat, lon);
  if (near && near.distanceKm <= 300) return { timezone: near.place.timezone, source: `nearest GeoNames place (${near.place.name}, ${near.distanceKm} km)` };
  const off = Math.round(lon / 15);
  const tz = off === 0 ? "Etc/UTC" : `Etc/GMT${off > 0 ? "-" : "+"}${Math.abs(off)}`;
  return { timezone: tz, source: "longitude (no town within 300 km)" };
}
