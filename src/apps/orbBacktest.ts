import { loadEsBars } from "../marketdata/esData.js";
import {
  runOrb,
  groupByEtSession,
  simulateDay,
  toEt,
  DEFAULT_ORB_PARAMS,
  ES_POINT_VALUE,
  type OrbParams,
  type OrbDay,
  type OrbTrade,
} from "../strategies/esOpeningRange.js";
import { log } from "../core/log.js";

/**
 * ORB backtest + signal reporting — RESEARCH ONLY. Consumes the pure engine in
 * esOpeningRange.ts, prices trades in ES dollars, and prints an honest stats
 * block: no equity is real, and a positive backtest is a hypothesis, not an edge.
 */

export interface OrbStats {
  days: number;
  daysTraded: number;
  wins: number;
  losses: number;
  scratches: number;
  winRatePct: number;
  totalNetUsd: number;
  avgPerTradeUsd: number;
  avgWinUsd: number;
  avgLossUsd: number;
  expectancyR: number;
  profitFactor: number;
  maxDrawdownUsd: number;
  exitReasons: Record<string, number>;
  skips: Record<string, number>;
}

export function computeStats(results: OrbDay[]): OrbStats {
  const trades: OrbTrade[] = results.filter((d) => d.trade).map((d) => d.trade!);
  const wins = trades.filter((t) => t.netUsd > 0);
  const losses = trades.filter((t) => t.netUsd < 0);
  const scratches = trades.filter((t) => t.netUsd === 0);

  const grossWin = wins.reduce((s, t) => s + t.netUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netUsd, 0));
  const totalNetUsd = trades.reduce((s, t) => s + t.netUsd, 0);

  // Max drawdown on the trade-by-trade equity curve.
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (const t of trades) {
    equity += t.netUsd;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
  }

  const exitReasons: Record<string, number> = {};
  for (const t of trades) exitReasons[t.exitReason] = (exitReasons[t.exitReason] ?? 0) + 1;

  const skips: Record<string, number> = {};
  for (const d of results) if (d.status !== "traded") skips[d.status] = (skips[d.status] ?? 0) + 1;

  return {
    days: results.length,
    daysTraded: trades.length,
    wins: wins.length,
    losses: losses.length,
    scratches: scratches.length,
    winRatePct: trades.length ? (wins.length / trades.length) * 100 : 0,
    totalNetUsd,
    avgPerTradeUsd: trades.length ? totalNetUsd / trades.length : 0,
    avgWinUsd: wins.length ? grossWin / wins.length : 0,
    avgLossUsd: losses.length ? -grossLoss / losses.length : 0,
    expectancyR: trades.length ? trades.reduce((s, t) => s + t.r, 0) / trades.length : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
    maxDrawdownUsd: maxDd,
    exitReasons,
    skips,
  };
}

function parseParams(): OrbParams {
  const n = (env: string, dflt: number): number => {
    const v = process.env[env];
    return v === undefined || v === "" ? dflt : Number(v);
  };
  return {
    rangeMinutes: n("ORB_RANGE_MIN", DEFAULT_ORB_PARAMS.rangeMinutes),
    targetR: n("ORB_TARGET_R", DEFAULT_ORB_PARAMS.targetR),
    minRangePts: n("ORB_MIN_RANGE", DEFAULT_ORB_PARAMS.minRangePts),
    maxRangePts: n("ORB_MAX_RANGE", DEFAULT_ORB_PARAMS.maxRangePts),
    timeExitMin: n("ORB_TIME_EXIT_MIN", DEFAULT_ORB_PARAMS.timeExitMin),
    slippageTicks: n("ORB_SLIPPAGE_TICKS", DEFAULT_ORB_PARAMS.slippageTicks),
    commissionPerRT: n("ORB_COMMISSION", DEFAULT_ORB_PARAMS.commissionPerRT),
    contracts: n("ORB_CONTRACTS", DEFAULT_ORB_PARAMS.contracts),
    ambiguousBar: (process.env.ORB_AMBIGUOUS as OrbParams["ambiguousBar"]) || DEFAULT_ORB_PARAMS.ambiguousBar,
  };
}

