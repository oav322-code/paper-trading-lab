/* Memory & Learnings view (IIFE; no app.js binding touched). Read-only.
   There is deliberately NO control that lets memory enable paper execution. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function getJson(url) {
    const res = await fetch(url);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || res.statusText);
    return body;
  }

  function ruleTable(title, rules) {
    if (!rules || rules.length === 0) return "";
    return `<h3>${esc(title)}</h3>
      <table><thead><tr><th>Strategy</th><th>Group</th><th>TF</th><th>Side</th><th>Sample</th><th>Losses</th><th>Loss%</th><th>Expectancy</th><th>Evidence</th><th>Reason</th></tr></thead>
      <tbody>${rules.map((r) => `<tr>
        <td>${esc(r.strategyId)} <span class="muted">v${esc(r.strategyVersion)}</span></td>
        <td>${esc(r.group)}</td><td>${esc(r.timeframe)}</td><td>${esc(r.action)}</td>
        <td>${r.comparableSample}</td><td>${r.losses}</td><td>${r.lossRatePct.toFixed(0)}%</td>
        <td>${r.expectancyPct.toFixed(3)}%</td><td><span class="tag">${esc(r.evidenceStrength)}</span></td>
        <td class="muted">${esc(r.reason)}</td></tr>`).join("")}</tbody></table>`;
  }

  async function load() {
    const el = $("memory-body");
    try {
      const m = await getJson("/api/memory");
      $("memory-sub").textContent = `${m.counts.outcomes} outcomes · ${m.counts.excluded} excluded · refreshed ${new Date(m.lastRefresh).toLocaleTimeString()}`;
      const stats = `<div class="pf-grid">
        <div class="pf-stat"><div class="label">Status</div><div class="val" style="font-size:16px">${esc(m.status)}</div></div>
        <div class="pf-stat"><div class="label">Active SKIP</div><div class="val">${m.counts.skip}</div></div>
        <div class="pf-stat"><div class="label">Warning-only</div><div class="val">${m.counts.warn}</div></div>
        <div class="pf-stat"><div class="label">Insufficient</div><div class="val">${m.counts.insufficient}</div></div>
        <div class="pf-stat"><div class="label">Clear (ALLOW)</div><div class="val">${m.counts.clear}</div></div>
      </div>`;
      const thresholds = `<p class="muted">Thresholds — SKIP: ≥${m.thresholds.minSample} samples, ≥${m.thresholds.skipMinLosses} losses, ≥${(m.thresholds.skipMinLossRate * 100).toFixed(0)}% loss rate, negative expectancy. WARN: ≥${m.thresholds.warnMinSample} samples, ≥${(m.thresholds.warnMinLossRate * 100).toFixed(0)}% loss rate. Below ${m.thresholds.warnMinSample} ⇒ insufficient.</p>`;
      const comparison = `<div class="ai-card ai-card-wide" style="margin:12px 0"><div class="ai-card-h">Raw vs memory</div><p>${esc(m.comparison.note)}</p></div>`;
      el.innerHTML = stats + thresholds + comparison
        + ruleTable("Active SKIP rules", m.activeSkip)
        + ruleTable("Warning-only rules", m.warningOnly)
        + ruleTable("Insufficient-evidence groups", m.insufficient)
        + ruleTable("Clear (no negative memory)", m.clear)
        + `<p class="ai-disclaimer">${esc(m.resetNote)}</p>`;

      $("memory-excl").innerHTML = m.exclusions.length === 0
        ? "<p class='muted'>none</p>"
        : `<table><thead><tr><th>Time</th><th>Strategy</th><th>Symbol</th><th>Reason</th></tr></thead><tbody>${m.exclusions.map((e) => `<tr><td class="muted">${esc(e.time.slice(0, 19))}</td><td>${esc(e.strategy)}</td><td>${esc(e.symbol)}</td><td class="muted">${esc(e.reason)}</td></tr>`).join("")}</tbody></table>
          <p class="muted" style="margin-top:10px">These remain visible as operational incidents but can never create a WARN or SKIP rule.</p>`;
    } catch (e) {
      el.innerHTML = `<p class="muted">unavailable: ${esc(e.message)}</p>`;
    }
  }

  function init() { if ($("memory-body")) { load(); setInterval(load, 60000); } }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
