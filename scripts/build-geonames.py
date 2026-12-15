#!/usr/bin/env python3
"""Builds data/geonames-cities.tsv.gz, the offline city lookup used by /weather.

Source: GeoNames (https://www.geonames.org/), CC BY 4.0.
  https://download.geonames.org/export/dump/cities5000.zip   (all places with population >= 5000)
  https://download.geonames.org/export/dump/admin1CodesASCII.txt
  https://download.geonames.org/export/dump/countryInfo.txt

Usage: python3 scripts/build-geonames.py <dir with cities5000.txt, admin1CodesASCII.txt, countryInfo.txt>

Output: gzip TSV. First line "#tz\t<tz0>\t<tz1>..." lists IANA time zones; the
second "#cc\t<CC>=<country name>..." lists country names. Then one row per
place: name, asciiname (empty when equal to name), country code, admin1 name,
lat, lon, population, tz index, alternate names joined with "|" (only for
places of 1,000,000+ people, to keep the file small).
"""
import gzip, sys, os

src = sys.argv[1]
a1 = {}
for l in open(os.path.join(src, "admin1CodesASCII.txt"), encoding="utf8"):
    p = l.rstrip("\n").split("\t")
    a1[p[0]] = p[2]
countries = {}
for l in open(os.path.join(src, "countryInfo.txt"), encoding="utf8"):
    if l.startswith("#"):
        continue
    p = l.rstrip("\n").split("\t")
    countries[p[0]] = p[4]
tzs = {}
rows = []
for l in open(os.path.join(src, "cities5000.txt"), encoding="utf8"):
    p = l.rstrip("\n").split("\t")
    name, ascii_, alts, lat, lon, fcode, cc, ad1 = p[1], p[2], p[3], p[4], p[5], p[7], p[8], p[10]
    pop = int(p[14] or 0)
    tz = p[17]
    if not tz or fcode in ("PPLX", "PPLH", "PPLQ", "PPLW"):
        continue
    ti = tzs.setdefault(tz, len(tzs))
    alt = ""
    if pop >= 1_000_000:
        al = [x for x in alts.split(",") if x and x != name and x != ascii_ and len(x) < 40 and "\t" not in x and "|" not in x]
        alt = "|".join(dict.fromkeys(al))
    rows.append("\t".join([name, "" if ascii_ == name else ascii_, cc, a1.get(f"{cc}.{ad1}", ""), f"{float(lat):.4f}", f"{float(lon):.4f}", str(pop), str(ti), alt]))
head = ["#tz\t" + "\t".join(tzs.keys()), "#cc\t" + "\t".join(f"{k}={v}" for k, v in sorted(countries.items()))]
out = os.path.join(os.path.dirname(__file__), "..", "data", "geonames-cities.tsv.gz")
with gzip.open(out, "wb", compresslevel=9) as f:
    f.write("\n".join(head + rows).encode("utf8") + b"\n")
print(f"{len(rows)} places, {len(tzs)} time zones -> {out} ({os.path.getsize(out)} bytes)")
