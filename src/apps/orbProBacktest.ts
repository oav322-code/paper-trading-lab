import fs from "node:fs";
import path from "node:path";
import type { Candle } from "../core/types.js";
import { runOrbPro, DEFAULT_ORBPRO, type OrbProParams, type OrbProTrade } from "../strategies/orbPro.js";
import { toEt } from "../strategies/esOpeningRange.js";
import { log } from "../core/log.js";

/**
 * ORB Pro backtest across ETF proxies (SPY→ES, QQQ→NQ, GLD→GC), over 1-year,
 * 3-year, and full-history windows. RESEARCH ONLY — no live path. Data is real
 * Alpaca 5-minute (IEX) history cached under data/proxy/. Position sizing is
 * fixed fractional: each trade risks `riskPct`% of current equity, so results
 * compound and are comparable across instruments.
 */

const PROXY_DIR = path.resolve("data", "proxy");
const RISK_PCT = Number(process.env.ORB_RISK_PCT ?? 1.0);
const INITIAL = 100_000;

function loadCsv(file: string): Candle[] {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  const out: Candle[] = [];
  for (let i = 1; i < lines.length; i++) {
    const [t, o, h, l, c, v] = lines[i].split(",");
    const ms = Date.parse(t);
    if (!Number.isFinite(ms)) continue;
    out.push({
      openTime: ms,
      open: +o,
      high: +h,
      low: +l,
      close: +c,
      volume: v ? +v : 0,
      closeTime: ms + 5 * 60_000 - 1,
    });
  }
  return out;
}

interface Stats {
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  avgR: number;
  expectancyR: number;
  profitFactor: number;
  totalReturnPct: number;
  maxDdPct: number;
  avgWinR: number;
  avgLossR: number;
}

function computeStats(trades: OrbProTrade[]): Stats {
  const rs = trades.map((t) => t.r);
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const grossWin = wins.reduce((s, r) => s + r, 0);
  const grossLoss = Math.abs(losses.reduce((s, r) => s + r, 0));

  // Fixed-fractional equity curve: risk RISK_PCT% of equity per trade.
  let eq = INITIAL;
  let peak = INITIAL;
  let maxDd = 0;
  for (const r of rs) {
    eq *= 1 + (RISK_PCT / 100) * r;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, (peak - eq) / peak);
  }

  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: trades.length ? (wins.length / trades.length) * 100 : 0,
    avgR: trades.length ? rs.reduce((s, r) => s + r, 0) / trades.length : 0,
    expectancyR: trades.length ? rs.reduce((s, r) => s + r, 0) / trades.length : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
    totalReturnPct: (eq / INITIAL - 1) * 100,
    maxDdPct: maxDd * 100,
    avgWinR: wins.length ? grossWin / wins.length : 0,
    avgLossR: losses.length ? -grossLoss / losses.length : 0,
  };
}

const PROXIES: { sym: string; label: string }[] = [
  { sym: "SPY", label: "ES (S&P 500)" },
  { sym: "QQQ", label: "NQ (Nasdaq 100)" },
  { sym: "GLD", label: "GC (Gold)" },
];

const RANGES: { name: string; days: number | null }[] = [
  { name: "1 year", days: 365 },
  { name: "3 years", days: 365 * 3 },
  { name: "full (2021→)", days: null },
];

