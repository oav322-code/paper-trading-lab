import fs from "node:fs";
import path from "node:path";
import type { Candle } from "../core/types.js";
import { runOrbPro, DEFAULT_ORBPRO, type OrbProParams, type OrbProTrade } from "../strategies/orbPro.js";
import { toEt } from "../strategies/esOpeningRange.js";
import { log } from "../core/log.js";

/**
 * Locked-in "keeper" ORB config → equity curve + yearly breakdown export.
 * KEEPER: 15-min range, entry-by 11:00 ET, candle-structure stop, 3R target,
 * no breakeven, both directions, 1%/trade fixed-fractional. RESEARCH ONLY.
 * Writes data/orb-equity.json (consumed by the equity-curve artifact).
 */

const PROXY_DIR = path.resolve("data", "proxy");
const INITIAL = 100_000;
const RISK_PCT = 1.0;

export const KEEPER: OrbProParams = {
  ...DEFAULT_ORBPRO,
  rangeMinutes: 15,
  validEndMin: 11 * 60,
  stopType: "candle",
  candleN: 2,
  rr: 3,
  useBE: false,
  allowLong: true,
  allowShort: true,
  slippageBps: 1,
};

const PROXIES = [
  { sym: "SPY", label: "ES — S&P 500" },
  { sym: "QQQ", label: "NQ — Nasdaq 100" },
  { sym: "GLD", label: "GC — Gold" },
];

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

function stats(trades: OrbProTrade[]) {
  const rs = trades.map((t) => t.r);
  const wins = rs.filter((r) => r > 0);
  const gw = wins.reduce((a, r) => a + r, 0);
  const gl = Math.abs(rs.filter((r) => r <= 0).reduce((a, r) => a + r, 0));
  let eq = INITIAL;
  let peak = INITIAL;
  let maxDd = 0;
  for (const r of rs) {
    eq *= 1 + (RISK_PCT / 100) * r;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, (peak - eq) / peak);
  }
  const years = trades.length ? (trades[trades.length - 1].exitTime - trades[0].entryTime) / (365.25 * 86_400_000) : 0;
  return {
    trades: trades.length,
    winPct: trades.length ? (wins.length / trades.length) * 100 : 0,
    pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : 0,
    expR: trades.length ? rs.reduce((a, r) => a + r, 0) / trades.length : 0,
    totalRetPct: (eq / INITIAL - 1) * 100,
    cagrPct: years > 0 ? (Math.pow(eq / INITIAL, 1 / years) - 1) * 100 : 0,
    maxDdPct: maxDd * 100,
  };
}

