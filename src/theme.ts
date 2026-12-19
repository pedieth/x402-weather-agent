// Light and dark themes for every HTML page (/, /terms, /scoreboard, /minipay).
//
// The dark theme is the original design, unchanged: its colours are the
// :root values in PAGE_CSS (src/landing.ts). The light theme only overrides
// those variables. Which one shows:
//   1. the visitor's choice from the toggle, kept in localStorage
//      ("x402-weather-theme" = "light" | "dark"), set on <html data-theme>
//      by a tiny inline script in <head>, before first paint (no flash);
//   2. otherwise the system setting (prefers-color-scheme).
// Self-contained: inline CSS, inline SVG icons, no external requests. Every
// storage access is guarded, so a webview without localStorage (MiniPay)
// still gets the system theme and a working toggle for the visit.
// JSON responses are not affected.

export const THEME_STORAGE_KEY = "x402-weather-theme";

// Light palette. Accents darkened for contrast on white: --accent #0b7a3e is
// 5.4:1 on #ffffff and 5.0:1 on #f5f6f8; --accent2 #7a5c00 is 6.3:1 on white
// (the dark theme's #35d07f / #fcff52 are under 2:1 on white).
const LIGHT_VARS = "--bg:#f5f6f8;--card:#ffffff;--line:#d9dee6;--text:#14171c;--muted:#4b5563;--accent:#0b7a3e;--accent2:#7a5c00;--on-accent:#ffffff;--pre-bg:#eef1f5;--pre-text:#1f2933;--warn-line:#e2c66b;--warn-bg:#fff8dc;--warn-text:#5c4300;--err:#b42318;--toggle-bg:#ffffff;--toggle-line:#cfd5de;--toggle-icon:#3b4452;--net-base:#0052ff;--net-celo:#8a6d00";

export const THEME_CSS = `@media (prefers-color-scheme: light){:root:not([data-theme="dark"]){${LIGHT_VARS}}}
:root[data-theme="light"]{${LIGHT_VARS}}
.theme-toggle{position:fixed;top:12px;right:12px;z-index:10;display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;min-height:0;margin:0;padding:0;border-radius:999px;border:1px solid var(--toggle-line);background:var(--toggle-bg);color:var(--toggle-icon);cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.18);font:inherit;font-weight:400;opacity:1;transition:transform .15s ease,border-color .2s ease}
.theme-toggle:hover{border-color:var(--accent);transform:translateY(-1px)}
.theme-toggle:focus{outline:none}
.theme-toggle:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.theme-toggle svg{width:20px;height:20px;display:block;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.theme-toggle .moon{display:none}
:root[data-theme-now="light"] .theme-toggle .sun{display:none}
:root[data-theme-now="light"] .theme-toggle .moon{display:block}
html.theme-anim,html.theme-anim *{transition:background-color .25s ease,color .25s ease,border-color .25s ease !important}
@media (prefers-reduced-motion: reduce){html.theme-anim,html.theme-anim *{transition:none !important}.theme-toggle{transition:none}}
@media print{.theme-toggle{display:none}}
`;

// In <head>, before the stylesheet: applies a saved choice before first paint
// and records which theme is showing (data-theme-now) for the toggle's icon.
export const THEME_HEAD_SCRIPT = `<script>(function(){var d=document.documentElement,k="${THEME_STORAGE_KEY}",t=null;try{t=localStorage.getItem(k)}catch(e){}if(t==="light"||t==="dark")d.setAttribute("data-theme",t);var m=null;try{m=window.matchMedia("(prefers-color-scheme: light)")}catch(e){}d.setAttribute("data-theme-now",t==="light"||t==="dark"?t:m&&m.matches?"light":"dark")})()</script>`;

const SUN = `<svg class="sun" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6"/></svg>`;
const MOON = `<svg class="moon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7z"/></svg>`;

// The toggle (first thing in <body>) and its script. The label always says
// what pressing it does. A system-theme change is followed live until the
// visitor makes a choice.
export const THEME_TOGGLE = `<button type="button" class="theme-toggle" id="theme-toggle" aria-label="Switch to light theme" title="Switch to light theme">${SUN}${MOON}</button>
<script>(function(){var d=document.documentElement,b=document.getElementById("theme-toggle"),k="${THEME_STORAGE_KEY}";if(!b)return;
function now(){return d.getAttribute("data-theme-now")==="light"?"light":"dark"}
function label(){var next=now()==="light"?"dark":"light",s="Switch to "+next+" theme";b.setAttribute("aria-label",s);b.setAttribute("title",s)}
label();
b.addEventListener("click",function(){var next=now()==="light"?"dark":"light";d.classList.add("theme-anim");d.setAttribute("data-theme",next);d.setAttribute("data-theme-now",next);try{localStorage.setItem(k,next)}catch(e){}label();setTimeout(function(){d.classList.remove("theme-anim")},300)});
try{var m=window.matchMedia("(prefers-color-scheme: light)"),f=function(){if(d.hasAttribute("data-theme"))return;d.setAttribute("data-theme-now",m.matches?"light":"dark");label()};if(m.addEventListener)m.addEventListener("change",f);else if(m.addListener)m.addListener(f)}catch(e){}
})()</script>`;
