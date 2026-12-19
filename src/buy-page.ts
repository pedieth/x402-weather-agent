// GET /buy: buy paid data from an ordinary browser wallet (MetaMask, Coinbase
// Wallet, Rabby, any injected EIP-1193 provider), on Base or Celo.
//
// No new payment path and no new server-side verification: the page speaks
// plain x402 v2 "exact" to the existing paid routes, the same way an agent does.
//   1. GET the paid route with Accept: application/json -> 402 and the
//      PAYMENT-REQUIRED header (the live accepts: network, asset, amount, payTo).
//   2. The wallet switches to that chain (wallet_switchEthereumChain, or
//      wallet_addEthereumChain when it does not know Celo/Base yet).
//   3. The wallet signs the EIP-3009 TransferWithAuthorization for exactly that
//      accept (eth_signTypedData_v4). This is gasless for the buyer: the
//      facilitator submits it and pays the network fee.
//   4. GET the route again with the PAYMENT-SIGNATURE header. The x402
//      middleware verifies it with the facilitator, runs the route, and settles
//      only when the data was produced. Everything after step 3 is the server
//      code every x402 buyer already goes through.
// All three tokens the paid routes accept (USDC on Base, USDC and USDT on
// Celo) use EIP-3009, so all three can be paid from a regular wallet. MiniPay
// cannot sign typed data, so MiniPay users are sent to /minipay.
//
// BUY_CORE_JS holds the protocol pieces with no DOM access, so the tests run
// the exact code the page ships against the real paid routes (test/buy-page.test.ts).
import { PAGE_CSS } from "./landing.js";
import { THEME_HEAD_SCRIPT, THEME_TOGGLE } from "./theme.js";
import { USDC, USDT, BASE_USDC, BASE_NETWORK, NETWORK, IS_MAINNET, BRIEFING_PRICE, MARKET_BRIEF_PRICE, SIGNAL_ALL_PRICE } from "./config.js";

const REPO = "https://github.com/pedieth/x402-weather-agent";

// wallet_addEthereumChain parameters for the chains the paid routes use.
export const BUY_CHAINS: Record<number, { chainId: string; chainName: string; nativeCurrency: { name: string; symbol: string; decimals: number }; rpcUrls: string[]; blockExplorerUrls: string[] }> = {
  8453: { chainId: "0x2105", chainName: "Base", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://mainnet.base.org"], blockExplorerUrls: ["https://basescan.org"] },
  42220: { chainId: "0xa4ec", chainName: "Celo", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 }, rpcUrls: ["https://forno.celo.org"], blockExplorerUrls: ["https://celoscan.io"] },
  11142220: { chainId: "0xaa044c", chainName: "Celo Sepolia", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 }, rpcUrls: ["https://forno.celo-sepolia.celo-testnet.org"], blockExplorerUrls: ["https://celo-sepolia.blockscout.com"] },
};

// Payment options shown before the live 402 is read (the page then keeps only
// the ones the live 402 lists, so a Base outage hides Base).
export function buyPayOptions(basePayments: boolean) {
  const celoName = IS_MAINNET ? "Celo" : "Celo Sepolia";
  return [
    ...(basePayments ? [{ network: BASE_NETWORK as string, asset: BASE_USDC as string, symbol: "USDC", chain: "Base" }] : []),
    { network: NETWORK as string, asset: USDC as string, symbol: "USDC", chain: celoName },
    ...(IS_MAINNET ? [{ network: NETWORK as string, asset: USDT as string, symbol: "USDT", chain: celoName }] : []),
  ];
}

