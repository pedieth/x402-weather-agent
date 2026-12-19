// Telegram Mini App (GET /app) and its data (GET /app/data).
//
// A mobile-first page listing today's Polymarket highest-temperature markets
// from the same settlement reports as /settlement/today: city, local date,
// station, observed max so far and when (station local time), hours left,
// the favourite, live and ruled-out brackets, and risk badges. Search by city,
// a refresh button and an automatic refresh every 60 seconds. One JSON fetch
// (/app/data, a compact view of the cached reports).
//
// Inside Telegram (set as the bot's Main Mini App) it follows the Telegram
// theme (WebApp.themeParams), calls ready() and expand(), and opens outside
// links with WebApp.openLink. In a normal browser it uses the site's own
// light/dark theme and toggle. telegram-web-app.js is loaded on this page only.
//
// Not financial advice. Not affiliated with Polymarket.
import { PAGE_CSS } from "./landing.js";
import { THEME_CSS, THEME_HEAD_SCRIPT, THEME_TOGGLE } from "./theme.js";
import { SETTLEMENT_DISCLAIMER, type SettlementReport } from "./settlement.js";
import { stationTime } from "./telegram.js";

export const TELEGRAM_WEB_APP_JS = "https://telegram.org/js/telegram-web-app.js";
export const MINI_APP_PATH = "/app";
export const MINI_APP_DATA_PATH = "/app/data";
export const MINI_APP_REFRESH_MS = 60_000;

// Risk codes shown as badges, in plain words. Others are not shown.
export const RISK_LABELS: Record<string, { label: string; level: "warn" | "info" }> = {
  favourite_ruled_out: { label: "Favourite ruled out", level: "warn" },
  rounding_edge: { label: "Rounding edge", level: "warn" },
  stale_observations: { label: "Reports late", level: "warn" },
  no_observations: { label: "No reports yet", level: "warn" },
  observation_gap: { label: "Report gap", level: "warn" },
  dead_bracket_priced: { label: "Ruled-out bracket priced", level: "warn" },
  station_conflict: { label: "Station conflict", level: "warn" },
  station_changed: { label: "Station changed", level: "warn" },
  late_in_day: { label: "Under 1 h left", level: "info" },
  awaiting_resolution: { label: "Awaiting resolution", level: "info" },
  fallback_source: { label: "Fallback source", level: "info" },
  hko_provisional: { label: "Provisional (HKO)", level: "info" },
  whole_degree_reading: { label: "Whole-degree reading", level: "info" },
  market_closed: { label: "Market closed", level: "info" },
};

export interface MiniAppMarket {
  id: string;
  city: string;
  date: string;
  url: string;
  unit: "C" | "F";
  phase: SettlementReport["phase"];
  station: { id: string; name: string | null } | null;
  hoursLeft: number;
  observed: { max: number; maxCelsius: number; at: string | null; lastReportMinutes: number } | null;
  favourite: { label: string; price: number | null; ruledOut: boolean } | null;
  brackets: { label: string; price: number | null; status: "dead" | "alive" | "contains_observed_max" }[];
  risks: { code: string; label: string; level: "warn" | "info"; note: string }[];
}

export interface MiniAppData {
  generatedAt: string;
  count: number;
  markets: MiniAppMarket[];
  disclaimer: string;
}

// Pure: compact view of the reports for the page.
export function miniAppData(reports: SettlementReport[], now: number): MiniAppData {
  const markets = reports.map((r): MiniAppMarket => {
    const tz = r.localDay.timezone ?? r.settlement.station?.timezone ?? "UTC";
    return {
      id: r.marketId,
      city: r.city,
      date: r.date,
      url: r.url,
      unit: r.settlement.unit,
      phase: r.phase,
      station: r.settlement.station ? { id: r.settlement.station.id, name: r.settlement.station.name } : null,
      hoursLeft: r.localDay.hoursLeft,
      observed: r.observed ? { max: r.observed.maxMarketValue, maxCelsius: r.observed.maxCelsius, at: stationTime(r.observed.maxAt, tz), lastReportMinutes: r.observed.lastObservationAgeMinutes } : null,
      favourite: r.favourite ? { label: r.favourite.label, price: r.favourite.yesPrice, ruledOut: r.favourite.isDead } : null,
      brackets: r.brackets.map((b) => ({ label: b.label, price: b.yesPrice, status: b.status })),
      risks: r.risks.filter((x) => RISK_LABELS[x.code]).map((x) => ({ code: x.code, ...RISK_LABELS[x.code], note: x.note })),
    };
  });
  markets.sort((a, b) => a.city.localeCompare(b.city));
  return { generatedAt: new Date(now).toISOString(), count: markets.length, markets, disclaimer: SETTLEMENT_DISCLAIMER };
}