function parseParams(): OrbProParams {
  const p = { ...DEFAULT_ORBPRO };
  const n = (k: string, d: number) => (process.env[k] ? Number(process.env[k]) : d);
  p.rangeMinutes = n("ORB_RANGE_MIN", p.rangeMinutes);
  p.rr = n("ORB_RR", p.rr);
  p.atrMult = n("ORB_ATR_MULT", p.atrMult);
  p.beR = n("ORB_BE_R", p.beR);
  p.slippageBps = n("ORB_SLIP_BPS", p.slippageBps);
  if (process.env.ORB_STOP) p.stopType = process.env.ORB_STOP as OrbProParams["stopType"];
  if (process.env.ORB_BE === "0") p.useBE = false;
  p.trendEmaLen = n("ORB_TREND", p.trendEmaLen);
  p.orMinPct = n("ORB_OR_MIN", p.orMinPct);
  p.orMaxPct = n("ORB_OR_MAX", p.orMaxPct);
  p.breakoutBufferAtr = n("ORB_BUFFER_ATR", p.breakoutBufferAtr);
  p.strongClosePct = n("ORB_STRONG_CLOSE", p.strongClosePct);
  if (process.env.ORB_VWAP === "1") p.useVwap = true;
  p.rsiFilterLen = n("ORB_RSI", p.rsiFilterLen);
  if (process.env.ORB_MACD === "1") p.macdFilter = true;
  if (process.env.ORB_BB) p.bbFilterMode = process.env.ORB_BB as OrbProParams["bbFilterMode"];
  if (process.env.ORB_LONG === "0") p.allowLong = false;
  if (process.env.ORB_SHORT === "0") p.allowShort = false;
  return p;
}

const pad = (s: string, w: number) => s.padEnd(w);
const padn = (s: string, w: number) => s.padStart(w);

export async function runOrbProBacktest(): Promise<void> {
  const params = parseParams();
  const nowMs = Date.now();

  log("");
  log("══════════════════════════════════════════════════════════════════════════════");
  log("  ORB PRO — 09:30–09:45 ET OPENING-RANGE BREAKOUT  (research / paper only)");
  log("══════════════════════════════════════════════════════════════════════════════");
  log(
    `  Rules : range ${params.rangeMinutes}m, entry-by ${Math.floor(params.validEndMin / 60)}:00 ET, ` +
      `${params.stopType.toUpperCase()} stop, ${params.rr}R target, ` +
      `BE@${params.useBE ? params.beR + "R" : "off"}, flat 15:55`
  );
  log(`  Sizing: risk ${RISK_PCT}%/trade (compounded), slippage ${params.slippageBps}bps/side`);
  log(`  Data  : real Alpaca 5-min (IEX), ETF proxies for the futures`);
  log("──────────────────────────────────────────────────────────────────────────────");
  log(
    "  " +
      pad("Instrument", 17) +
      pad("Range", 14) +
      padn("Trades", 7) +
      padn("Win%", 7) +
      padn("ExpR", 7) +
      padn("PF", 6) +
      padn("Ret%", 9) +
      padn("MaxDD%", 8)
  );
  log("  " + "-".repeat(75));

  for (const { sym, label } of PROXIES) {
    const file = path.join(PROXY_DIR, `${sym}-5m.csv`);
    if (!fs.existsSync(file)) {
      log(`  ${pad(label, 17)}(no data at ${file})`);
      continue;
    }
    const bars = loadCsv(file);
    for (const range of RANGES) {
      const cutoff = range.days === null ? 0 : nowMs - range.days * 86_400_000;
      const slice = bars.filter((b) => b.openTime >= cutoff);
      const trades = runOrbPro(slice, params);
      const s = computeStats(trades);
      log(
        "  " +
          pad(label, 17) +
          pad(range.name, 14) +
          padn(String(s.trades), 7) +
          padn(s.winRatePct.toFixed(1), 7) +
          padn(s.expectancyR.toFixed(3), 7) +
          padn(Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : "inf", 6) +
          padn(s.totalReturnPct.toFixed(1), 9) +
          padn(s.maxDdPct.toFixed(1), 8)
      );
    }
    log("  " + "-".repeat(75));
  }

  const firstEt = (sym: string) => {
    const file = path.join(PROXY_DIR, `${sym}-5m.csv`);
    const b = fs.existsSync(file) ? loadCsv(file) : [];
    return b.length ? `${toEt(b[0].openTime).day} → ${toEt(b[b.length - 1].openTime).day}` : "?";
  };
  log(`  Coverage (SPY): ${firstEt("SPY")}`);
  log("══════════════════════════════════════════════════════════════════════════════");
  log("  ExpR = avg R per trade · PF = profit factor · Ret% compounds risk%/trade.");
  log("  Proxies are not the futures themselves; use to validate the EDGE, not exact $.");
  log("  Paper/research only — a positive backtest is a hypothesis, not a live edge.");
  log("══════════════════════════════════════════════════════════════════════════════");
}