// Protocol helpers, DOM-free. Runs in the browser and in Node tests.
export const BUY_CORE_JS = String.raw`var BuyCore = (function () {
  function b64ToJson(s) {
    var bin = atob(String(s || ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  function jsonToB64(o) {
    var bytes = new TextEncoder().encode(JSON.stringify(o));
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function chainIdOf(network) {
    var m = /^eip155:([0-9]+)$/.exec(String(network || ""));
    return m ? Number(m[1]) : null;
  }
  function same(a, b) { return String(a || "").toLowerCase() === String(b || "").toLowerCase(); }
  // The accept the buyer chose, from the live 402. Only "exact" on an EVM chain.
  function pickAccept(required, network, asset) {
    var list = (required && required.accepts) || [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      if (a.scheme === "exact" && a.network === network && same(a.asset, asset) && chainIdOf(a.network)) return a;
    }
    return null;
  }
  // EIP-712 typed data for EIP-3009 TransferWithAuthorization, exactly what the
  // x402 exact scheme signs: domain from the accept's extra {name, version},
  // to = payTo, value = amount, validAfter 0, validBefore now + maxTimeoutSeconds.
  function authorizationFor(accept, from, nowSec, nonce) {
    return {
      from: from,
      to: accept.payTo,
      value: String(accept.amount),
      validAfter: "0",
      validBefore: String(nowSec + (Number(accept.maxTimeoutSeconds) > 0 ? Number(accept.maxTimeoutSeconds) : 300)),
      nonce: nonce,
    };
  }
  function typedData(accept, authorization) {
    var extra = accept.extra || {};
    if (!extra.name || !extra.version) throw new Error("this payment option has no signing domain");
    return {
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      domain: { name: extra.name, version: extra.version, chainId: chainIdOf(accept.network), verifyingContract: accept.asset },
      message: authorization,
    };
  }
  // The x402 v2 payment payload, shaped as @x402/core's client builds it.
  function paymentPayload(required, accept, authorization, signature) {
    var p = { x402Version: required.x402Version, payload: { authorization: authorization, signature: signature }, resource: required.resource, accepted: accept };
    if (required.extensions) p.extensions = required.extensions;
    return p;
  }
  function paymentHeader(required, accept, authorization, signature) {
    return jsonToB64(paymentPayload(required, accept, authorization, signature));
  }
  function pad(h) { return String(h).replace(/^0x/, "").toLowerCase().padStart(64, "0"); }
  function balanceOfData(owner) { return "0x70a08231" + pad(owner); }
  function usd(units) { return "$" + (Number(units) / 1e6).toFixed(2); }
  function hexChain(id) { return "0x" + Number(id).toString(16); }
  // Plain words for a refused payment. Nothing is settled when x402 refuses.
  function reasonText(reason) {
    var r = String(reason || "").toLowerCase();
    if (!r) return "The payment was not accepted. Nothing was charged.";
    if (r.indexOf("insufficient") >= 0 || r.indexOf("balance") >= 0) return "Not enough balance for this payment. Nothing was charged.";
    if (r.indexOf("signature") >= 0) return "The wallet's signature was not accepted (smart-contract wallets may not work here; a regular account does). Nothing was charged.";
    if (r.indexOf("valid_before") >= 0 || r.indexOf("expired") >= 0 || r.indexOf("valid_after") >= 0) return "The payment authorization expired. Please try again. Nothing was charged.";
    if (r.indexOf("nonce") >= 0) return "This authorization was already used. Please try again. Nothing was charged.";
    return "The payment was not accepted (" + String(reason).slice(0, 120) + "). Nothing was charged.";
  }
  // Wallet errors by EIP-1193 code, not message text.
  function walletErrorText(e, what) {
    var code = e && (e.code != null ? e.code : e.cause && e.cause.code);
    if (code === 4001 || code === "ACTION_REJECTED") return what === "switch" ? "Network switch cancelled in the wallet." : what === "connect" ? "Connection cancelled in the wallet." : "Signature cancelled. Nothing was charged.";
    if (code === -32002) return "Your wallet already has a request waiting. Open the wallet to finish or cancel it.";
    if (code === 4100) return "The wallet did not allow this request. Unlock it and connect this site.";
    if (code === 4200) return "This wallet cannot sign this kind of payment. Try MetaMask or Coinbase Wallet.";
    if (code === 4902) return "The wallet does not know this network yet.";
    var msg = (e && (e.shortMessage || e.message)) || "";
    return "The wallet returned an error" + (msg ? ": " + String(msg).slice(0, 140) : ".");
  }
  return { b64ToJson: b64ToJson, jsonToB64: jsonToB64, chainIdOf: chainIdOf, pickAccept: pickAccept, authorizationFor: authorizationFor, typedData: typedData, paymentPayload: paymentPayload, paymentHeader: paymentHeader, balanceOfData: balanceOfData, usd: usd, hexChain: hexChain, reasonText: reasonText, walletErrorText: walletErrorText };
})();`;

