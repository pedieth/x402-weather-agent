// Resolution stations of the Polymarket "Highest temperature in <city>"
// markets, keyed by ICAO id, with the IANA time zone of each station's local
// day (the market counts an observation when its time, converted to the
// station's local time, falls on the market date).
//
// The live service reads the station from each market's own rules (the
// `ids=` of the aviationweather.gov resolution source, or the station in the
// Wunderground URL); this table only adds the name, coordinates and time zone.
// A station that is not here is still served: its coordinates come from the
// METAR rows and its time zone from the nearest GeoNames place (src/geo.ts).
//
// Built 2026-12-15 from every active weather event on the gamma API (51
// cities) and aviationweather.gov stationinfo; time zones from the nearest
// GeoNames place and checked by hand.
export interface ResolutionStation {
  name: string;
  lat: number;
  lon: number;
  timezone: string;
  city: string; // city as Polymarket titles it
  slug: string; // city slug in the event slug
}

export const RESOLUTION_STATIONS: Record<string, ResolutionStation> = {
  EHAM: { name: "Amsterdam/Schiphol Arpt", lat: 52.315, lon: 4.79, timezone: "Europe/Amsterdam", city: "Amsterdam", slug: "amsterdam" },
  LTAC: { name: "Ankara/Esenboğa Intl", lat: 40.128, lon: 32.995, timezone: "Europe/Istanbul", city: "Ankara", slug: "ankara" },
  KATL: { name: "Atlanta/Hartsfield-Jackson Intl", lat: 33.62972, lon: -84.44223, timezone: "America/New_York", city: "Atlanta", slug: "atlanta" },
  KAUS: { name: "Austin/Bergstrom Intl", lat: 30.1831, lon: -97.68063, timezone: "America/Chicago", city: "Austin", slug: "austin" },
  ZBAA: { name: "Beijing Intl", lat: 40.082, lon: 116.603, timezone: "Asia/Shanghai", city: "Beijing", slug: "beijing" },
  SAEZ: { name: "Buenos Aires/Pistarini Arpt", lat: -34.822, lon: -58.536, timezone: "America/Argentina/Buenos_Aires", city: "Buenos Aires", slug: "buenos-aires" },
  RKPK: { name: "Busan/Gimhae Intl", lat: 35.179, lon: 128.938, timezone: "Asia/Seoul", city: "Busan", slug: "busan" },
  FACT: { name: "Capetown Intl", lat: -33.965, lon: 18.602, timezone: "Africa/Johannesburg", city: "Cape Town", slug: "cape-town" },
  ZUUU: { name: "Chengdu/Shuangliu Intl", lat: 30.576, lon: 103.95, timezone: "Asia/Shanghai", city: "Chengdu", slug: "chengdu" },
  KORD: { name: "Chicago/O'Hare Intl", lat: 41.96017, lon: -87.93161, timezone: "America/Chicago", city: "Chicago", slug: "chicago" },
  ZUCK: { name: "Chongqing/Jiangbei Intl", lat: 29.718, lon: 106.639, timezone: "Asia/Shanghai", city: "Chongqing", slug: "chongqing" },
  KDAL: { name: "Dallas/Love Fld", lat: 32.83836, lon: -96.83584, timezone: "America/Chicago", city: "Dallas", slug: "dallas" },
  KDEN: { name: "Denver Intl", lat: 39.84657, lon: -104.65623, timezone: "America/Denver", city: "Denver", slug: "denver" },
  ZGGG: { name: "Guangzhou/Baiyun Intl", lat: 23.392, lon: 113.307, timezone: "Asia/Shanghai", city: "Guangzhou", slug: "guangzhou" },
  EFHK: { name: "Helsinki/Vantaa Arpt", lat: 60.327, lon: 24.957, timezone: "Europe/Helsinki", city: "Helsinki", slug: "helsinki" },
  KHOU: { name: "Houston/Hobby Arpt", lat: 29.64582, lon: -95.28214, timezone: "America/Chicago", city: "Houston", slug: "houston" },
  LTFM: { name: "Istanbul Arpt", lat: 41.262, lon: 28.74, timezone: "Europe/Istanbul", city: "Istanbul", slug: "istanbul" },
  OEJN: { name: "Jeddah/King Abdulaziz Intl", lat: 21.685, lon: 39.166, timezone: "Asia/Riyadh", city: "Jeddah", slug: "jeddah" },
  ZSJN: { name: "Jinan Yaoqiang Intl", lat: 36.856, lon: 117.206, timezone: "Asia/Shanghai", city: "Jinan", slug: "jinan" },
  OPKC: { name: "Karachi/Jinnah Intl", lat: 24.902, lon: 67.139, timezone: "Asia/Karachi", city: "Karachi", slug: "karachi" },
  WMKK: { name: "Kuala Lumpur Intl", lat: 2.747, lon: 101.714, timezone: "Asia/Kuala_Lumpur", city: "Kuala Lumpur", slug: "kuala-lumpur" },
  EGLC: { name: "London City Arpt", lat: 51.505, lon: 0.055, timezone: "Europe/London", city: "London", slug: "london" },
  KLAX: { name: "Los Angeles Intl", lat: 33.93817, lon: -118.3866, timezone: "America/Los_Angeles", city: "Los Angeles", slug: "los-angeles" },
  VILK: { name: "Lucknow/Singh Arpt", lat: 26.761, lon: 80.889, timezone: "Asia/Kolkata", city: "Lucknow", slug: "lucknow" },
  LEMD: { name: "Madrid/Barajas Arpt", lat: 40.466, lon: -3.555, timezone: "Europe/Madrid", city: "Madrid", slug: "madrid" },
  RPLL: { name: "Manila/Aquino Intl", lat: 14.507, lon: 121.004, timezone: "Asia/Manila", city: "Manila", slug: "manila" },
  MMMX: { name: "Mexico City Intl", lat: 19.436, lon: -99.072, timezone: "America/Mexico_City", city: "Mexico City", slug: "mexico-city" },
  KMIA: { name: "Miami Intl", lat: 25.78806, lon: -80.31692, timezone: "America/New_York", city: "Miami", slug: "miami" },
  LIMC: { name: "Milan/Malpensa Arpt", lat: 45.631, lon: 8.728, timezone: "Europe/Rome", city: "Milan", slug: "milan" },
  UUWW: { name: "Moscow/Vnukovo Arpt", lat: 55.592, lon: 37.261, timezone: "Europe/Moscow", city: "Moscow", slug: "moscow" },
  EDDM: { name: "Munich Intl", lat: 48.348, lon: 11.813, timezone: "Europe/Berlin", city: "Munich", slug: "munich" },
  KLGA: { name: "New York/La Guardia Arpt", lat: 40.77945, lon: -73.88027, timezone: "America/New_York", city: "NYC", slug: "nyc" },
  MPMG: { name: "Panama/Gelabert Intl", lat: 8.967, lon: -79.555, timezone: "America/Panama", city: "Panama City", slug: "panama-city" },
  LFPB: { name: "Paris/Le Bourget Arpt", lat: 48.967, lon: 2.428, timezone: "Europe/Paris", city: "Paris", slug: "paris" },
  ZSQD: { name: "Qingdao/Jiaodong Arpt", lat: 36.362, lon: 120.087, timezone: "Asia/Shanghai", city: "Qingdao", slug: "qingdao" },
  KSFO: { name: "San Francisco Intl", lat: 37.61961, lon: -122.36561, timezone: "America/Los_Angeles", city: "San Francisco", slug: "san-francisco" },
  SBGR: { name: "Sao Paulo Intl", lat: -23.432, lon: -46.469, timezone: "America/Sao_Paulo", city: "Sao Paulo", slug: "sao-paulo" },
  KSEA: { name: "Seattle-Tacoma Intl", lat: 47.44467, lon: -122.31442, timezone: "America/Los_Angeles", city: "Seattle", slug: "seattle" },
  RKSI: { name: "Seoul/Incheon Intl", lat: 37.469, lon: 126.451, timezone: "Asia/Seoul", city: "Seoul (Incheon)", slug: "seoul" },
  ZSPD: { name: "Shanghai/Pudong Intl", lat: 31.146, lon: 121.8, timezone: "Asia/Shanghai", city: "Shanghai", slug: "shanghai" },
  ZGSZ: { name: "Shenzhen/Boan Intl", lat: 22.639, lon: 113.803, timezone: "Asia/Shanghai", city: "Shenzhen", slug: "shenzhen" },
  WSSS: { name: "Singapore/Changi Intl", lat: 1.368, lon: 103.982, timezone: "Asia/Singapore", city: "Singapore", slug: "singapore" },
  RCSS: { name: "Taipei/Songshan Arpt", lat: 25.069, lon: 121.552, timezone: "Asia/Taipei", city: "Taipei", slug: "taipei" },
  LLBG: { name: "Tel Aviv/Ben Gurion Arpt", lat: 32.011, lon: 34.887, timezone: "Asia/Jerusalem", city: "Tel Aviv", slug: "tel-aviv" },
  RJTT: { name: "Tokyo/Haneda Intl", lat: 35.553, lon: 139.781, timezone: "Asia/Tokyo", city: "Tokyo", slug: "tokyo" },
  CYYZ: { name: "Toronto/Pearson Intl", lat: 43.679, lon: -79.629, timezone: "America/Toronto", city: "Toronto", slug: "toronto" },
  EPWA: { name: "Warsaw/Chopin Arpt", lat: 52.163, lon: 20.961, timezone: "Europe/Warsaw", city: "Warsaw", slug: "warsaw" },
  NZWN: { name: "Wellington Intl", lat: -41.331, lon: 174.806, timezone: "Pacific/Auckland", city: "Wellington", slug: "wellington" },
  ZHHH: { name: "Wuhan/Tianhe Intl", lat: 30.783, lon: 114.205, timezone: "Asia/Shanghai", city: "Wuhan", slug: "wuhan" },
  ZHCC: { name: "Zhengzhou/Xinzheng Arpt", lat: 34.52, lon: 113.834, timezone: "Asia/Shanghai", city: "Zhengzhou", slug: "zhengzhou" },
};

// Hong Kong settles on the Hong Kong Observatory's daily maximum, not on an
// airport METAR. "HKO" is used as its station id here.
export const HKO_STATION: ResolutionStation & { id: "HKO" } = {
  id: "HKO",
  name: "Hong Kong Observatory (Tsim Sha Tsui headquarters)",
  lat: 22.302,
  lon: 114.174,
  timezone: "Asia/Hong_Kong",
  city: "Hong Kong",
  slug: "hong-kong",
};
