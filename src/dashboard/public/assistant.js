/* ============================================================================
   AI Assistant — Signal Intelligence (added as its own front-end module).
   A DETERMINISTIC, rule-based explainer + Q&A built entirely from the existing
   localhost API. No external AI, no API keys, no network beyond the dashboard's
   own endpoints. It explains the bot's own signals; it is NOT investment advice
   and makes no probabilistic prediction.

   IIFE-scoped so it cannot collide with app.js globals or touch its bindings.
   ============================================================================ */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmtUsd = (n) => (n === null || n === undefined) ? "—" : Number(n).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n < 10 ? 4 : 2 });
  const fmtNum = (n, d = 2) => (n === null || n === undefined) ? "—" : Number(n).toFixed(d);
  const fmtTime = (t) => t ? new Date(t).toLocaleString() : "—";
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

  async function getJson(url) {
    const res = await fetch(url);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || res.statusText);
    return body;
  }

  // ---- live data cache (own fetches; does not depend on app.js state) ----
  let rows = [];          // scanner rows
  let ledger = [];        // trade records
  let portfolio = null;
  let evidence = null;
  let selected = null;

  async function loadAll() {
    const [scan, led, pf, ev] = await Promise.allSettled([
      getJson("/api/scanner"),
      getJson("/api/ledger"),
      getJson("/api/portfolio"),
      getJson("/api/evidence"),
    ]);
    if (scan.status === "fulfilled") rows = scan.value.rows || [];
    if (led.status === "fulfilled") ledger = led.value.records || [];
    if (pf.status === "fulfilled") portfolio = pf.value;
    if (ev.status === "fulfilled") evidence = ev.value;
    syncSymbolOptions();
    if (!selected && rows.length) selected = (rows.find((r) => r.assetType === "crypto") || rows[0]).symbol;
    renderReadout();
  }

  function rowFor(sym) { return rows.find((r) => r.symbol === sym) || null; }

  function syncSymbolOptions() {
    const sel = $("ai-symbol");
    if (!sel) return;
    const cur = selected || sel.value;
    sel.innerHTML = rows.map((r) => `<option value="${esc(r.symbol)}">${esc(r.symbol)} · ${esc(r.assetType)}</option>`).join("");
    if (cur && rows.some((r) => r.symbol === cur)) sel.value = cur;
  }

  // ---- derived intelligence (all from existing fields) ----
  function analyze(r) {
    const sepAbs = (r.fastMA != null && r.slowMA != null) ? r.fastMA - r.slowMA : null;
    const sepPct = (sepAbs != null && r.slowMA) ? (sepAbs / r.slowMA) * 100 : null;
    // Trend-strength heuristic (0–100) from MA separation, damped when data is stale.
    let strength = sepPct == null ? 0 : clamp(Math.abs(sepPct) * 40, 0, 100);
    if (!r.dataFresh) strength = 0;
    else if (r.dataAgeMs != null && r.dataAgeMs > 15 * 60000) strength *= 0.7; // last-close snapshot
    const strengthLabel = strength >= 60 ? "strong" : strength >= 25 ? "moderate" : "weak";
    const regime = strength >= 45 ? "trending" : strength >= 20 ? "developing" : "ranging / choppy";
    return { sepAbs, sepPct, strength: Math.round(strength), strengthLabel, regime };
  }

  function nextConditions(r, a) {
    if (r.signal === "BUY" || r.signal === "SELL") {
      return `The ${r.signal} triggered on the last closed candle. It would reverse if the 9-MA crosses back through the 21-MA.`;
    }
    if (a.sepAbs == null) return "Not enough data to project the next crossover.";
    const gap = fmtUsd(Math.abs(a.sepAbs));
    const gapPct = fmtNum(Math.abs(a.sepPct), 2);
    if (a.sepAbs > 0) {
      return `Trend is up: the 9-MA sits ${gap} (${gapPct}%) above the 21-MA. A SELL would trigger only if that lead erodes and the 9-MA crosses below the 21-MA.`;
    }
    if (a.sepAbs < 0) {
      return `Trend is down: the 9-MA sits ${gap} (${gapPct}%) below the 21-MA. A BUY would trigger only if momentum lifts the 9-MA back above the 21-MA.`;
    }
    return "The moving averages are effectively equal — the next closed candle decides the cross.";
  }

  function historyFor(sym) {
    return ledger.filter((x) => x.symbol === sym).slice(-5).reverse();
  }

  function renderReadout() {
    const el = $("ai-readout");
    if (!el) return;
    const r = selected ? rowFor(selected) : null;
    if (!r) {
      el.innerHTML = `<div class="empty"><div class="empty-title">No symbol data yet</div><div class="empty-sub">Waiting for the scanner. This assistant explains the bot's own signals from live data.</div></div>`;
      return;
    }
    const a = analyze(r);
    const sigClass = r.signal ? `sig-${r.signal}` : "";
    const marketLabel = r.assetType === "crypto" ? "crypto · 24/7" : r.marketSession;
    const eligible = r.riskEligible
      ? `<span class="dot ok"></span>eligible to trade now`
      : `<span class="dot no"></span>not eligible — ${esc(r.riskReason || "")}`;
    const strengthCls = a.strength >= 60 ? "" : a.strength >= 25 ? "hot" : "over";
    const hist = historyFor(r.symbol);
    const histHtml = hist.length === 0
      ? `<p class="muted">No decisions recorded for ${esc(r.symbol)} yet.</p>`
      : `<ul class="ai-hist">${hist.map((h) => `<li><span class="ai-hist-t">${fmtTime(h.time)}</span> <span class="sig-${esc(h.signalAction || h.side)}">${esc((h.signalAction || h.side || "").toUpperCase())}</span> · ${esc(h.status)} · ${esc(h.riskApproved ? "approved" : "rejected")}</li>`).join("")}</ul>`;

    el.innerHTML = `
      <div class="ai-headline">
        <div>
          <div class="ai-sym">${esc(r.symbol)} <span class="tag">${esc(r.assetType)}</span></div>
          <div class="muted">${fmtUsd(r.latestPrice)} · ${esc(marketLabel)} · data ${r.dataFresh ? "fresh" : "stale"}</div>
        </div>
        <div class="ai-signal ${sigClass}">${esc(r.signal || "—")}</div>
      </div>

      <div class="ai-cards">
        <div class="ai-card">
          <div class="ai-card-h">Why</div>
          <p>${esc(r.signalReason || "No signal computed.")}</p>
        </div>
        <div class="ai-card">
          <div class="ai-card-h">Trend &amp; strength <span class="muted">(heuristic — not a probability)</span></div>
          <p>9-MA <b>${fmtNum(r.fastMA)}</b> vs 21-MA <b>${fmtNum(r.slowMA)}</b> — ${r.trend === "up" ? "▲ bullish" : r.trend === "down" ? "▼ bearish" : "→ flat"}, ${esc(a.strengthLabel)} (${a.strength}/100).</p>
          <div class="bar"><span class="${strengthCls}" style="width:${a.strength}%"></span></div>
        </div>
        <div class="ai-card">
          <div class="ai-card-h">Risk &amp; eligibility</div>
          <p>${eligible}</p>
        </div>
        <div class="ai-card">
          <div class="ai-card-h">Market regime</div>
          <p>${esc(a.regime)}${r.assetType !== "crypto" && r.marketSession !== "open" ? " — market closed, informational only until the next session." : "."}</p>
        </div>
        <div class="ai-card ai-card-wide">
          <div class="ai-card-h">What happens next</div>
          <p>${nextConditions(r, a)}</p>
        </div>
        <div class="ai-card ai-card-wide">
          <div class="ai-card-h">Recent history for ${esc(r.symbol)}</div>
          ${histHtml}
        </div>
      </div>
      <p class="ai-disclaimer">Rule-based explanation of the bot's own 9/21-MA signals, computed live. Not investment advice; no strategy in this project has a demonstrated out-of-sample edge.</p>`;
  }

  // ---- natural-language Q&A (deterministic intent matching over live data) ----
  function findSymbolIn(text) {
    const up = text.toUpperCase();
    // longest match first (BTC/USD before BTC)
    const syms = rows.map((r) => r.symbol).sort((a, b) => b.length - a.length);
    return syms.find((s) => up.includes(s) || up.includes(s.replace("/", ""))) || null;
  }

  function answer(qRaw) {
    const q = qRaw.trim().toLowerCase();
    if (!q) return null;
    const sym = findSymbolIn(qRaw);

    if (/\bhelp\b|what can you|examples?/.test(q)) {
      return `Ask me things like: <em>“why is NVDA a hold?”</em>, <em>“which symbols are eligible?”</em>, <em>“what's my exposure?”</em>, <em>“is the market open?”</em>, <em>“how are we doing?”</em>, or <em>“explain BTC/USD”</em>.`;
    }
    if (/eligible/.test(q)) {
      const elig = rows.filter((r) => r.riskEligible);
      return elig.length
        ? `${elig.length} symbol(s) are eligible to trade right now: ${elig.map((r) => `<b>${esc(r.symbol)}</b> (${esc(r.signal)})`).join(", ")}.`
        : `No symbols are eligible right now. Most are HOLD, and equities are only executable during regular US market hours.`;
    }
    if (/exposure|position|holding|portfolio/.test(q)) {
      if (!portfolio) return "Portfolio data isn't loaded yet.";
      const lines = portfolio.bySymbol.map((s) => `<b>${esc(s.symbol)}</b> ${fmtNum(s.exposurePct, 2)}% (${fmtUsd(s.marketValue)})`).join(", ");
      return `You hold <b>${portfolio.positionsUsed}/${portfolio.positionCapacity}</b> positions at <b>${fmtNum(portfolio.totalExposurePct, 1)}%</b> total exposure (cap ${portfolio.totalExposureCapPct}%). ${lines || "No open positions."} Daily paper P/L ${fmtUsd(portfolio.dailyPnl)}.`;
    }
    if (/market (open|closed)|is the market|trading hours|session/.test(q)) {
      const eq = rows.find((r) => r.assetType !== "crypto");
      const sess = eq ? eq.marketSession : "unknown";
      return `US equities are currently <b>${esc(sess)}</b>. Crypto (BTC/USD, ETH/USD) trades 24/7, so it stays eligible on weekends.`;
    }
    if (/how (are we|is it) doing|performance|evidence|win rate|results?|stats/.test(q)) {
      if (!evidence) return "Evidence isn't loaded yet.";
      const m = evidence.overall;
      return `So far: <b>${evidence.totalDecisions}</b> decision(s), <b>${evidence.submittedPaperTrades}</b> submitted paper trade(s), <b>${m.roundTrips}</b> closed round trip(s). ${evidence.sampleWarning ? `⚠ ${esc(evidence.sampleWarning)} — far too small to infer anything about profitability.` : `Win rate ${fmtNum(m.winRatePct, 1)}%, profit factor ${m.profitFactor === null ? "—" : fmtNum(m.profitFactor)}.`}`;
    }
    if (sym && /price|quote|worth|trading at/.test(q)) {
      const r = rowFor(sym);
      return r ? `<b>${esc(sym)}</b> last traded at <b>${fmtUsd(r.latestPrice)}</b> (${r.dataFresh ? "fresh" : "last close"}).` : `I don't have data for ${esc(sym)}.`;
    }
    if (sym) {
      // "why is X a hold", "explain X", "what about X"
      const r = rowFor(sym);
      if (!r) return `I don't have data for ${esc(sym)}.`;
      selected = sym; syncSymbolOptions(); renderReadout();
      const a = analyze(r);
      const elig = r.riskEligible ? "it is eligible to trade now" : `it is not eligible (${esc(r.riskReason || "")})`;
      return `<b>${esc(sym)}</b> is <b>${esc(r.signal || "—")}</b>: ${esc(r.signalReason || "")} Trend is ${esc(r.trend || "flat")} (${esc(a.strengthLabel)} ${a.strength}/100), regime looks ${esc(a.regime)}, and ${elig}. I've loaded it into the panel above.`;
    }
    if (/\b(buy|sell|hold)\b/.test(q)) {
      const want = q.match(/\b(buy|sell|hold)\b/)[1].toUpperCase();
      const hits = rows.filter((r) => r.signal === want);
      return hits.length ? `${hits.length} symbol(s) currently ${want}: ${hits.map((r) => `<b>${esc(r.symbol)}</b>`).join(", ")}.` : `No symbols are ${want} right now.`;
    }
    return `I can answer from live dashboard data — try “which symbols are eligible?”, “explain BTC/USD”, “what's my exposure?”, or type <em>help</em>.`;
  }

  function pushQA(question, html) {
    const log = $("ai-qa-log");
    if (!log) return;
    const wrap = document.createElement("div");
    wrap.className = "ai-qa-entry";
    wrap.innerHTML = `<div class="ai-q">${esc(question)}</div><div class="ai-a">${html}</div>`;
    log.prepend(wrap);
  }

  // ---- wiring (all additive; no app.js binding touched) ----
  function wire() {
    const sel = $("ai-symbol");
    if (sel) sel.onchange = () => { selected = sel.value; renderReadout(); };

    const form = $("ai-qa-form");
    if (form) form.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("ai-qa-input");
      const q = input.value;
      if (!q.trim()) return;
      pushQA(q, answer(q) || "…");
      input.value = "";
    });

    document.querySelectorAll(".ai-chip").forEach((c) => {
      c.onclick = () => { pushQA(c.textContent, answer(c.dataset.q || c.textContent) || "…"); };
    });

    // Keep in sync when the user clicks a scanner row elsewhere (additive listener).
    const scanTable = $("scanner-table");
    if (scanTable) scanTable.addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-symbol]");
      if (tr) { selected = tr.getAttribute("data-symbol"); syncSymbolOptions(); renderReadout(); }
    });
  }

  function init() {
    if (!$("ai-readout")) return; // view not present
    wire();
    loadAll();
    setInterval(loadAll, 30000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