export const BUY_PRODUCTS = [
  { id: "briefing", label: "Weather briefing", price: BRIEFING_PRICE, path: "/briefing", city: "any" },
  { id: "market-brief", label: "Market brief (Polymarket temperature)", price: MARKET_BRIEF_PRICE, path: "/market-brief", city: "market" },
  { id: "signals", label: "Agent vs market, all markets", price: SIGNAL_ALL_PRICE, path: "/signal/weather-markets", city: "none" },
] as const;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const usd = (units: string) => "$" + (Number(units) / 1e6).toFixed(2);

export function buyHtml(opts: { cities: string[]; marketCities: string[]; basePayments: boolean }) {
  const cfg = {
    options: buyPayOptions(opts.basePayments),
    chains: BUY_CHAINS,
    products: BUY_PRODUCTS,
    marketCities: opts.marketCities,
    explorers: { "eip155:8453": "https://basescan.org/tx/", "eip155:42220": "https://celoscan.io/tx/", "eip155:11142220": "https://celo-sepolia.blockscout.com/tx/" },
  };
  const cityList = opts.cities.map((c) => `<option value="${esc(c)}"></option>`).join("");
  const marketOptions = opts.marketCities.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  const productOptions = BUY_PRODUCTS.map((p) => `<option value="${p.id}">${esc(p.label)} - ${usd(p.price)}</option>`).join("");
  const networks = opts.basePayments ? "Base or Celo" : IS_MAINNET ? "Celo" : "Celo Sepolia";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Buy with any wallet - x402 Weather Agent</title>
<meta name="description" content="Buy a weather briefing, market brief or agent vs market signals with MetaMask, Coinbase Wallet or any browser wallet, paid in USDC on Base or USDC/USDT on Celo.">
${THEME_HEAD_SCRIPT}
<style>
${PAGE_CSS}
main{max-width:520px;padding:28px 18px 40px}
h1{font-size:26px}
label p{margin:0 0 6px;color:var(--text);font-weight:600;font-size:14px}
select,input,button{width:100%;font:inherit;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--text);margin:0 0 12px}
button{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:700;cursor:pointer}
button.alt{background:var(--card);border-color:var(--line);color:var(--text)}
button:disabled{opacity:.55;cursor:default}
.opts{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin:0 0 12px}
.opt{display:flex;align-items:center;gap:8px;border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:var(--card);color:var(--text);font-size:14px;cursor:pointer}
.opt input{width:auto;margin:0}
.opt.on{border-color:var(--accent)}
.opt.off{opacity:.45}
.acct{font-size:13px;margin:0 0 12px}
.state{min-height:24px;margin:4px 0 14px}
.state.err{color:var(--err)}
.wx{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:0 0 14px;overflow-wrap:anywhere}
.wx .big{font-size:40px;font-weight:700;color:var(--text)}
.wx p{margin:4px 0}
.wx h3{margin:10px 0 4px;font-size:15px;color:var(--text)}
.wx table{margin:6px 0;font-size:13px}
.wx th,.wx td{padding:6px 8px}
.wallets{display:grid;gap:8px;margin:0 0 12px}
.wallets button{display:flex;align-items:center;justify-content:center;gap:8px;margin:0}
.wallets img{width:22px;height:22px;border-radius:5px}
.links{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 12px}
.links .btn{flex:1 1 200px;text-align:center}
.hidden{display:none}
</style>
</head>
<body>
${THEME_TOGGLE}
<main>
<h1>Buy with any wallet</h1>
<p>Weather and Polymarket temperature data from an autonomous agent, paid per request in ${opts.basePayments ? "USDC on Base, or USDC or USDT on Celo" : IS_MAINNET ? "USDC or USDT on Celo" : "USDC on Celo Sepolia"}. Works with MetaMask, Coinbase Wallet and other browser wallets. No account, no gas: you sign one payment and the data appears here.</p>