// Client-side rendering, plain ES5 so old webviews run it. Exported so tests
// can run the same code (escaping, cards) in Node.
export const MINI_APP_RENDER_JS = String.raw`
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]})}
function safeUrl(u){return /^https:\/\/[^\s"'<>]+$/.test(String(u||""))?String(u):null}
function cents(p){if(p==null||!isFinite(p))return "";if(p>0&&p<0.01)return "<1¢";return Math.round(p*100)+"¢"}
function hours(h){h=Math.max(0,h);return (h>=10?Math.round(h):Math.round(h*10)/10)+" h"}
function prettyDate(d){var t=Date.parse(d+"T12:00:00Z");if(!/^\d{4}-\d{2}-\d{2}$/.test(d)||!isFinite(t))return esc(d);var x=new Date(t),w=["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][x.getUTCDay()],m=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][x.getUTCMonth()];return w+" "+x.getUTCDate()+" "+m}
function phaseText(m){if(m.phase==="day_over")return "Day over";if(m.phase==="not_started")return "Not started";return hours(m.hoursLeft)+" left"}
function card(m){
  var u=m.unit==="F"?"°F":"°C",url=safeUrl(m.url),o=m.observed,f=m.favourite;
  var max=o?esc(o.max+u)+(m.unit==="F"||o.maxCelsius!==o.max?' <span class="sub">('+esc(o.maxCelsius.toFixed(1))+' °C)</span>':"")+(o.at?' <span class="sub">at '+esc(o.at)+'</span>':""):'<span class="sub">No report yet</span>';
  var live=[],dead=[];for(var i=0;i<m.brackets.length;i++){var b=m.brackets[i],c=cents(b.price);if(b.status==="dead")dead.push('<span class="br dead">'+esc(b.label)+'</span>');else live.push('<span class="br'+(b.status==="contains_observed_max"?" now":"")+'">'+esc(b.label)+(c?' <b>'+esc(c)+'</b>':"")+'</span>')}
  var risks="";for(var j=0;j<m.risks.length;j++){var r=m.risks[j];risks+='<span class="risk '+(r.level==="warn"?"warn":"info")+'" title="'+esc(r.note)+'">'+esc(r.label)+'</span>'}
  return '<article class="mk" data-city="'+esc(String(m.city).toLowerCase())+'">'
    +'<header><h2>'+esc(m.city)+'</h2><span class="when">'+esc(prettyDate(m.date))+' · '+esc(phaseText(m))+'</span></header>'
    +(risks?'<div class="risks">'+risks+'</div>':"")
    +'<dl>'
    +'<dt>Station</dt><dd>'+(m.station?esc(m.station.id)+(m.station.name?' <span class="sub">'+esc(m.station.name)+'</span>':""):'<span class="sub">Unknown</span>')+'</dd>'
    +'<dt>Max so far</dt><dd>'+max+'</dd>'
    +'<dt>Favourite</dt><dd>'+(f?esc(f.label)+(f.price!=null?' <b>'+esc(cents(f.price))+'</b>':"")+(f.ruledOut?' <span class="tag-dead">ruled out</span>':""):'<span class="sub">None</span>')+'</dd>'
    +'</dl>'
    +(live.length?'<div class="brs"><span class="lbl">Live</span><span class="chips">'+live.join("")+'</span></div>':"")
    +(dead.length?'<div class="brs"><span class="lbl">Ruled out</span><span class="chips">'+dead.join("")+'</span></div>':"")
    +'<footer>'+(url?'<a class="ext" href="'+esc(url)+'" target="_blank" rel="noopener">View market</a>':"")+'<a href="#paid">Paid data</a></footer>'
    +'</article>'
}
`;

