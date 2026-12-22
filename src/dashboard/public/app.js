/* Dashboard frontend. Talks ONLY to the localhost API — never to Alpaca. */

const $ = (id) => document.getElementById(id);
const fmtUsd = (n) => (n === null || n === undefined) ? "—" : n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const fmtNum = (n, d = 2) => (n === null || n === undefined) ? "—" : Number(n).toFixed(d);
const fmtTime = (t) => t ? new Date(t).toLocaleString() : "—";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return "—";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return (d ? `${d}d ` : "") + (h ? `${h}h ` : "") + `${m}m ${s % 60}s`;
}

async function getJson(url) {
  const res = await fetch(url);
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.error || res.statusText), { status: res.status, body });
  return body;
}

// ---------- confirmation dialog ----------

function confirmDialog({ title, text, typed }) {
  return new Promise((resolve) => {
    const dlg = $("confirm-dialog");
    $("dlg-title").textContent = title;
    $("dlg-text").textContent = text;
    const input = $("dlg-input");
    input.value = "";
    input.classList.toggle("hidden", !typed);
    if (typed) input.placeholder = `type ${typed} to confirm`;
    dlg.returnValue = "cancel";
    dlg.showModal();
    dlg.addEventListener("close", () => {
      if (dlg.returnValue !== "ok") return resolve(null);
      if (typed && input.value !== typed) return resolve(null);
      resolve(typed ? input.value : true);
    }, { once: true });
  });
}

// ---------- status ----------

let currentMode = { dryRun: true };

async function refreshStatus() {
  try {
    const s = await getJson("/api/status");
    currentMode = s.mode;
    const pill = $("bot-state");
    pill.textContent = s.bot.state.toUpperCase();
    pill.className = `pill ${s.bot.state}`;
    $("st-state").textContent = s.bot.state === "running"
      ? "Running" : s.bot.state === "error" ? "Running (last cycle errored)" : "Stopped";
    $("st-pid").textContent = s.bot.pid
      ? `pid ${s.bot.pid}${s.bot.managedByDashboard ? " (dashboard-managed)" : " (external)"}` : "—";
    $("st-uptime").textContent = fmtDuration(s.bot.uptimeMs);
    $("st-lastcycle").textContent = fmtTime(s.bot.lastCycleTime);
    $("st-lastmsg").textContent = s.bot.lastCycleMessage || "—";
    $("st-next").textContent = fmtTime(s.bot.nextCandleClose);
    const err = $("st-error");
    err.classList.toggle("hidden", !s.bot.lastError);
    err.textContent = s.bot.lastError || "";

    const label = $("mode-label");
    label.textContent = s.mode.label + (s.mode.dryRun ? " — no orders will be submitted" : " — paper orders possible while a loop runs");
    label.className = `mode-label ${s.mode.dryRun ? "dry" : "paper"}`;
  } catch (e) {
    $("bot-state").textContent = "API ERROR";
    $("bot-state").className = "pill error";
  }
}

// ---------- broker ----------

async function refreshBroker() {
  const el = $("account-body");
  try {
    const b = await getJson("/api/broker");
    const pos = b.positions.length === 0 ? "<p class='muted'>no open positions</p>" : `
      <table><thead><tr><th>Symbol</th><th>Side</th><th>Qty</th><th>Avg entry</th><th>Mkt value</th><th>Unreal. P/L</th></tr></thead>
      <tbody>${b.positions.map((p) => `<tr><td>${esc(p.symbol)}</td><td>${esc(p.side)}</td><td>${p.qty}</td>
        <td>${fmtUsd(p.avgEntryPrice)}</td><td>${fmtUsd(p.marketValue)}</td>
        <td class="${p.unrealizedPnl >= 0 ? "pos" : "neg"}">${fmtUsd(p.unrealizedPnl)}</td></tr>`).join("")}</tbody></table>`;
    const orders = b.openOrders.length === 0 ? "<p class='muted'>no open paper orders</p>" : `
      <table><thead><tr><th>Symbol</th><th>Side</th><th>Qty</th><th>Status</th><th>Submitted</th></tr></thead>
      <tbody>${b.openOrders.map((o) => `<tr><td>${esc(o.symbol)}</td><td>${esc(o.side)}</td><td>${o.qty}</td>
        <td>${esc(o.status)}</td><td>${fmtTime(o.submittedAt)}</td></tr>`).join("")}</tbody></table>`;
    el.innerHTML = `
      <dl>
        <dt>Account</dt><dd>${esc(b.account.accountNumber)} — ${esc(b.account.status)}</dd>
        <dt>Cash</dt><dd>${fmtUsd(b.account.cash)}</dd>
        <dt>Buying power</dt><dd>${fmtUsd(b.account.buyingPower)}</dd>
        <dt>Portfolio value</dt><dd>${fmtUsd(b.account.portfolioValue)}</dd>
      </dl>
      <h3>Positions</h3>${pos}
      <h3>Open paper orders</h3>${orders}`;
  } catch (e) {
    el.innerHTML = `<p class="error-line">Broker unavailable: ${esc(e.message)}</p>
      <p class="muted">Check that Alpaca paper keys are set in .env. Keys are never shown here.</p>`;
  }
}