<section id="nowallet" class="hidden">
<div class="wx">
<p><b>No wallet found in this browser.</b></p>
<p>On a phone, open this page inside your wallet app's browser:</p>
<div class="links">
<a class="btn primary" id="mm-link" href="https://metamask.app.link/dapp/x402-weather-agent.onrender.com/buy" rel="noopener">Open in MetaMask</a>
<a class="btn" id="cb-link" href="https://go.cb-w.com/dapp?cb_url=https%3A%2F%2Fx402-weather-agent.onrender.com%2Fbuy" rel="noopener">Open in Coinbase Wallet</a>
</div>
<p>On a computer, install a wallet extension and reload: <a href="https://metamask.io/download/" rel="noopener" target="_blank">MetaMask</a> or <a href="https://www.coinbase.com/wallet/downloads" rel="noopener" target="_blank">Coinbase Wallet</a>. In MiniPay, use <a href="/minipay">the MiniPay page</a>.</p>
</div>
</section>

<section id="minipay" class="hidden">
<div class="wx"><p>You are in MiniPay. MiniPay pays with a plain transfer, so it has its own page: <a href="/minipay">buy the briefing in MiniPay</a>.</p></div>
</section>

<section id="app">
<label for="product"><p>What to buy</p></label>
<select id="product">${productOptions}</select>
<div id="city-any"><label for="city"><p>City</p></label>
<input id="city" list="cities" value="NYC" autocomplete="off" placeholder="Any city, e.g. Lagos or Paris, FR" maxlength="80"><datalist id="cities">${cityList}</datalist></div>
<div id="city-market" class="hidden"><label for="mcity"><p>Market city</p></label>
<select id="mcity">${marketOptions}</select></div>
<p style="margin:0 0 6px;color:var(--text);font-weight:600;font-size:14px">Pay with</p>
<div class="opts" id="opts" role="radiogroup" aria-label="Pay with"></div>
<div class="wallets hidden" id="wallets"></div>
<p class="acct hidden" id="acct"></p>
<button id="pay" type="button">Connect wallet</button>
<div id="state" class="state" role="status" aria-live="polite"></div>
<div id="out" class="wx hidden"></div>
<p id="dl" class="hidden"><a id="dl-a" href="#" download="x402-weather-data.json">Download the JSON</a></p>
</section>

<h2 id="how">How it works</h2>
<p>Pick what to buy and how to pay, then tap Pay. Your wallet may ask to switch to ${networks} (and to add the network the first time), then to sign a payment of the exact price to the agent. Signing costs no gas: the payment is submitted by the x402 facilitator and settled only after the data is ready, so a failed request is not charged. You need the token itself (USDC or USDT) on that network; no ETH or CELO is needed.</p>
<p>Developers and agents can buy the same data over x402 directly: see <a href="${REPO}#public-endpoints-for-agents" rel="noopener">the x402 docs</a>.</p>

<h2 id="privacy">Privacy</h2>
<p>No account and no sign-in. The page reads your wallet address only to build the payment. The service keeps nothing about you; payments are public on the blockchain.</p>