export async function runOrbEquity(): Promise<void> {
  const out: Record<string, unknown> = { config: "15m OR, 3R target, candle stop, no BE, 1%/trade", risk: RISK_PCT, initial: INITIAL, symbols: {} };
  const symObj = out.symbols as Record<string, unknown>;

  log("");
  log("═══════════════════════════════════════════════════════════════════════════");
  log("  ORB KEEPER — 3R target, candle stop, no breakeven  (locked-in config)");
  log("═══════════════════════════════════════════════════════════════════════════");
  log("  " + "Instrument".padEnd(18) + "Trades  Win%    PF    CAGR%   TotRet%   MaxDD%");

  for (const { sym, label } of PROXIES) {
    const file = path.join(PROXY_DIR, `${sym}-5m.csv`);
    if (!fs.existsSync(file)) continue;
    const trades = runOrbPro(loadCsv(file), KEEPER);

    // Equity curve + yearly buckets + full trade log + monthly returns + distribution.
    const curve: { t: string; eq: number }[] = [];
    const tradeLog: unknown[] = [];
    const yearly: Record<string, { trades: number; wins: number; startEq: number; endEq: number }> = {};
    const monthlyProd: Record<string, number> = {};
    const winRs: number[] = [];
    const lossRs: number[] = [];
    const exitReasons: Record<string, number> = { target: 0, stop: 0, time: 0 };
    let winStreak = 0;
    let lossStreak = 0;
    let maxWinStreak = 0;
    let maxLossStreak = 0;
    let eq = INITIAL;
    for (let k = 0; k < trades.length; k++) {
      const tr = trades[k];
      const riskD = eq * (RISK_PCT / 100);
      const pnl = riskD * tr.r;
      eq += pnl;
      curve.push({ t: tr.day, eq: Math.round(eq) });
      tradeLog.push({
        n: k + 1,
        day: tr.day,
        dir: tr.direction === "long" ? "L" : "S",
        entry: +tr.entryPrice.toFixed(2),
        exit: +tr.exitPrice.toFixed(2),
        r: +tr.r.toFixed(2),
        pnl: Math.round(pnl),
        eq: Math.round(eq),
        reason: tr.exitReason,
      });
      const ym = tr.day.slice(0, 7);
      monthlyProd[ym] = (monthlyProd[ym] ?? 1) * (1 + (RISK_PCT / 100) * tr.r);
      exitReasons[tr.exitReason] = (exitReasons[tr.exitReason] ?? 0) + 1;
      if (tr.r > 0) {
        winRs.push(tr.r);
        winStreak++;
        lossStreak = 0;
        maxWinStreak = Math.max(maxWinStreak, winStreak);
      } else {
        lossRs.push(tr.r);
        lossStreak++;
        winStreak = 0;
        maxLossStreak = Math.max(maxLossStreak, lossStreak);
      }
      const y = tr.day.slice(0, 4);
      if (!yearly[y]) yearly[y] = { trades: 0, wins: 0, startEq: eq - pnl, endEq: eq };
      yearly[y].trades++;
      if (tr.r > 0) yearly[y].wins++;
      yearly[y].endEq = eq;
    }
    const monthly: Record<string, Record<number, number>> = {};
    for (const [ym, p] of Object.entries(monthlyProd)) {
      const [y, m] = ym.split("-");
      (monthly[y] = monthly[y] ?? {})[+m] = +((p - 1) * 100).toFixed(1);
    }
    const dist = {
      avgWinR: winRs.length ? +(winRs.reduce((a, b) => a + b, 0) / winRs.length).toFixed(2) : 0,
      avgLossR: lossRs.length ? +(lossRs.reduce((a, b) => a + b, 0) / lossRs.length).toFixed(2) : 0,
      bestR: +Math.max(...trades.map((t) => t.r)).toFixed(2),
      worstR: +Math.min(...trades.map((t) => t.r)).toFixed(2),
      maxWinStreak,
      maxLossStreak,
      exitReasons,
    };
    const s = stats(trades);
    const yearlyArr = Object.entries(yearly).map(([year, v]) => ({
      year,
      trades: v.trades,
      winPct: +((v.wins / v.trades) * 100).toFixed(1),
      retPct: +((v.endEq / v.startEq - 1) * 100).toFixed(1),
    }));

    symObj[sym] = { label, stats: s, curve, yearly: yearlyArr, trades: tradeLog, monthly, dist, profitable: s.pf > 1 };
    log(
      "  " + label.padEnd(18) +
        String(s.trades).padStart(5) + "  " +
        s.winPct.toFixed(1).padStart(5) + "  " +
        (Number.isFinite(s.pf) ? s.pf.toFixed(2) : "inf").padStart(5) + "  " +
        s.cagrPct.toFixed(1).padStart(6) + "  " +
        s.totalRetPct.toFixed(1).padStart(8) + "  " +
        s.maxDdPct.toFixed(1).padStart(7)
    );
  }

  const outFile = path.resolve("data", "orb-equity.json");
  fs.writeFileSync(outFile, JSON.stringify(out));
  log("───────────────────────────────────────────────────────────────────────────");
  log(`  Equity data written → ${outFile}`);
  log("  Research/paper only. ES & NQ profitable; GC is not — do not trade gold with this.");
  log("═══════════════════════════════════════════════════════════════════════════");
}