// ---------- market + chart ----------

let chart, candleSeries, fastSeries, slowSeries, markersApi;

function ensureChart() {
  if (chart) return;
  const LWC = window.LightweightCharts;
  chart = LWC.createChart($("chart"), {
    layout: { background: { color: "#0e1117" }, textColor: "#8b94a5" },
    grid: { vertLines: { color: "#1a2029" }, horzLines: { color: "#1a2029" } },
    timeScale: { timeVisible: true, secondsVisible: false },
    autoSize: true,
  });
  candleSeries = chart.addSeries(LWC.CandlestickSeries, {
    upColor: "#26a269", downColor: "#e05561", borderVisible: false,
    wickUpColor: "#26a269", wickDownColor: "#e05561",
  });
  fastSeries = chart.addSeries(LWC.LineSeries, { color: "#4d9fdc", lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
  slowSeries = chart.addSeries(LWC.LineSeries, { color: "#e5a50a", lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
  markersApi = LWC.createSeriesMarkers(candleSeries, []);
}

let selectedSymbol = null; // null ⇒ dashboard uses the configured default symbol

async function refreshMarket() {
  try {
    const q = selectedSymbol ? `?symbol=${encodeURIComponent(selectedSymbol)}` : "";
    const m = await getJson(`/api/market${q}`);
    $("mk-symbol").textContent = m.symbol + (m.assetType ? ` (${m.assetType})` : "");
    $("mk-price").textContent = fmtUsd(m.latestPrice);
    $("mk-interval").textContent = m.interval;
    $("mk-candletime").textContent = fmtTime(m.lastClosedCandleTime);
    $("mk-fast-label").textContent = `${m.fastPeriod}-period MA`;
    $("mk-slow-label").textContent = `${m.slowPeriod}-period MA`;
    $("mk-fast").textContent = fmtNum(m.fastMA);
    $("mk-slow").textContent = fmtNum(m.slowMA);
    const sig = $("mk-signal");
    if (m.signal) {
      sig.textContent = m.signal.action;
      sig.className = `signal ${m.signal.action}`;
      $("mk-reason").textContent = m.signal.reason;
    } else {
      sig.textContent = "NO SIGNAL";
      sig.className = "signal HOLD";
      $("mk-reason").textContent = `Market data invalid: ${m.dataProblems.join("; ")}`;
    }
    $("chart-sub").textContent = `${m.symbol} ${m.interval} · ${m.fastPeriod}-MA blue · ${m.slowPeriod}-MA amber · source ${m.source}`;

    ensureChart();
    candleSeries.setData(m.candles.map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })));
    fastSeries.setData(m.candles.filter((c) => c.fastMA !== null).map((c) => ({ time: c.time, value: c.fastMA })));
    slowSeries.setData(m.candles.filter((c) => c.slowMA !== null).map((c) => ({ time: c.time, value: c.slowMA })));
    markersApi.setMarkers(m.markers.map((mk) => ({
      time: mk.time,
      position: mk.action === "BUY" ? "belowBar" : "aboveBar",
      color: mk.action === "BUY" ? "#26a269" : "#e05561",
      shape: mk.action === "BUY" ? "arrowUp" : "arrowDown",
      text: mk.action,
    })));
  } catch (e) {
    $("mk-reason").textContent = `Market data unavailable: ${e.message}`;
  }
}

// ---------- risk ----------

async function refreshRisk() {
  try {
    const r = await getJson("/api/risk");
    $("risk-context").textContent = r.hypothetical
      ? `No live signal right now — showing the gate for a hypothetical ${r.intent.side} of ${r.intent.qty} ${r.intent.symbol} at ${fmtUsd(r.intent.intendedPrice)}. Verdict: ${r.reason}`
      : `Live proposed trade: ${r.intent.side} ${r.intent.qty} ${r.intent.symbol} at ${fmtUsd(r.intent.intendedPrice)}. Verdict: ${r.reason}`;
    $("risk-checks").innerHTML = r.checks.map((c) => `
      <tr><td class="${c.passed ? "check-pass" : "check-fail"}">${c.passed ? "✔" : "✘"}</td>
      <td><strong>${esc(c.name)}</strong></td><td class="muted">${esc(c.detail)}</td></tr>`).join("");
    $("risk-rejections").innerHTML = r.recentRejections.length === 0
      ? "none"
      : r.recentRejections.map((x) => `<div>${fmtTime(x.time)} — ${esc(x.side)} ${esc(x.symbol)}: ${esc(x.reason)}</div>`).join("");
  } catch (e) {
    $("risk-context").textContent = `Risk view unavailable: ${e.message}`;
    $("risk-checks").innerHTML = "";
  }
}

// ---------- trade history ----------

async function refreshLedger() {
  const params = new URLSearchParams();
  for (const [param, id] of [["action", "f-action"], ["status", "f-status"], ["result", "f-result"], ["from", "f-from"], ["to", "f-to"]]) {
    const v = $(id).value;
    if (v) params.set(param, id === "f-from" ? `${v}T00:00:00` : id === "f-to" ? `${v}T23:59:59` : v);
  }
  try {
    const l = await getJson(`/api/ledger?${params}`);
    $("hist-count").textContent = `(${l.matching} of ${l.total} decisions)`;
    $("hist-table").querySelector("tbody").innerHTML = l.records.map((r) => `
      <tr><td>${fmtTime(r.time)}</td><td>${esc(r.symbol)}</td><td>${esc(r.side)}</td><td>${r.qty}</td>
      <td>${fmtUsd(r.fillPrice ?? r.intendedPrice)}${r.fillPrice === null ? " (intended)" : ""}</td>
      <td>${esc(r.strategy)}</td><td>${esc(r.status)}</td>
      <td class="${r.pnl === null ? "" : r.pnl >= 0 ? "pos" : "neg"}">${r.pnl === null ? "—" : fmtUsd(r.pnl)}</td>
      <td class="muted">${esc(r.riskApproved ? r.reason : r.riskResult)}</td></tr>`).join("")
      || `<tr><td colspan="9" class="muted">no matching records</td></tr>`;
  } catch (e) {
    $("hist-count").textContent = `(unavailable: ${e.message})`;
  }
}

// ---------- market scanner ----------

let scannerRows = [];
let scannerFilter = "all";

function rowMatchesFilter(r, f) {
  if (f === "all") return true;
  if (f === "stock" || f === "etf" || f === "crypto") return r.assetType === f;
  if (f === "BUY" || f === "SELL" || f === "HOLD") return r.signal === f;
  if (f === "eligible") return r.riskEligible === true;
  return true;
}

function fmtAge(ms) {
  if (ms === null || ms === undefined) return "";
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

function dataDot(r) {
  if (r.error) return `<span class="dot no"></span>error`;
  if (!r.dataFresh) return `<span class="dot warn"></span>stale`;
  const age = fmtAge(r.dataAgeMs);
  // Data that validates but is well behind wall-clock is a closed-session
  // snapshot (last close), not live — flag it amber, not green.
  if (r.dataAgeMs !== null && r.dataAgeMs > 15 * 60_000) {
    return `<span class="dot warn"></span>last close · ${age}`;
  }
  return `<span class="dot ok"></span>fresh · ${age}`;
}

function renderScanner() {
  const rows = scannerRows.filter((r) => rowMatchesFilter(r, scannerFilter));
  const tbody = $("scanner-table").querySelector("tbody");
  tbody.innerHTML = rows.map((r) => {
    const sig = r.signal ? `<span class="sig-${r.signal}">${r.signal}</span>` : "—";
    const trend = r.trend === "up" ? "▲ up" : r.trend === "down" ? "▼ down" : r.trend === "flat" ? "→ flat" : "—";
    const market = r.assetType === "crypto" ? "24/7" : r.marketSession;
    const elig = r.riskEligible ? `<span class="dot ok"></span>yes` : `<span class="dot no"></span>no`;
    const sel = r.symbol === selectedSymbol ? " class=\"selected\"" : "";
    return `<tr${sel} data-symbol="${esc(r.symbol)}">
      <td><strong>${esc(r.symbol)}</strong></td>
      <td><span class="tag">${esc(r.assetType)}</span></td>
      <td>${r.latestPrice === null ? "—" : fmtUsd(r.latestPrice)}</td>
      <td class="muted">${dataDot(r)}</td>
      <td>${fmtNum(r.fastMA)}</td><td>${fmtNum(r.slowMA)}</td>
      <td>${sig}</td><td class="muted">${trend}</td>
      <td class="muted">${esc(market)}</td><td>${elig}</td>
      <td class="muted">${esc(r.riskReason || r.error || "")}</td>
    </tr>`;
  }).join("") || `<tr><td colspan="11" class="muted">no symbols match this filter</td></tr>`;

  tbody.querySelectorAll("tr[data-symbol]").forEach((tr) => {
    tr.onclick = () => {
      selectedSymbol = tr.getAttribute("data-symbol");
      renderScanner();
      refreshMarket();
      refreshRisk();
    };
  });
}

async function refreshScanner() {
  try {
    const s = await getJson("/api/scanner");
    scannerRows = s.rows;
    $("scanner-sub").textContent =
      `${s.rows.length} symbols · ${s.interval} · ${s.rows.filter((r) => r.riskEligible).length} eligible` +
      (s.watchlistProblems.length ? ` · ${s.watchlistProblems.length} skipped` : "");
    renderScanner();
  } catch (e) {
    $("scanner-sub").textContent = `unavailable: ${e.message}`;
  }
}

$("scanner-filters").querySelectorAll(".chip").forEach((chip) => {
  chip.onclick = () => {
    $("scanner-filters").querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    scannerFilter = chip.getAttribute("data-filter");
    renderScanner();
  };
});

// ---------- portfolio ----------

function bar(usedPct) {
  const cls = usedPct >= 100 ? "over" : usedPct >= 80 ? "hot" : "";
  return `<div class="bar"><span class="${cls}" style="width:${Math.min(usedPct, 100)}%"></span></div>`;
}

async function refreshPortfolio() {
  const el = $("portfolio-body");
  try {
    const p = await getJson("/api/portfolio");
    const posPct = (p.positionsUsed / p.positionCapacity) * 100;
    const expPct = (p.totalExposurePct / p.totalExposureCapPct) * 100;
    const stats = `
      <div class="pf-grid">
        <div class="pf-stat"><div class="label">Equity</div><div class="val">${fmtUsd(p.equity)}</div></div>
        <div class="pf-stat"><div class="label">Daily paper P/L</div><div class="val ${p.dailyPnl >= 0 ? "pos" : "neg"}">${fmtUsd(p.dailyPnl)} (${fmtNum(p.dailyPnlPct, 2)}%)</div></div>
        <div class="pf-stat"><div class="label">Positions</div><div class="val">${p.positionsUsed} / ${p.positionCapacity}</div>${bar(posPct)}</div>
        <div class="pf-stat"><div class="label">Remaining slots</div><div class="val">${p.remainingCapacity}</div></div>
        <div class="pf-stat"><div class="label">Total exposure</div><div class="val">${fmtNum(p.totalExposurePct, 1)}% / ${p.totalExposureCapPct}%</div>${bar(expPct)}</div>
      </div>`;
    const bySym = p.bySymbol.length === 0 ? "<p class='muted'>no open positions</p>" : `
      <table><thead><tr><th>Symbol</th><th>Side</th><th>Qty</th><th>Value</th><th>Exposure %</th><th>vs cap</th><th>Unreal. P/L</th></tr></thead>
      <tbody>${p.bySymbol.map((s) => {
        const usage = (s.exposurePct / s.allocCapPct) * 100;
        return `<tr><td>${esc(s.symbol)}</td><td>${esc(s.side)}</td><td>${s.qty}</td>
          <td>${fmtUsd(s.marketValue)}</td><td>${fmtNum(s.exposurePct, 2)}%</td>
          <td style="min-width:90px">${bar(usage)}</td>
          <td class="${s.unrealizedPnl >= 0 ? "pos" : "neg"}">${fmtUsd(s.unrealizedPnl)}</td></tr>`;
      }).join("")}</tbody></table>`;
    const orders = p.openOrders.length === 0 ? "<p class='muted'>no open paper orders</p>" : `
      <table><thead><tr><th>Symbol</th><th>Side</th><th>Qty</th><th>Status</th><th>Submitted</th></tr></thead>
      <tbody>${p.openOrders.map((o) => `<tr><td>${esc(o.symbol)}</td><td>${esc(o.side)}</td><td>${o.qty}</td><td>${esc(o.status)}</td><td>${fmtTime(o.submittedAt)}</td></tr>`).join("")}</tbody></table>`;
    el.innerHTML = `${stats}<h3>Exposure by symbol</h3>${bySym}<h3>Open orders</h3>${orders}`;
  } catch (e) {
    el.innerHTML = `<p class="error-line">Portfolio unavailable: ${esc(e.message)}</p>`;
  }
}

// ---------- evidence ----------

function metricsHtml(m) {
  const pf = m.profitFactor === null ? "—" : m.profitFactor === Infinity || m.profitFactor === "Infinity" ? "inf" : fmtNum(m.profitFactor);
  return `<div class="evidence-grid">
    <span class="k">Round trips</span><span>${m.roundTrips}</span>
    <span class="k">Win rate</span><span>${fmtNum(m.winRatePct, 1)}%</span>
    <span class="k">Avg return</span><span>${fmtNum(m.avgReturnPct, 3)}%</span>
    <span class="k">Total P/L</span><span>${fmtUsd(m.totalPnlUsd)}</span>
    <span class="k">Profit factor</span><span>${pf}</span>
    <span class="k">Expectancy</span><span>${fmtUsd(m.expectancyUsd)}/trade</span>
    <span class="k">Max drawdown</span><span>${fmtUsd(m.maxDrawdownUsd)}</span>
    <span class="k">Avg slippage</span><span>${fmtNum(m.avgSlippagePct, 4)}%</span>
    <span class="k">Dry-runs</span><span>${m.dryRuns}</span>
    <span class="k">Rejected</span><span>${m.rejected}</span>
    <span class="k">Fills</span><span>${m.fills}</span>
    <span class="k">Errors</span><span>${m.errors}</span>
  </div>`;
}

async function refreshEvidence() {
  const el = $("evidence-body");
  try {
    const e = await getJson("/api/evidence");
    const group = (title, arr, key) => arr && arr.length
      ? `<h3>${title}</h3>${arr.map((s) => `<h4 class="muted">${esc(s[key])}</h4>${metricsHtml(s.metrics)}`).join("")}`
      : "";
    el.innerHTML = `
      <dl><dt>Total decisions</dt><dd>${e.totalDecisions}</dd>
      <dt>Submitted paper trades</dt><dd>${e.submittedPaperTrades}</dd></dl>
      <h3>Overall</h3>${metricsHtml(e.overall)}
      ${group("By asset type (stocks vs ETFs vs crypto)", e.byAssetType, "assetType")}
      ${group("By symbol", e.bySymbol, "symbol")}
      ${group("By strategy", e.byStrategy, "strategy")}
      ${e.sampleWarning ? `<p class="muted">⚠ ${esc(e.sampleWarning)} Do not infer profitability from this.</p>` : ""}`;
  } catch (err) {
    el.innerHTML = `<p class="muted">unavailable: ${esc(err.message)}</p>`;
  }
}

// ---------- logs (SSE) ----------

function startLogStream() {
  const view = $("log-view");
  const es = new EventSource("/api/logs/stream");
  es.onmessage = (ev) => {
    const { lines, reset } = JSON.parse(ev.data);
    if (reset) view.textContent = "";
    view.textContent += lines.join("\n") + "\n";
    const excess = view.textContent.split("\n");
    if (excess.length > 500) view.textContent = excess.slice(-500).join("\n");
    view.scrollTop = view.scrollHeight;
  };
  es.onerror = () => { es.close(); setTimeout(startLogStream, 3000); };
}

// ---------- controls ----------

async function control(action, body = {}) {
  const res = await fetch(`/api/control/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function showOutput(text) {
  const out = $("control-output");
  out.textContent = text;
  out.classList.remove("hidden");
}

async function startLoop(action, kindLabel) {
  let body = {};
  if (currentMode.dryRun) {
    const ok = await confirmDialog({
      title: `Start ${kindLabel} (dry run)`,
      text: "DRY_RUN is true: the loop evaluates and ledgers every cycle but can never submit an order. Start it?",
    });
    if (!ok) return;
  } else {
    const typed = await confirmDialog({
      title: `⚠ Start ${kindLabel} — PAPER ORDERS POSSIBLE`,
      text: "DRY_RUN is false in .env. On an eligible signal that passes every risk check, this loop WILL submit a paper order to Alpaca. Type PAPER to confirm.",
      typed: "PAPER",
    });
    if (!typed) return;
    body = { confirmText: typed };
  }
  const r = await control(action, body);
  showOutput(r.body.message || r.body.error || JSON.stringify(r.body));
  refreshStatus();
}

$("btn-scan-start").onclick = () => startLoop("scan-start", "scanner loop");
$("btn-start").onclick = () => startLoop("start", "watch loop");

$("btn-stop").onclick = async () => {
  const ok = await confirmDialog({ title: "Stop loop", text: "Send SIGTERM to the running loop?" });
  if (!ok) return;
  const r = await control("stop");
  showOutput(r.body.message || r.body.error);
  setTimeout(refreshStatus, 1500);
};

$("btn-scan-once").onclick = async () => {
  const ok = await confirmDialog({
    title: "Run one watchlist scan",
    text: "Scans every watchlist symbol once with DRY_RUN forced true. Read-only — attempts no order.",
  });
  if (!ok) return;
  showOutput("scanning the whole watchlist…");
  const r = await control("scan-once");
  showOutput((r.body.message || "") + "\n\n" + (r.body.output || r.body.error || ""));
  refreshScanner(); refreshStatus();
};

$("btn-once").onclick = async () => {
  const ok = await confirmDialog({
    title: "Run one dry-run cycle",
    text: "Runs the full single-symbol pipeline once with DRY_RUN forced true — evaluates, ledgers, submits nothing.",
  });
  if (!ok) return;
  showOutput("running one dry-run cycle…");
  const r = await control("once-dry");
  showOutput((r.body.message || "") + "\n\n" + (r.body.output || r.body.error || ""));
  refreshLedger(); refreshRisk(); refreshStatus();
};

$("btn-evidence").onclick = async () => {
  showOutput("generating evidence report…");
  const r = await control("evidence");
  showOutput(r.body.output || r.body.error || "");
  refreshEvidence();
};

$("btn-refresh-broker").onclick = refreshBroker;
for (const id of ["f-action", "f-status", "f-result", "f-from", "f-to"]) $(id).onchange = refreshLedger;

// ---------- boot ----------

refreshStatus(); refreshBroker(); refreshMarket(); refreshRisk(); refreshLedger(); refreshEvidence();
refreshScanner(); refreshPortfolio();
startLogStream();
setInterval(refreshStatus, 5000);
setInterval(refreshMarket, 20000);
setInterval(refreshBroker, 30000);
setInterval(refreshRisk, 30000);
setInterval(refreshLedger, 60000);
setInterval(refreshEvidence, 60000);
setInterval(refreshScanner, 30000);
setInterval(refreshPortfolio, 30000);

/* ============================================================================
   Application shell controllers (added by the Shell & Design System increment).
   Purely presentational + navigation. Does NOT modify any data function above,
   any element ID, or any existing binding. All API/data flow is unchanged.
   ============================================================================ */

// ---------- theme (persisted; head script already set the initial theme) ----------
const THEME_KEY = "theme";
function setTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* private mode */ }
}
$("theme-toggle").onclick = () => {
  const now = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
  setTheme(now);
};
// Follow the OS theme only while the user hasn't explicitly chosen one.
try {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
    if (!localStorage.getItem(THEME_KEY)) setTheme(e.matches ? "dark" : "light");
  });
} catch (e) { /* older browsers */ }

// ---------- sidebar + view navigation ----------
const shell = $("app-shell");
const isMobile = () => window.matchMedia("(max-width: 760px)").matches;

function showView(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.getAttribute("data-view") === name));
  document.querySelectorAll(".nav-item").forEach((n) => n.classList.toggle("active", n.getAttribute("data-view") === name));
  try { localStorage.setItem("view", name); } catch (e) { /* ignore */ }
  if (isMobile()) shell.classList.remove("sidebar-open");
  // The chart lives in the Dashboard view; nudge it to re-fit when revealed.
  if (name === "dashboard") setTimeout(() => { try { window.dispatchEvent(new Event("resize")); } catch (e) {} }, 60);
  $("main").scrollTop = 0;
}
document.querySelectorAll(".nav-item").forEach((n) => {
  n.onclick = () => showView(n.getAttribute("data-view"));
});
$("sidebar-toggle").onclick = () => {
  if (isMobile()) shell.classList.toggle("sidebar-open");
  else shell.classList.toggle("sidebar-collapsed");
};
$("sidebar-scrim").onclick = () => shell.classList.remove("sidebar-open");
// Restore last view (defaults to dashboard).
try {
  const last = localStorage.getItem("view");
  if (last && document.querySelector(`.view[data-view="${last}"]`)) showView(last);
} catch (e) { /* ignore */ }

// Clicking a scanner row also jumps to the Dashboard so the loaded chart is
// visible. Delegated + additive — the row's own handler (data refresh) still runs.
$("scanner-table").addEventListener("click", (e) => {
  if (e.target.closest("tr[data-symbol]")) showView("dashboard");
});

// ---------- topbar safety mirror: reflect #mode-label into the compact badge ----------
const tbMode = $("tb-mode");
function syncMode() {
  const label = $("mode-label");
  const paper = label.classList.contains("paper") || /paper/i.test(label.textContent);
  const dry = label.classList.contains("dry") || /dry/i.test(label.textContent);
  tbMode.textContent = dry && !paper ? "DRY RUN" : "PAPER";
  tbMode.classList.toggle("dry", dry && !paper);
}
new MutationObserver(syncMode).observe($("mode-label"), { childList: true, characterData: true, subtree: true, attributes: true });
syncMode();

// ---------- topbar broker connection dot (observes the account panel, no extra calls) ----------
const brokerConn = $("broker-conn");
function syncBrokerConn() {
  const body = $("account-body");
  const bad = body.querySelector(".error-line") !== null;
  const ready = body.querySelector("dl, table") !== null;
  brokerConn.classList.toggle("ok", ready && !bad);
  brokerConn.classList.toggle("bad", bad);
  brokerConn.querySelector(".conn-label").textContent = bad ? "broker: error" : ready ? "broker: paper" : "broker: …";
}
new MutationObserver(syncBrokerConn).observe($("account-body"), { childList: true, subtree: true });
syncBrokerConn();

// ---------- command palette ----------
const cmdk = $("cmdk");
const cmdkInput = $("cmdk-input");
const cmdkList = $("cmdk-list");
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
$("cmd-kbd").textContent = isMac ? "⌘K" : "Ctrl K";

const iconSearch = '<svg viewBox="0 0 24 24" class="ic"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4-4"/></svg>';
const commands = [
  { label: "Go to Dashboard", group: "View", run: () => showView("dashboard") },
  { label: "Go to Portfolio", group: "View", run: () => showView("portfolio") },
  { label: "Go to Market Scanner", group: "View", run: () => showView("scanner") },
  { label: "Go to Trade Journal", group: "View", run: () => showView("journal") },
  { label: "Go to Evidence", group: "View", run: () => showView("evidence") },
  { label: "Go to Risk", group: "View", run: () => showView("risk") },
  { label: "Go to Logs", group: "View", run: () => showView("logs") },
  { label: "Toggle light / dark theme", group: "Theme", run: () => $("theme-toggle").click() },
  { label: "Collapse / expand sidebar", group: "View", run: () => $("sidebar-toggle").click() },
  { label: "Start scanner loop (multi-asset)", group: "Action", run: () => { showView("dashboard"); $("btn-scan-start").click(); } },
  { label: "Start watch loop (single symbol)", group: "Action", run: () => { showView("dashboard"); $("btn-start").click(); } },
  { label: "Stop loop", group: "Action", run: () => { showView("dashboard"); $("btn-stop").click(); } },
  { label: "Run one watchlist scan (dry)", group: "Action", run: () => { showView("dashboard"); $("btn-scan-once").click(); } },
  { label: "Run one dry-run cycle", group: "Action", run: () => { showView("dashboard"); $("btn-once").click(); } },
  { label: "Generate evidence report", group: "Action", run: () => { showView("evidence"); $("btn-evidence").click(); } },
  { label: "Refresh broker data", group: "Action", run: () => { showView("portfolio"); refreshBroker(); refreshPortfolio(); } },
];
let cmdkActive = 0;

function renderCmdk(filter) {
  const q = filter.trim().toLowerCase();
  const items = commands.filter((c) => c.label.toLowerCase().includes(q));
  cmdkActive = 0;
  cmdkList.innerHTML = items.length === 0
    ? `<li class="cmdk-empty">No matching commands</li>`
    : items.map((c, i) => `<li class="cmdk-item${i === 0 ? " active" : ""}" data-idx="${i}">${iconSearch}<span>${esc(c.label)}</span><span class="cmdk-group">${esc(c.group)}</span></li>`).join("");
  cmdkList._items = items;
  cmdkList.querySelectorAll(".cmdk-item").forEach((el) => {
    el.onmouseenter = () => setCmdkActive(Number(el.dataset.idx));
    el.onclick = () => runCmdk(Number(el.dataset.idx));
  });
}
function setCmdkActive(i) {
  const els = [...cmdkList.querySelectorAll(".cmdk-item")];
  if (els.length === 0) return;
  cmdkActive = (i + els.length) % els.length;
  els.forEach((el, j) => el.classList.toggle("active", j === cmdkActive));
  els[cmdkActive].scrollIntoView({ block: "nearest" });
}
function runCmdk(i) {
  const items = cmdkList._items || [];
  const cmd = items[i];
  closeCmdk();
  if (cmd) cmd.run();
}
function openCmdk() {
  cmdk.classList.add("open");
  cmdk.setAttribute("aria-hidden", "false");
  cmdkInput.value = "";
  renderCmdk("");
  setTimeout(() => cmdkInput.focus(), 20);
}
function closeCmdk() {
  cmdk.classList.remove("open");
  cmdk.setAttribute("aria-hidden", "true");
}
$("cmd-open").onclick = openCmdk;
cmdkInput.oninput = () => renderCmdk(cmdkInput.value);
cmdkInput.onkeydown = (e) => {
  if (e.key === "ArrowDown") { e.preventDefault(); setCmdkActive(cmdkActive + 1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); setCmdkActive(cmdkActive - 1); }
  else if (e.key === "Enter") { e.preventDefault(); runCmdk(cmdkActive); }
};
cmdk.onclick = (e) => { if (e.target === cmdk) closeCmdk(); };

// ---------- global keyboard shortcuts ----------
document.addEventListener("keydown", (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mod && e.key.toLowerCase() === "k") { e.preventDefault(); cmdk.classList.contains("open") ? closeCmdk() : openCmdk(); }
  else if (mod && e.key.toLowerCase() === "b") { e.preventDefault(); $("sidebar-toggle").click(); }
  else if (e.key === "Escape") { if (cmdk.classList.contains("open")) closeCmdk(); }
});
