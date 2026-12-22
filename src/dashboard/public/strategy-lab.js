/* ============================================================================
   Strategy Lab — front-end module (IIFE-scoped; no app.js binding touched).
   Read-only research view over /api/strategy-lab. There is deliberately NO
   control that enables a strategy for paper execution.
   ============================================================================ */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pct = (n) => (n === null || n === undefined ? "—" : `${n >= 0 ? "" : ""}${Number(n).toFixed(1)}%`);
  const num = (n, d = 2) => (n === null || n === undefined ? "—" : Number(n).toFixed(d));
  const pf = (n) => (n === null || n === undefined ? "—" : n === "Infinity" || n === Infinity ? "inf" : Number(n).toFixed(2));

  async function getJson(url) {
    const res = await fetch(url);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || res.statusText);
    return body;
  }

  function renderStrategies(d) {
    const el = $("lab-strategies");
    $("lab-sub").textContent = `${d.strategies.length} signal strategies + ${d.modifiers.length} modifiers · research only`;
    el.innerHTML = `
      <table>
        <thead><tr><th>Strategy</th><th>Kind</th><th>Research</th><th>Paper execution</th><th>Parameters</th></tr></thead>
        <tbody>${d.strategies.map((s) => `
          <tr>
            <td><strong>${esc(s.label)}</strong><div class="muted">${esc(s.description)}</div></td>
            <td><span class="tag">${esc(s.kind)}</span></td>
            <td>${s.enabledForResearch ? '<span class="dot ok"></span>enabled' : '<span class="dot no"></span>off'}</td>
            <td><span class="dot no"></span>disabled (locked)</td>
            <td class="muted">${esc(Object.entries(s.params).map(([k, v]) => `${k}=${v}`).join(", "))}</td>
          </tr>`).join("")}</tbody>
      </table>
      <p class="muted" style="margin-top:12px">Modifiers: ${d.modifiers.map((m) => `<span class="tag">${esc(m)}</span>`).join(" ")} — these qualify signals; they never generate orders. ${esc(d.note)}</p>`;
  }

  function metricsRow(label, m) {
    return `<div class="evidence-grid" style="grid-template-columns:repeat(4,1fr)">
      <span class="k">${esc(label)} return</span><span class="${m.totalReturnPct >= 0 ? "pos" : "neg"}">${pct(m.totalReturnPct)}</span>
      <span class="k">win rate</span><span>${num(m.winRatePct, 1)}%</span>
      <span class="k">profit factor</span><span>${pf(m.profitFactor)}</span>
      <span class="k">trades</span><span>${m.trades}</span>
      <span class="k">Sharpe</span><span>${num(m.sharpe)}</span>
      <span class="k">Sortino</span><span>${num(m.sortino)}</span>
      <span class="k">expectancy</span><span>${num(m.expectancyPct, 3)}%/trade</span>
      <span class="k">max drawdown</span><span class="neg">${num(m.maxDrawdownPct, 1)}%</span>
    </div>`;
  }

  function renderResults(d) {
    const el = $("lab-results");
    if (!d.report || !d.report.results) {
      el.innerHTML = `<div class="empty"><div class="empty-title">No research run yet</div><div class="empty-sub">Run <code>npm run lab:research</code> to populate train/validation/out-of-sample results.</div></div>`;
      $("lab-results-sub").textContent = "";
      return;
    }
    const rep = d.report;
    const sufficient = rep.results.filter((r) => r.sufficientSample);
    const positive = sufficient.filter((r) => r.positiveOutOfSample);
    $("lab-results-sub").textContent = `${rep.results.length} combos · ${positive.length} positive out-of-sample · cost ${rep.costPerSidePct}%/side`;

    const banner = `<p class="muted" style="margin-bottom:12px">Generated ${new Date(rep.generatedAt).toLocaleString()}. ${esc(rep.costNote)} ${positive.length === 0
      ? "<strong>0 strategies were positive out-of-sample after costs — none has a demonstrated edge.</strong>"
      : `${positive.length} strateg​${positive.length === 1 ? "y is" : "ies are"} positive out-of-sample and merit more paper research (not proven profitable).`}</p>`;

    const rows = rep.results.map((r) => {
      const small = !r.sufficientSample;
      const badge = small
        ? '<span class="tag" style="color:var(--warning)">small sample</span>'
        : r.positiveOutOfSample
          ? '<span class="tag" style="color:var(--success)">positive OOS</span>'
          : '<span class="tag" style="color:var(--danger)">failed OOS</span>';
      return `<details class="lab-row">
        <summary>
          <strong>${esc(r.label)}</strong> <span class="muted">${esc(r.symbol)} ${esc(r.interval)}</span>
          ${badge}
          <span class="lab-oos ${r.test.metrics.totalReturnPct >= 0 ? "pos" : "neg"}">OOS ${pct(r.test.metrics.totalReturnPct)} · Sharpe ${num(r.test.metrics.sharpe)}</span>
        </summary>
        <div class="muted" style="margin:6px 0">${esc(r.verdict)}</div>
        <h4>Train (${esc(r.train.from)} → ${esc(r.train.to)})</h4>${metricsRow("train", r.train.metrics)}
        <h4>Validation (${esc(r.validation.from)} → ${esc(r.validation.to)})</h4>${metricsRow("validation", r.validation.metrics)}
        <h4>Out-of-sample / test (${esc(r.test.from)} → ${esc(r.test.to)})</h4>${metricsRow("test", r.test.metrics)}
      </details>`;
    }).join("");

    el.innerHTML = banner + rows +
      `<p class="ai-disclaimer" style="margin-top:14px">Ranked by out-of-sample Sharpe. Costs include spread + slippage. No result here is a recommendation, and a positive out-of-sample sample is a reason for more research — never a claim of profitability.</p>`;
  }

  async function load() {
    try {
      const d = await getJson("/api/strategy-lab");
      renderStrategies(d);
      renderResults(d);
    } catch (e) {
      const el = $("lab-strategies");
      if (el) el.innerHTML = `<p class="muted">unavailable: ${esc(e.message)}</p>`;
    }
  }

  function init() { if ($("lab-strategies")) { load(); setInterval(load, 60000); } }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
