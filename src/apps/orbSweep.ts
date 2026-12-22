import fs from "node:fs";
import path from "node:path";
import type { Candle } from "../core/types.js";
import { runOrbPro, DEFAULT_ORBPRO, type OrbProParams } from "../strategies/orbPro.js";
import { log } from "../core/log.js";

/**
 * ORB parameter sweep — finds the best-performing configuration and, crucially,
 * shows WIN RATE next to PROFIT FACTOR so the win-rate-vs-profitability trade-off
 * is explicit. High win rate (small target) is easy; profitable is the hard part.
 * RESEARCH ONLY. Real Alpaca 5-min data (data/proxy/), full history.
 */

const PROXY_DIR = path.resolve("data", "proxy");
const SYMS = ["SPY", "QQQ", "GLD"];

function loadCsv(file: string): Candle[] {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim() !== "");
  const out: Candle[] = [];
  for (let i = 1; i < lines.length; i++) {
    const [t, o, h, l, c, v] = lines[i].split(",");
    const ms = Date.parse(t);
    if (!Number.isFinite(ms)) continue;
    out.push({ openTime: ms, open: +o, high: +h, low: +l, close: +c, volume: v ? +v : 0, closeTime: ms + 299_999 });
  }
  return out;
}

const data: Record<string, Candle[]> = {};
for (const s of SYMS) {
  const f = path.join(PROXY_DIR, `${s}-5m.csv`);
  if (fs.existsSync(f)) data[s] = loadCsv(f);
}

interface Pooled {
  trades: number;
  winPct: number;
  pf: number;
  expR: number;
  perYear: number;
}

/** Pool R multiples across all symbols for a config; position-count-independent metrics. */
function pooled(cfg: OrbProParams): Pooled {
  const rs: number[] = [];
  let spanDays = 0;
  for (const s of SYMS) {
    if (!data[s]) continue;
    const t = runOrbPro(data[s], cfg);
    for (const x of t) rs.push(x.r);
    if (data[s].length) spanDays = Math.max(spanDays, (data[s][data[s].length - 1].openTime - data[s][0].openTime) / 86_400_000);
  }
  const wins = rs.filter((r) => r > 0);
  const gw = wins.reduce((a, r) => a + r, 0);
  const gl = Math.abs(rs.filter((r) => r <= 0).reduce((a, r) => a + r, 0));
  return {
    trades: rs.length,
    winPct: rs.length ? (wins.length / rs.length) * 100 : 0,
    pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : 0,
    expR: rs.length ? rs.reduce((a, r) => a + r, 0) / rs.length : 0,
    perYear: spanDays > 0 ? rs.length / (spanDays / 365) : 0,
  };
}

function cfgOf(o: Partial<OrbProParams>): OrbProParams {
  return { ...DEFAULT_ORBPRO, ...o };
}

const pad = (s: string, w: number) => s.padEnd(w);
const rpad = (s: string, w: number) => s.padStart(w);

export async function runOrbSweep(): Promise<void> {
  const rrs = [0.3, 0.5, 1, 1.5, 2, 3];
  const stops: OrbProParams["stopType"][] = ["atr", "candle"];
  const trends = [0, 50];
  const bes = [false, true];

  const results: { label: string; s: Pooled }[] = [];
  for (const rr of rrs)
    for (const stopType of stops)
      for (const trendEmaLen of trends)
        for (const useBE of bes) {
          const cfg = cfgOf({ rr, stopType, trendEmaLen, useBE });
          const label = `rr${rr} ${stopType}${trendEmaLen ? " ema50" : ""}${useBE ? " BE" : ""}`;
          results.push({ label, s: pooled(cfg) });
        }

  log("");
  log("═══════════════════════════════════════════════════════════════════════════");
  log("  ORB SWEEP — pooled SPY+QQQ+GLD, full history (real 5-min data)");
  log("  Win rate is easy to inflate with a small target — watch Profit Factor.");
  log("═══════════════════════════════════════════════════════════════════════════");

  const header = "  " + pad("Config", 22) + rpad("Trades", 8) + rpad("Win%", 8) + rpad("ExpR", 8) + rpad("PF", 7);

  const byWin = [...results].sort((a, b) => b.s.winPct - a.s.winPct).slice(0, 5);
  log("  ▶ HIGHEST WIN-RATE configs (what people show off):");
  log(header);
  for (const r of byWin)
    log(
      "  " + pad(r.label, 22) + rpad(String(r.s.trades), 8) + rpad(r.s.winPct.toFixed(1), 8) +
        rpad(r.s.expR.toFixed(3), 8) + rpad(Number.isFinite(r.s.pf) ? r.s.pf.toFixed(2) : "inf", 7)
    );

  const byPf = [...results].sort((a, b) => b.s.pf - a.s.pf).slice(0, 8);
  log("");
  log("  ▶ BEST configs by PROFIT FACTOR (what actually matters):");
  log(header);
  for (const r of byPf)
    log(
      "  " + pad(r.label, 22) + rpad(String(r.s.trades), 8) + rpad(r.s.winPct.toFixed(1), 8) +
        rpad(r.s.expR.toFixed(3), 8) + rpad(Number.isFinite(r.s.pf) ? r.s.pf.toFixed(2) : "inf", 7)
    );

  log("═══════════════════════════════════════════════════════════════════════════");
  const best = byPf[0];
  log(`  Best config: "${best.label}"  →  PF ${best.s.pf.toFixed(2)}, win ${best.s.winPct.toFixed(1)}%, expectancy ${best.s.expR.toFixed(3)}R/trade`);
  log(`  A profitable strategy needs PF > 1.0 AND positive ExpR across instruments.`);
  log("═══════════════════════════════════════════════════════════════════════════");
}