<footer>
<p><a href="/">x402 Weather Agent</a> - <a href="#how">How it works</a> - <a href="/terms">Terms</a> - <a href="#privacy">Privacy</a> - <a href="${REPO}/issues" rel="noopener">Support</a></p>
<p>Telegram: <a href="https://t.me/WeatherMarketAlerts" target="_blank" rel="noopener">Alerts channel</a> · <a href="https://t.me/WeatherMarketAlertsBot" target="_blank" rel="noopener">Bot (/city, /cities)</a></p>
<p>Developer: <a href="https://github.com/pedieth" target="_blank" rel="noopener">pedieth</a>. Not financial advice. Not affiliated with Polymarket, MetaMask, Coinbase or Opera. Weather data: US National Weather Service; data from MET Norway, licensed under CC BY 4.0.</p>
</footer>
</main>
<script>
${BUY_CORE_JS}
(function () {
  var CFG = ${JSON.stringify(cfg).replace(/</g, "\\u003c")};
  var C = BuyCore;
  var $ = function (id) { return document.getElementById(id); };
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var eth = null, account = null, busy = false, live = null, wallets = [];
  var btn = $("pay");

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function link(u) { u = String(u || ""); return u.indexOf("https://") === 0 || u.indexOf("http://") === 0 ? esc(u) : "#"; }
  function setState(text, err, html) { var s = $("state"); s.className = "state" + (err ? " err" : ""); if (html) s.innerHTML = text; else s.textContent = text; }
  function fail(msg) { var e = new Error(msg); e.shown = true; return e; }
  function product() { var id = $("product").value; for (var i = 0; i < CFG.products.length; i++) if (CFG.products[i].id === id) return CFG.products[i]; return CFG.products[0]; }
  function option() { var r = document.querySelector('input[name="pay"]:checked'); return r ? CFG.options[Number(r.value)] : null; }
  function chainName(network) { var id = C.chainIdOf(network); return (CFG.chains[id] && CFG.chains[id].chainName) || network; }

  // Deep links carry this exact page (with any ?product=&city=).
  (function () {
    var here = location.host + location.pathname + location.search;
    $("mm-link").href = "https://metamask.app.link/dapp/" + here;
    $("cb-link").href = "https://go.cb-w.com/dapp?cb_url=" + encodeURIComponent(location.href);
  })();

  // Preselect from the URL: /buy?product=market-brief&city=London
  (function () {
    var q = new URLSearchParams(location.search);
    var p = q.get("product"), c = q.get("city");
    if (p && CFG.products.some(function (x) { return x.id === p; })) $("product").value = p;
    if (c) { $("city").value = c.slice(0, 80); var m = $("mcity"); for (var i = 0; i < m.options.length; i++) if (m.options[i].value.toLowerCase() === c.toLowerCase()) m.value = m.options[i].value; }
  })();

  function drawOptions() {
    var h = "", firstOn = -1, chosen = option();
    for (var i = 0; i < CFG.options.length; i++) {
      var o = CFG.options[i];
      var on = !live || live.some(function (a) { return a.network === o.network && a.asset.toLowerCase() === o.asset.toLowerCase(); });
      if (on && firstOn < 0) firstOn = i;
      var checked = chosen ? chosen === o && on : false;
      h += '<label class="opt' + (on ? "" : " off") + '"><input type="radio" name="pay" value="' + i + '"' + (on ? "" : " disabled") + (checked ? " checked" : "") + "> " + esc(o.symbol) + " on " + esc(o.chain) + "</label>";
    }
    $("opts").innerHTML = h;
    if (!document.querySelector('input[name="pay"]:checked') && firstOn >= 0) document.querySelector('input[name="pay"][value="' + firstOn + '"]').checked = true;
    marks();
  }
  function marks() {
    var rs = document.querySelectorAll('input[name="pay"]');
    for (var i = 0; i < rs.length; i++) rs[i].parentNode.classList.toggle("on", rs[i].checked);
    label();
  }
  function label() {
    if (busy) return;
    var o = option(), p = product();
    btn.disabled = !o;
    btn.textContent = !account ? "Connect wallet" : o ? "Pay " + C.usd(p.price) + " in " + o.symbol + " on " + o.chain : "No payment option available";
  }
  function showCity() {
    var p = product();
    $("city-any").classList.toggle("hidden", p.city !== "any");
    $("city-market").classList.toggle("hidden", p.city !== "market");
    label();
  }
  function routeUrl() {
    var p = product();
    if (p.city === "any") { var c = $("city").value.trim(); if (!c) throw fail("Type a city first."); return p.path + "?city=" + encodeURIComponent(c); }
    if (p.city === "market") return p.path + "?city=" + encodeURIComponent($("mcity").value);
    return p.path;
  }

  // GET the paid route without payment: the live 402 (or a free 400 for a bad input).
  function challenge(url) {
    return fetch(url, { headers: { accept: "application/json" } }).then(function (res) {
      if (res.status === 402) {
        var h = res.headers.get("payment-required");
        if (h) return C.b64ToJson(h);
        return res.json().then(function (b) { if (b && b.accepts) return b; throw fail("The server did not say how to pay. Please try again."); });
      }
      return res.json().catch(function () { return {}; }).then(function (b) {
        throw fail(res.status === 400 ? (b.error || "That input is not available.") : res.status === 429 ? "Too many requests. Wait a minute and try again." : "The server answered " + res.status + ". Please try again.");
      });
    });
  }

  // Live options: keep only what the live 402 lists (e.g. Base hidden during a facilitator outage).
  challenge("/briefing?city=NYC").then(function (req) { live = req.accepts || []; drawOptions(); }).catch(function () {});

  // Wallet discovery: EIP-6963 first, then window.ethereum (and its legacy providers list).
  window.addEventListener("eip6963:announceProvider", function (ev) {
    var d = ev.detail;
    if (!d || !d.provider || !d.info) return;
    if (wallets.some(function (w) { return w.info.uuid === d.info.uuid; })) return;
    wallets.push(d);
  });
  try { window.dispatchEvent(new Event("eip6963:requestProvider")); } catch (e) {}

  function walletList() {
    var list = wallets.slice();
    var inj = window.ethereum;
    if (!list.length && inj) {
      var arr = inj.providers && inj.providers.length ? inj.providers : [inj];
      for (var i = 0; i < arr.length; i++) list.push({ info: { name: arr[i].isCoinbaseWallet ? "Coinbase Wallet" : arr[i].isMetaMask ? "MetaMask" : "Browser wallet", icon: "", uuid: "inj" + i }, provider: arr[i] });
    }
    return list;
  }

  function onChainChanged() { if (!busy) label(); }
  function onAccounts(a) { account = a && a[0] ? a[0] : null; showAccount(); label(); }
  function showAccount() {
    var el = $("acct");
    if (!account) { el.classList.add("hidden"); return; }
    el.textContent = "Wallet: " + account.slice(0, 6) + "..." + account.slice(-4);
    el.classList.remove("hidden");
  }

  function connectWith(p) {
    eth = p;
    $("wallets").classList.add("hidden");
    setState("Connect in your wallet...");
    return eth.request({ method: "eth_requestAccounts", params: [] }).then(function (a) {
      account = a && a[0] ? a[0] : null;
      if (!account) throw fail("The wallet did not share an account.");
      try { eth.on && eth.on("accountsChanged", onAccounts); eth.on && eth.on("chainChanged", onChainChanged); } catch (e) {}
      showAccount();
      setState("");
      label();
    }, function (e) { eth = null; throw fail(C.walletErrorText(e, "connect")); });
  }

  function connect() {
    var list = walletList();
    if (!list.length) { $("nowallet").classList.remove("hidden"); setState("No wallet found. Open this page in a wallet app, or install one.", true); return Promise.resolve(); }
    if (list.length === 1) return connectWith(list[0].provider);
    var box = $("wallets"), h = "";
    for (var i = 0; i < list.length; i++) {
      var icon = String(list[i].info.icon || "").indexOf("data:image/") === 0 ? '<img alt="" src="' + esc(list[i].info.icon) + '">' : "";
      h += '<button type="button" class="alt" data-w="' + i + '">' + icon + esc(list[i].info.name || "Wallet") + "</button>";
    }
    box.innerHTML = h;
    box.classList.remove("hidden");
    setState("Choose a wallet.");
    box.onclick = function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest("button[data-w]") : null;
      if (!b) return;
      connectWith(list[Number(b.getAttribute("data-w"))].provider).catch(function (e) { setState(e && e.shown ? e.message : "Could not connect.", true); });
    };
    return Promise.resolve();
  }

  // Switch to the payment's chain; add it first if the wallet does not know it.
  function ensureChain(network) {
    var id = C.chainIdOf(network), want = C.hexChain(id);
    return eth.request({ method: "eth_chainId", params: [] }).then(function (cur) {
      if (parseInt(cur, 16) === id) return;
      setState("Switch your wallet to " + chainName(network) + "...");
      return eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] }).catch(function (e) {
        var code = e && (e.code != null ? e.code : e.data && e.data.originalError && e.data.originalError.code);
        if (code === 4001) throw fail(C.walletErrorText(e, "switch"));
        if (code !== 4902 && code !== -32603 && !/unrecognized|not added|unknown chain/i.test(String(e && e.message))) throw fail(C.walletErrorText(e, "switch"));
        if (!CFG.chains[id]) throw fail("Add " + chainName(network) + " to your wallet and try again.");
        setState("Add " + chainName(network) + " to your wallet...");
        return eth.request({ method: "wallet_addEthereumChain", params: [CFG.chains[id]] }).then(function () {
          return eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] }).catch(function () {});
        }, function (e2) { throw fail(C.walletErrorText(e2, "switch")); });
      }).then(function () { return sleep(300); }).then(function () {
        return eth.request({ method: "eth_chainId", params: [] });
      }).then(function (now) {
        if (parseInt(now, 16) !== id) throw fail("Your wallet is still on another network. Switch it to " + chainName(network) + " and tap Pay again.");
      });
    });
  }

  function checkBalance(accept, o) {
    return eth.request({ method: "eth_call", params: [{ to: accept.asset, data: C.balanceOfData(account) }, "latest"] }).then(function (r) {
      var bal = BigInt(r && r !== "0x" ? r : 0);
      if (bal < BigInt(accept.amount)) throw fail("Not enough " + o.symbol + " on " + o.chain + ": this costs " + C.usd(accept.amount) + ", the wallet has " + C.usd(bal) + ". Add " + o.symbol + " on " + o.chain + " or pick another option.");
    }, function () { /* balance unreadable: the facilitator still checks it */ });
  }

  function nonce() {
    var b = new Uint8Array(32);
    crypto.getRandomValues(b);
    var h = "0x";
    for (var i = 0; i < b.length; i++) h += ("0" + b[i].toString(16)).slice(-2);
    return h;
  }

  function td(rows) { return "<table>" + rows.map(function (r) { return "<tr>" + r.map(function (c) { return "<td>" + c + "</td>"; }).join("") + "</tr>"; }).join("") + "</table>"; }
  function pct(x) { return x == null ? "-" : Math.round(x * 1000) / 10 + "%"; }
  function render(p, b) {
    var h = "";
    if (p.id === "briefing") {
      var u = b.unit === "C" ? "C" : "F";
      var rain = b.precipChanceToday != null ? "Chance of rain: " + b.precipChanceToday + "% today, " + b.precipChanceTomorrow + "% tomorrow"
        : b.precipMmToday != null ? "Rain: " + b.precipMmToday + " mm today, " + b.precipMmTomorrow + " mm tomorrow" : "";
      h = "<p>" + esc(b.city) + " now</p><div class=big>" + esc(b.currentTemp) + "&deg;" + u + "</div>" +
        "<p>Today: high " + esc(b.todayMax) + "&deg;, low " + esc(b.todayMin) + "&deg;</p>" +
        "<p>Tomorrow: high " + esc(b.tomorrowMax) + "&deg;, low " + esc(b.tomorrowMin) + "&deg;</p>" +
        (rain ? "<p>" + esc(rain) + "</p>" : "") + "<p style='font-size:13px'>" + esc(b.attribution || ("Source: " + (b.source || ""))) + "</p>";
    } else if (p.id === "market-brief") {
      var u2 = "&deg;" + esc(b.unit || "");
      h = "<p>" + esc(b.city) + " - " + esc(b.date) + "</p>" +
        (b.projectedHigh != null ? "<div class=big>" + esc(b.projectedHigh) + u2 + "</div><p>Projected high</p>" : "") +
        td([
          ["Station", esc(b.station && (b.station.icao + (b.station.name ? " (" + b.station.name + ")" : "")))],
          ["Observed high so far", b.observed ? esc(b.observed.high) + u2 + " at " + esc(b.observed.highAt) : "-"],
          ["Forecast high", b.forecast && b.forecast.high != null ? esc(b.forecast.high) + u2 : "-"],
          ["Bracket (observed / forecast / projected)", esc((b.observedBracket || "-") + " / " + (b.forecastBracket || "-") + " / " + (b.projectedBracket || "-"))],
        ]) +
        (b.market && b.market.url ? "<p><a href='" + link(b.market.url) + "' target='_blank' rel='noopener'>" + esc(b.market.title || "View market") + "</a></p>" : "") +
        ((b.warnings || []).length ? "<p>" + b.warnings.map(esc).join("<br>") + "</p>" : "") +
        "<p style='font-size:13px'>" + esc(b.disclaimer || "") + "</p>";
    } else {
      var ms = b.markets || [];
      h = "<p>" + ms.length + " markets, model " + esc(b.model || "") + "</p>" +
        ms.slice(0, 60).map(function (m) {
          var d = m.largest_difference;
          return "<h3>" + esc(m.city) + " - " + esc(m.date) + "</h3><p>Forecast high " + esc(m.forecast && m.forecast.high) + "&deg;" + esc(m.unit) +
            (d ? "; largest difference: " + esc(d.label) + " agent " + pct(d.agentProbability) + " vs market " + pct(d.marketProbability) : "") +
            (m.url ? " <a href='" + link(m.url) + "' target='_blank' rel='noopener'>market</a>" : "") + "</p>";
        }).join("") + "<p style='font-size:13px'>" + esc(b.disclaimer || "") + "</p>";
    }
    $("out").innerHTML = h;
    $("out").classList.remove("hidden");
    try {
      var a = $("dl-a");
      if (a.href && a.href.indexOf("blob:") === 0) URL.revokeObjectURL(a.href);
      a.href = URL.createObjectURL(new Blob([JSON.stringify(b, null, 2)], { type: "application/json" }));
      a.download = "x402-" + p.id + ".json";
      $("dl").classList.remove("hidden");
    } catch (e) {}
  }

  function pay() {
    var p = product(), o = option(), url, required, accept, auth;
    if (!o) return Promise.reject(fail("Pick how to pay."));
    url = routeUrl();
    $("out").classList.add("hidden");
    $("dl").classList.add("hidden");
    setState("Getting the price...");
    return challenge(url).then(function (req) {
      required = req;
      live = req.accepts || live;
      accept = C.pickAccept(req, o.network, o.asset);
      if (!accept) { drawOptions(); throw fail(o.symbol + " on " + o.chain + " is not available right now. Pick another option."); }
      return ensureChain(accept.network);
    }).then(function () {
      setState("Checking your " + o.symbol + " balance...");
      return checkBalance(accept, o);
    }).then(function () {
      auth = C.authorizationFor(accept, account, Math.floor(Date.now() / 1000), nonce());
      setState("Sign the " + C.usd(accept.amount) + " payment in your wallet (no gas)...");
      return eth.request({ method: "eth_signTypedData_v4", params: [account, JSON.stringify(C.typedData(accept, auth))] }).catch(function (e) { throw fail(C.walletErrorText(e, "sign")); });
    }).then(function (sig) {
      if (typeof sig !== "string" || !/^0x[0-9a-fA-F]+$/.test(sig)) throw fail("The wallet returned no signature. Nothing was charged.");
      setState("Paying and getting your data...");
      return fetch(url, { headers: { accept: "application/json", "payment-signature": C.paymentHeader(required, accept, auth, sig) } });
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (res.ok) {
          var settle = null;
          try { var h = res.headers.get("payment-response"); settle = h ? C.b64ToJson(h) : null; } catch (e) {}
          render(p, body);
          var tx = settle && settle.transaction, base = settle && CFG.explorers[settle.network || accept.network];
          setState("Paid " + C.usd(accept.amount) + " in " + o.symbol + " on " + o.chain + "." + (tx && base ? " <a href='" + base + esc(tx) + "' target='_blank' rel='noopener'>Receipt</a>" : ""), false, true);
          return;
        }
        if (res.status === 402) {
          var reason = body && (body.error || body.invalidReason);
          try { var ph = res.headers.get("payment-required"); if (ph) { var d = C.b64ToJson(ph); reason = d.error || reason; } } catch (e) {}
          throw fail(C.reasonText(reason === "Payment required" ? "" : reason));
        }
        if (res.status === 502 || res.status === 404) throw fail("The data could not be produced right now (" + (body.error ? String(body.error).slice(0, 120) : res.status) + "). The payment was not settled, nothing was charged. Please try again later.");
        throw fail("The server answered " + res.status + ". Nothing was charged. Please try again.");
      });
    });
  }

  btn.addEventListener("click", function () {
    if (busy) return;
    if (!account) { connect().catch(function (e) { setState(e && e.shown ? e.message : "Could not connect.", true); }); return; }
    busy = true; btn.disabled = true;
    pay().catch(function (e) { setState(e && e.shown ? e.message : "Something went wrong. Nothing was charged. Please try again.", true); })
      .then(function () { busy = false; label(); });
  });
  $("product").addEventListener("change", showCity);
  $("opts").addEventListener("change", marks);

  drawOptions();
  showCity();
  // MiniPay cannot sign x402: send its users to /minipay. Wallet discovery is
  // async (EIP-6963), so the no-wallet hint waits a moment.
  setTimeout(function () {
    if (window.ethereum && window.ethereum.isMiniPay) { $("minipay").classList.remove("hidden"); return; }
    if (!walletList().length) $("nowallet").classList.remove("hidden");
  }, 600);
})();
</script>
</body>
</html>`;
}