const APP_CSS = `
body{padding-bottom:env(safe-area-inset-bottom)}
main{max-width:640px;padding:18px 14px 40px}
.top{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 52px 4px 0}
.top h1{font-size:22px;margin:0}
.lead{font-size:14px;margin:0 0 14px}
.bar{position:sticky;top:0;z-index:5;display:flex;gap:8px;padding:10px 0;background:var(--bg)}
.bar input{flex:1;min-width:0;font:inherit;font-size:16px;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--text)}
.bar input:focus{outline:2px solid var(--accent);outline-offset:1px}
.bar button{font:inherit;font-size:14px;font-weight:600;padding:10px 14px;border-radius:10px;border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);cursor:pointer}
.bar button[disabled]{opacity:.6}
.status{font-size:12px;color:var(--muted);margin:2px 0 10px;min-height:16px}
.list{display:grid;gap:12px}
.mk{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px}
.mk header{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:8px}
.mk h2{font-size:17px;margin:0}
.when{font-size:12px;color:var(--muted);white-space:nowrap}
.mk dl{display:grid;grid-template-columns:92px 1fr;gap:4px 10px;margin:0 0 10px;font-size:14px}
.mk dt{color:var(--muted)}
.mk dd{margin:0;color:var(--text)}
.sub{color:var(--muted);font-size:13px}
.risks{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px}
.risk{font-size:11px;font-weight:600;padding:3px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
.risk.warn{border-color:var(--warn-line);background:var(--warn-bg);color:var(--warn-text)}
.brs{display:flex;align-items:flex-start;gap:10px;margin:0 0 8px}
.lbl{flex:0 0 92px;font-size:14px;color:var(--muted);padding-top:2px}
.chips{display:flex;flex-wrap:wrap;gap:6px;min-width:0}
.br{font-size:12px;padding:3px 8px;border-radius:8px;border:1px solid var(--line);color:var(--text)}
.br b{color:var(--accent)}
.br.now{border-color:var(--accent)}
.br.dead{color:var(--muted);text-decoration:line-through;opacity:.75}
.tag-dead{font-size:11px;color:var(--err);font-weight:600}
.mk footer{display:flex;gap:16px;border-top:1px solid var(--line);margin-top:6px;padding-top:10px;font-size:14px;font-weight:600}
.empty{color:var(--muted);text-align:center;padding:30px 0}
.paid{margin-top:26px}
.paid h2{font-size:16px;margin:0 0 10px}
.paid ul{margin:0;padding:0;list-style:none;font-size:14px}
.paid li{display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--line)}
.paid li:last-child{border-bottom:0}
.paid code{font-size:12px}
.paid .buy{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:6px 8px;flex-shrink:0;max-width:62%}
.paid .buy-btn{font-size:12px;font-weight:600;padding:3px 10px;border-radius:999px;border:1px solid var(--accent);color:var(--accent);text-decoration:none;white-space:nowrap}
.paid .hint{margin:4px 0 0}
.foot{margin-top:22px;font-size:12px;color:var(--muted);text-align:center}
.foot p{font-size:12px;margin:0 0 4px}
:root.tg .theme-toggle{display:none}
:root.tg .top{margin-right:0}
`;

