// GET /minipay: a small Mini App page for MiniPay users.
//
// MiniPay injects an EIP-1193 provider (window.ethereum.isMiniPay === true),
// connects on load and has no message signing, so this page pays with a plain
// ERC-20 transfer and asks the server to check it (POST /minipay/briefing).
// No libraries: the provider is called directly, which keeps the page a few KB.
// Following MiniPay's listing rules: no connect button, the wallet address is
// never shown, USDT first, "network fee" wording, pre-flight balance check
// against amount plus network fee, and three clear transaction states.
import { PAGE_CSS } from "./landing.js";
import { THEME_HEAD_SCRIPT, THEME_TOGGLE } from "./theme.js";
import { USDC, USDT, USDC_FEE_ADAPTER, USDT_FEE_ADAPTER, BRIEFING_PRICE, CHAIN_ID } from "./config.js";

const REPO = "https://github.com/pedieth/x402-weather-agent";

export function miniPayHtml(opts: { payTo: string; cities: string[] }) {
  const cfg = {
    payTo: opts.payTo,
    chainId: CHAIN_ID,
    price: BRIEFING_PRICE,
    // USDT first: MiniPay requires it, and most MiniPay wallets hold it.
    tokens: [
      { symbol: "USDT", address: USDT, feeCurrency: USDT_FEE_ADAPTER },
      { symbol: "USDC", address: USDC, feeCurrency: USDC_FEE_ADAPTER },
    ],
  };
  const options = opts.cities.map((c) => `<option value="${c}">${c}</option>`).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Weather briefing for MiniPay - x402 Weather Agent</title>
<meta name="description" content="Buy a two-day weather briefing for $0.01 from MiniPay, paid in USDT or USDC on Celo.">
${THEME_HEAD_SCRIPT}
<style>
${PAGE_CSS}
main{max-width:520px;padding:28px 18px 40px}
h1{font-size:26px}
select,button{width:100%;font:inherit;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--text);margin:0 0 12px}
button{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:700}
button:disabled{opacity:.55}
.state{min-height:24px;margin:4px 0 14px}
.state.err{color:var(--err)}
.wx{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:0 0 14px}
.wx .big{font-size:40px;font-weight:700;color:var(--text)}
.wx p{margin:4px 0}
.hidden{display:none}
</style>
</head>
<body>
${THEME_TOGGLE}
<main>
<h1>Weather briefing</h1>
<p>A two-day forecast for one city, sold by an autonomous agent on Celo. Price: $0.01 in USDT or USDC, plus a small network fee.</p>

<section id="outside" class="hidden">
<p>This page is made for the MiniPay wallet and opens inside it. With MetaMask, Coinbase Wallet or another browser wallet, <a href="/buy">buy with any wallet</a> (USDC on Base, or USDC or USDT on Celo). In another browser or from code, buy the same briefing with x402 at <code>GET /briefing?city=NYC</code>. See <a href="/">the agent's page</a> and <a href="${REPO}#public-endpoints-for-agents" rel="noopener">the x402 docs</a>.</p>
</section>

<section id="app" class="hidden">
<label for="city"><p>City</p></label>
<select id="city">${options}</select>
<button id="pay" disabled>Connecting...</button>
<div id="state" class="state" role="status" aria-live="polite"></div>
<div id="wx" class="wx hidden"></div>
</section>

<h2 id="how">How to use</h2>
<p>Pick a city and tap Pay. MiniPay asks you to confirm a $0.01 payment to the agent. When it is confirmed, the briefing appears here. Each payment unlocks one briefing, within 30 minutes.</p>

<h2 id="about">About</h2>
<p>The x402 Weather Agent sells weather briefings to people and to other agents, and buys data for itself, from its own wallet on Celo. Weather data comes from the US National Weather Service and MET Norway.</p>

<h2 id="privacy">Privacy</h2>
<p>No account and no sign-in. The service keeps nothing about you: it only remembers recent payment transaction ids for a short time so each payment unlocks one briefing. Payments are public on the Celo blockchain.</p>