const usd = (n: number): string => (n >= 0 ? "+$" : "-$") + Math.abs(n).toFixed(2);
const min2hhmm = (m: number): string =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export async function runOrbBacktest(): Promise<void> {
  const params = parseParams();
  const bars = loadEsBars();
  const results = runOrb(bars, params);
  const stats = computeStats(results);

  const first = bars[0] ? toEt(bars[0].openTime).day : "?";
  const last = bars[bars.length - 1] ? toEt(bars[bars.length - 1].openTime).day : "?";

  log("");
  log("═══════════════════════════════════════════════════════════════");
  log("  ES OPENING-RANGE BREAKOUT — BACKTEST (research / paper only)");
  log("═══════════════════════════════════════════════════════════════");
  log(`  Data           : ${bars.length} 5-min bars, ${first} → ${last}`);
  log(
    `  Opening range  : 09:30–${min2hhmm(9 * 60 + 30 + params.rangeMinutes)} ET  ` +
      `(${params.rangeMinutes} min)`
  );
  log(
    `  Rules          : close-based breakout, stop = opposite edge, ` +
      `target = ${params.targetR}R, flat ${min2hhmm(params.timeExitMin)} ET`
  );
  log(
    `  Filters        : range ${params.minRangePts}–${params.maxRangePts} pts | ` +
      `costs ${params.slippageTicks} tick/side + $${params.commissionPerRT}/RT × ${params.contracts}`
  );
  log("───────────────────────────────────────────────────────────────");
  log(`  Sessions       : ${stats.days}   Traded: ${stats.daysTraded}`);
  log(`  Win / Loss     : ${stats.wins} / ${stats.losses}   (win rate ${stats.winRatePct.toFixed(1)}%)`);
  log(`  Net P&L        : ${usd(stats.totalNetUsd)}  (@ $${ES_POINT_VALUE}/pt × ${params.contracts})`);
  log(`  Avg / trade    : ${usd(stats.avgPerTradeUsd)}   Expectancy: ${stats.expectancyR.toFixed(3)} R`);
  log(`  Avg win / loss : ${usd(stats.avgWinUsd)} / ${usd(stats.avgLossUsd)}`);
  log(
    `  Profit factor  : ${Number.isFinite(stats.profitFactor) ? stats.profitFactor.toFixed(2) : "∞"}` +
      `   Max drawdown: -$${stats.maxDrawdownUsd.toFixed(2)}`
  );
  log(`  Exits          : ${JSON.stringify(stats.exitReasons)}`);
  log(`  Skipped days   : ${JSON.stringify(stats.skips)}`);
  log("───────────────────────────────────────────────────────────────");

  // Compact per-trade ledger (last 20 to keep output readable).
  const traded = results.filter((d) => d.trade);
  const tail = traded.slice(-20);
  if (tail.length) {
    log(`  Last ${tail.length} trades:`);
    for (const d of tail) {
      const t = d.trade!;
      log(
        `   ${t.day}  ${t.direction.toUpperCase().padEnd(5)} ` +
          `entry ${t.entryPrice.toFixed(2)} → exit ${t.exitPrice.toFixed(2)} ` +
          `[${t.exitReason.padEnd(7)}] ${t.r >= 0 ? "+" : ""}${t.r.toFixed(2)}R  ${usd(t.netUsd)}`
      );
    }
  }
  log("═══════════════════════════════════════════════════════════════");
  log("  NOTE: paper/research only. A positive backtest is a hypothesis,");
  log("  not a verified edge. Validate out-of-sample before trusting it.");
  log("═══════════════════════════════════════════════════════════════");
}

/**
 * Report the most recent ET session's opening range and breakout state — a
 * research snapshot, never an order. Useful to eyeball "what would ORB say now".
 */
export async function orbSignal(): Promise<void> {
  const params = parseParams();
  const bars = loadEsBars();
  const byDay = groupByEtSession(bars);
  const days = [...byDay.keys()].sort();
  if (days.length === 0) {
    log("No RTH sessions in the loaded ES data.");
    return;
  }
  const day = days[days.length - 1];
  const result = simulateDay(day, byDay.get(day)!, params);

  log("");
  log(`ES ORB snapshot — ${day} ET (research only)`);
  log(`  Opening range : ${result.rangeLow.toFixed(2)} – ${result.rangeHigh.toFixed(2)}  (${result.rangePts.toFixed(2)} pts)`);
  log(`  Status        : ${result.status}`);
  if (result.trade) {
    const t = result.trade;
    log(
      `  Signal        : ${t.direction.toUpperCase()} @ ${t.entryPrice.toFixed(2)}  ` +
        `stop ${t.stop.toFixed(2)}  target ${t.target.toFixed(2)}`
    );
    log(`  Outcome       : ${t.exitReason} @ ${t.exitPrice.toFixed(2)}  ${t.r >= 0 ? "+" : ""}${t.r.toFixed(2)}R  ${usd(t.netUsd)}`);
  } else {
    log("  Signal        : none (no valid breakout / filtered out)");
  }
}