export function miniAppHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Weather Market Alerts</title>
<meta name="description" content="Today's Polymarket highest-temperature markets: station, observed max, hours left, favourite and ruled-out brackets.">
${THEME_HEAD_SCRIPT}
<script async src="${TELEGRAM_WEB_APP_JS}" onload="window.__tgInit&&window.__tgInit()"></script>
<style>
${PAGE_CSS}${THEME_CSS}${APP_CSS}</style>
</head>
<body>
${THEME_TOGGLE}
<main>
<div class="top"><h1>Weather markets today</h1></div>
<p class="lead">Settlement facts for Polymarket highest-temperature markets, read from the station each market settles on.</p>
<div class="bar"><input id="q" type="search" placeholder="Search city" aria-label="Search city" autocomplete="off"><button id="refresh" type="button">Refresh</button></div>
<div class="status" id="status" role="status">Loading…</div>
<div class="list" id="list"></div>
<section class="paid" id="paid">
<h2>Paid data over x402</h2>
<ul>
<li><span>Market brief <code>/market-brief?city=NYC</code></span><b>$0.03</b></li>
<li><span>Agent vs market, one <code>/signal/&lt;market&gt;</code></span><b>$0.02</b></li>
<li><span>Agent vs market, all <code>/signal/weather-markets</code></span><b>$0.05</b></li>
<li><span>Weather briefing <code>/briefing?city=NYC</code></span><span class="buy"><b>$0.01</b><a class="ext buy-btn" href="/minipay" target="_blank" rel="noopener">Buy with MiniPay</a><a class="ext buy-btn" href="/buy" target="_blank" rel="noopener">Buy with any wallet</a></span></li>
</ul>
<p class="sub" style="margin-top:8px">Paid per request with x402, no account or API key. <a class="ext" href="https://x402-weather-agent.onrender.com/" target="_blank" rel="noopener">Details</a></p>
<p class="sub hint">People: buy the briefing in the MiniPay wallet. Agents: pay per request with x402 (Base or Celo).</p>
<p class="sub hint">Any wallet (MetaMask, Coinbase Wallet): <a class="ext" href="/buy" target="_blank" rel="noopener">buy the briefing, market brief or signals</a> with USDC on Base or USDC/USDT on Celo.</p>
</section>
<div class="foot"><p>Free data: <a class="ext" href="https://x402-weather-agent.onrender.com/settlement/today" target="_blank" rel="noopener">x402-weather-agent.onrender.com</a></p><p>Not financial advice. Not affiliated with Polymarket.</p><p>Developer: <a class="ext" href="https://github.com/pedieth" target="_blank" rel="noopener">pedieth</a></p></div>
</main>
<script>
${MINI_APP_RENDER_JS}
(function(){
var list=document.getElementById("list"),st=document.getElementById("status"),q=document.getElementById("q"),btn=document.getElementById("refresh"),data=null,busy=false,tg=null,shown=-1;
function filter(){var v=q.value.trim().toLowerCase(),n=0,cards=list.children;for(var i=0;i<cards.length;i++){var c=cards[i];if(!c.getAttribute("data-city"))continue;var show=!v||c.getAttribute("data-city").indexOf(v)>=0;c.style.display=show?"":"none";if(show)n++}var e=document.getElementById("none");if(e)e.style.display=n||!data?"none":"";shown=v?n:-1;stamp()}
function draw(){if(!data)return;var h="";for(var i=0;i<data.markets.length;i++)h+=card(data.markets[i]);list.innerHTML=h+'<p class="empty" id="none" style="display:none">No market matches that city.</p>'+(data.markets.length?"":'<p class="empty">No market has a local day of today right now.</p>');filter()}
function stamp(){if(!data)return;var t=new Date(data.generatedAt);st.textContent=(shown>=0?shown+" of "+data.count:data.count)+" markets · updated "+("0"+t.getHours()).slice(-2)+":"+("0"+t.getMinutes()).slice(-2)}
function load(){if(busy)return;busy=true;btn.disabled=true;if(data)st.textContent="Refreshing…";
var x=new XMLHttpRequest();x.open("GET","${MINI_APP_DATA_PATH}",true);x.setRequestHeader("Accept","application/json");
x.onload=function(){busy=false;btn.disabled=false;try{if(x.status!==200)throw 0;data=JSON.parse(x.responseText);draw();stamp()}catch(e){st.textContent=x.status===429?"Too many requests; retrying in a minute.":"Data unavailable right now; retrying in a minute."}};
x.onerror=function(){busy=false;btn.disabled=false;st.textContent="Offline; retrying in a minute."};x.send()}
q.addEventListener("input",filter);btn.addEventListener("click",load);
setInterval(function(){if(!document.hidden)load()},${MINI_APP_REFRESH_MS});
document.addEventListener("visibilitychange",function(){if(!document.hidden&&data&&Date.now()-Date.parse(data.generatedAt)>${MINI_APP_REFRESH_MS})load()});
document.addEventListener("click",function(e){var p=e.target&&e.target.closest?e.target.closest('a[href="#paid"]'):null;if(p){var t=document.getElementById("paid");if(t){e.preventDefault();t.scrollIntoView({behavior:"smooth",block:"start"})}return}var a=e.target&&e.target.closest?e.target.closest("a.ext"):null;if(a&&tg&&tg.openLink){e.preventDefault();tg.openLink(a.href)}});
function applyTheme(){if(!tg)return;var p=tg.themeParams||{},s=document.documentElement.style,d=document.documentElement;
function set(k,v){if(v)s.setProperty(k,v)}
set("--bg",p.secondary_bg_color||p.bg_color);set("--card",p.section_bg_color||p.bg_color);set("--text",p.text_color);set("--muted",p.hint_color||p.subtitle_text_color);set("--accent",p.link_color||p.button_color);set("--on-accent",p.button_text_color);set("--line",p.section_separator_color||"rgba(127,127,127,.25)");set("--err",p.destructive_text_color);
d.setAttribute("data-theme-now",tg.colorScheme==="light"?"light":"dark");if(tg.colorScheme==="light"||tg.colorScheme==="dark")d.setAttribute("data-theme",tg.colorScheme);
var bar=document.querySelector(".bar button");if(bar&&p.button_color){bar.style.background=p.button_color;bar.style.borderColor=p.button_color;bar.style.color=p.button_text_color||"#fff"}
try{tg.setHeaderColor&&tg.setHeaderColor("secondary_bg_color");tg.setBackgroundColor&&tg.setBackgroundColor(p.secondary_bg_color||p.bg_color)}catch(e){}}
window.__tgInit=function(){var w=window.Telegram&&window.Telegram.WebApp;if(!w||tg)return;if(!w.initData&&(!w.platform||w.platform==="unknown"))return;tg=w;document.documentElement.classList.add("tg");applyTheme();try{w.onEvent&&w.onEvent("themeChanged",applyTheme);w.ready();w.expand()}catch(e){}};
window.__tgInit();
load();
})();
</script>
</body>
</html>`;
}