<footer>
<p><a href="#about">About</a> - <a href="#how">How to use</a> - <a href="/terms">Terms</a> - <a href="#privacy">Privacy</a> - <a href="${REPO}/issues" rel="noopener">Support</a></p>
<p>Telegram: <a href="https://t.me/WeatherMarketAlerts" target="_blank" rel="noopener">Alerts channel</a> · <a href="https://t.me/WeatherMarketAlertsBot" target="_blank" rel="noopener">Bot (/city, /cities)</a></p>
<p>Operated by pedieth, not by Opera or MiniPay. Weather data: US National Weather Service; data from MET Norway, licensed under CC BY 4.0.</p>
</footer>
</main>
<script>
(function () {
  var CFG = ${JSON.stringify(cfg)};
  var eth = window.ethereum;
  var $ = function (id) { return document.getElementById(id); };
  if (!eth || !eth.isMiniPay) { $("outside").classList.remove("hidden"); return; }
  $("app").classList.remove("hidden");

  var account = null;
  var btn = $("pay");
  function setState(text, err, html) {
    var s = $("state");
    s.className = "state" + (err ? " err" : "");
    if (html) s.innerHTML = text; else s.textContent = text;
  }
  function hex(n) { return "0x" + n.toString(16); }
  function pad(h) { return h.replace(/^0x/, "").toLowerCase().padStart(64, "0"); }
  function usd(units) { return "$" + (Number(units) / 1e6).toFixed(2); }
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  function balanceOf(token) {
    return eth.request({ method: "eth_call", params: [{ to: token, data: "0x70a08231" + pad(account) }, "latest"] })
      .then(function (r) { return BigInt(r && r !== "0x" ? r : 0); });
  }
  function transferData(to, amount) { return "0xa9059cbb" + pad(to) + pad(amount.toString(16)); }

  // Network fee in token units (6 decimals). The fee adapter quotes prices at
  // 18 decimals. If the estimate fails, assume a generous $0.005.
  function feeFor(t) {
    var tx = { from: account, to: t.address, data: transferData(CFG.payTo, BigInt(CFG.price)), feeCurrency: t.feeCurrency };
    return Promise.all([
      eth.request({ method: "eth_estimateGas", params: [tx] }),
      eth.request({ method: "eth_gasPrice", params: [t.feeCurrency] }),
    ]).then(function (r) {
      var fee = (BigInt(r[0]) * BigInt(r[1]) * 12n) / 10n / 1000000000000n;
      return fee > 1000n ? fee : 1000n;
    }).catch(function () { return 5000n; });
  }

  // Pick the first stablecoin (USDT, then USDC) that covers price + network fee.
  function pickToken() {
    var price = BigInt(CFG.price);
    return CFG.tokens.reduce(function (p, t) {
      return p.then(function (found) {
        if (found) return found;
        return balanceOf(t.address).then(function (bal) {
          if (bal < price) return null;
          return feeFor(t).then(function (fee) { return bal >= price + fee ? t : null; });
        }).catch(function () { return null; });
      });
    }, Promise.resolve(null));
  }

  function waitReceipt(hash) {
    var tries = 0;
    function poll() {
      return eth.request({ method: "eth_getTransactionReceipt", params: [hash] }).then(function (r) {
        if (r) return r;
        if (++tries > 40) return null;
        return sleep(1500).then(poll);
      }).catch(function () { return null; });
    }
    return poll();
  }

  function redeem(hash, city) {
    var tries = 0;
    function attempt() {
      return fetch("/minipay/briefing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tx: hash, city: city }),
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          if (res.ok) return body;
          if ((res.status === 404 || res.status === 503 || res.status === 502) && ++tries < 8) return sleep(2500).then(attempt);
          var e = new Error(body.error || "the briefing could not be delivered");
          e.status = res.status;
          throw e;
        });
      });
    }
    return attempt();
  }

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function show(b) {
    var u = b.unit === "C" ? "C" : "F";
    var rain = b.precipChanceToday != null
      ? "Chance of rain: " + b.precipChanceToday + "% today, " + b.precipChanceTomorrow + "% tomorrow"
      : b.precipMmToday != null ? "Rain: " + b.precipMmToday + " mm today, " + b.precipMmTomorrow + " mm tomorrow" : "";
    var w = $("wx");
    w.innerHTML = "<p>" + esc(b.city) + " now</p><div class=big>" + esc(b.currentTemp) + "&deg;" + u + "</div>" +
      "<p>Today: high " + esc(b.todayMax) + "&deg;, low " + esc(b.todayMin) + "&deg;</p>" +
      "<p>Tomorrow: high " + esc(b.tomorrowMax) + "&deg;, low " + esc(b.tomorrowMin) + "&deg;</p>" +
      (rain ? "<p>" + esc(rain) + "</p>" : "") +
      "<p style='font-size:13px'>" + esc(b.attribution || ("Source: " + (b.source || ""))) + "</p>";
    w.classList.remove("hidden");
  }

  // Error codes, not message text: wallet messages change between versions.
  function walletError(e) {
    var code = e && (e.code || (e.cause && e.cause.code));
    if (code === 4001 || (e && e.name === "UserRejectedRequestError")) return "Payment cancelled. Nothing was charged.";
    if (code === 4100) return "MiniPay did not allow this request.";
    if (code === -32603 || code === -32000) return "The payment could not be sent. Check your balance and try again.";
    return "The payment could not be sent. Please try again.";
  }

  btn.addEventListener("click", function () {
    var city = $("city").value;
    btn.disabled = true;
    $("wx").classList.add("hidden");
    setState("Checking your balance...");
    pickToken().then(function (t) {
      if (!t) {
        setState("Not enough USDT or USDC for $0.01 plus the network fee. <a href='https://link.minipay.xyz/add_cash?tokens=USDT,USDC'>Deposit</a> and try again.", true, true);
        btn.disabled = false;
        return;
      }
      setState("Confirm the payment in MiniPay...");
      var tx = { from: account, to: t.address, data: transferData(CFG.payTo, BigInt(CFG.price)), feeCurrency: t.feeCurrency };
      return eth.request({ method: "eth_sendTransaction", params: [tx] }).then(function (hash) {
        setState("Payment pending...");
        return waitReceipt(hash).then(function (r) {
          if (r && r.status === "0x0") throw Object.assign(new Error("Payment failed onchain. Nothing was charged except the network fee."), { shown: true });
          setState("Payment confirmed. Getting your briefing...");
          return redeem(hash, city).then(function (b) {
            show(b);
            setState("Paid " + usd(CFG.price) + " in " + t.symbol + ". <a href='https://link.minipay.xyz/receipt?tx=" + hash + "'>Receipt</a>", false, true);
          }).catch(function (e) {
            throw Object.assign(new Error((e.message || "The briefing could not be delivered") + ". Your payment id is " + hash + ", open a support issue with it for a refund."), { shown: true });
          });
        });
      }, function (e) { throw Object.assign(new Error(walletError(e)), { shown: true }); });
    }).catch(function (e) {
      setState(e && e.shown ? e.message : "Something went wrong. Please try again.", true);
    }).then(function () { btn.disabled = false; btn.textContent = "Pay $0.01 and get the briefing"; });
  });

  // MiniPay connects on load: no connect button, no signature.
  eth.request({ method: "eth_requestAccounts", params: [] }).then(function (accts) {
    account = accts && accts[0];
    if (!account) throw new Error("no account");
    return eth.request({ method: "eth_chainId", params: [] }).catch(function () { return null; });
  }).then(function (chainId) {
    if (chainId && parseInt(chainId, 16) !== CFG.chainId) {
      btn.textContent = "Wrong network";
      setState(CFG.chainId === 42220 ? "Turn off testnet mode in MiniPay to use this page." : "This page runs on the Celo test network.", true);
      return;
    }
    btn.disabled = false;
    btn.textContent = "Pay $0.01 and get the briefing";
  }).catch(function () {
    btn.textContent = "Wallet not connected";
    setState("MiniPay did not connect. Close and reopen this page.", true);
  });
})();
</script>
</body>
</html>`;
}
