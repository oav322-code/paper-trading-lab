import fs from "node:fs";
import path from "node:path";
import type { Candle } from "../core/types.js";
import { strategies, type Strategy } from "../strategies/catalog.js";
import { loadHistory } from "../marketdata/history.js";
import { log } from "../core/log.js";

export interface BacktestMetrics {
  /** Normalized equity: research always starts at 1.0 (= 100%). */
  startingEquity: number;
  endingEquity: number;
  netReturnPct: number;
  totalReturnPct: number;
  buyHoldReturnPct: number;
  trades: number;
  completedRoundTrips: number;
  winRatePct: number;
  avgWinnerPct: number;
  avgLoserPct: number;
  payoffRatio: number;
  profitFactor: number;
  expectancyPct: number;
  maxDrawdownPct: number;
  sharpe: number;
  sortino: number;
  bestTradePct: number;
  worstTradePct: number;
  avgHoldingPeriodBars: number;
  totalCostPct: number;
  exposureTimePct: number;
  /** Total position changes (entries + exits) — trading activity / turnover. */
  turnover: number;
}

export interface TournamentRow {
  strategy: string;
  symbol: string;
  interval: string;
  inSample: BacktestMetrics;
  outOfSample: BacktestMetrics;
}

const CANDLES_PER_YEAR: Record<string, number> = { "5m": 105120, "15m": 35040, "1h": 8760, "4h": 2190, "1d": 365 };

/**
 * Event-driven engine, no look-ahead: the position desired at candle i's close is
 * executed at candle i+1's OPEN, paying `costPerSidePct` per leg (a long→short flip
 * is two legs). Equity is marked to market every candle for drawdown/Sharpe.
 */
export function runBacktest(
  candles: Candle[],
  strategy: Strategy,
  interval: string,
  costPerSidePct: number
): BacktestMetrics {
  const desired = strategy.desiredPositions(candles);
  const cost = costPerSidePct / 100;

  let pos = 0;
  let equity = 1;
  let peak = 1;
  let maxDD = 0;
  let lastClose = candles[0].close;
  const candleReturns: number[] = [];

  let entryEquity = 1;
  let entryIndex = 0;
  let trades = 0;
  let wins = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  const tradePnls: number[] = [];
  let holdingBars = 0;
  let exposureBars = 0;
  let positionChanges = 0;
  let totalCost = 0;

  const closeTrade = (exitIdx: number) => {
    trades++;
    const pnl = equity / entryEquity - 1;
    tradePnls.push(pnl);
    if (pnl > 0) { wins++; grossProfit += pnl; } else grossLoss += -pnl;
    holdingBars += exitIdx - entryIndex;
  };

  for (let i = 1; i < candles.length; i++) {
    const target = desired[i - 1];
    const eqBefore = equity;
    if (target !== pos) {
      const open = candles[i].open;
      equity *= 1 + pos * (open - lastClose) / lastClose;      // mark old pos to the open
      totalCost += cost * Math.abs(target - pos);              // accumulate per-leg cost
      positionChanges += 1;
      equity *= 1 - cost * Math.abs(target - pos);             // pay per-leg cost
      if (pos !== 0) closeTrade(i);
      if (target !== 0) { entryEquity = equity; entryIndex = i; }
      pos = target;
      equity *= 1 + pos * (candles[i].close - open) / open;    // new pos, open→close
    } else {
      equity *= 1 + pos * (candles[i].close - lastClose) / lastClose;
    }
    if (pos !== 0) exposureBars++;
    lastClose = candles[i].close;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, (peak - equity) / peak);
    candleReturns.push(equity / eqBefore - 1);
  }
  if (pos !== 0) closeTrade(candles.length - 1); // close the final open trade at the last close

  const mean = candleReturns.reduce((a, b) => a + b, 0) / (candleReturns.length || 1);
  const variance =
    candleReturns.reduce((a, b) => a + (b - mean) ** 2, 0) / (candleReturns.length || 1);
  const std = Math.sqrt(variance);
  const perYear = CANDLES_PER_YEAR[interval] ?? 8760;
  const sharpe = std === 0 ? 0 : (mean / std) * Math.sqrt(perYear);
  // Sortino: penalize only downside deviation (returns below zero).
  const downside = candleReturns.filter((r) => r < 0);
  const downVar = downside.reduce((a, b) => a + b * b, 0) / (candleReturns.length || 1);
  const downStd = Math.sqrt(downVar);
  const sortino = downStd === 0 ? 0 : (mean / downStd) * Math.sqrt(perYear);
  const totalReturnPct = (equity - 1) * 100;

  const winners = tradePnls.filter((p) => p > 0);
  const losers = tradePnls.filter((p) => p < 0);
  const avgWinnerPct = winners.length ? (winners.reduce((a, b) => a + b, 0) / winners.length) * 100 : 0;
  const avgLoserPct = losers.length ? (losers.reduce((a, b) => a + b, 0) / losers.length) * 100 : 0;
  const bars = Math.max(candles.length - 1, 1);

  return {
    startingEquity: 1,
    endingEquity: equity,
    netReturnPct: totalReturnPct,
    totalReturnPct,
    buyHoldReturnPct: (candles[candles.length - 1].close / candles[0].close - 1) * 100,
    trades,
    completedRoundTrips: trades,
    winRatePct: trades === 0 ? 0 : (wins / trades) * 100,
    avgWinnerPct,
    avgLoserPct,
    payoffRatio: avgLoserPct !== 0 ? Math.abs(avgWinnerPct / avgLoserPct) : (avgWinnerPct > 0 ? Infinity : 0),
    profitFactor: grossLoss === 0 ? (grossProfit > 0 ? Infinity : 0) : grossProfit / grossLoss,
    expectancyPct: trades === 0 ? 0 : totalReturnPct / trades,
    maxDrawdownPct: maxDD * 100,
    sharpe,
    sortino,
    bestTradePct: tradePnls.length ? Math.max(...tradePnls) * 100 : 0,
    worstTradePct: tradePnls.length ? Math.min(...tradePnls) * 100 : 0,
    avgHoldingPeriodBars: trades === 0 ? 0 : holdingBars / trades,
    totalCostPct: totalCost * 100,
    exposureTimePct: (exposureBars / bars) * 100,
    turnover: positionChanges,
  };
}

function fmt(m: BacktestMetrics): string {
  const pf = m.profitFactor === Infinity ? "inf" : m.profitFactor.toFixed(2);
  return `ret ${m.totalReturnPct >= 0 ? "+" : ""}${m.totalReturnPct.toFixed(1)}% | trades ${m.trades} | win ${m.winRatePct.toFixed(1)}% | PF ${pf} | maxDD ${m.maxDrawdownPct.toFixed(1)}% | Sharpe ${m.sharpe.toFixed(2)}`;
}

export async function runTournament(opts: {
  symbols: string[];
  intervals: string[];
  years: number;
  costPerSidePct: number;
}): Promise<void> {
  const rows: TournamentRow[] = [];
  for (const symbol of opts.symbols) {
    for (const interval of opts.intervals) {
      const candles = await loadHistory(symbol, interval, opts.years);
      const split = Math.floor(candles.length * 0.8);
      const inSample = candles.slice(0, split);
      const outSample = candles.slice(split);
      log(
        `${symbol} ${interval}: ${candles.length} candles — in-sample ${new Date(inSample[0].openTime).toISOString().slice(0, 10)}→${new Date(inSample[inSample.length - 1].openTime).toISOString().slice(0, 10)}, ` +
          `out-of-sample →${new Date(outSample[outSample.length - 1].openTime).toISOString().slice(0, 10)}`
      );
      for (const strat of strategies) {
        rows.push({
          strategy: strat.name,
          symbol,
          interval,
          inSample: runBacktest(inSample, strat, interval, opts.costPerSidePct),
          outOfSample: runBacktest(outSample, strat, interval, opts.costPerSidePct),
        });
      }
    }
  }

  // Rank by out-of-sample Sharpe — in-sample winners that collapse out-of-sample are overfit.
  rows.sort((a, b) => b.outOfSample.sharpe - a.outOfSample.sharpe);

  const reportLines: string[] = [
    `# Backtest Tournament — ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`,
    "",
    `Real ${opts.symbols.join("/")} candles, ${opts.years} years, intervals ${opts.intervals.join("/")}.`,
    `Cost per side: ${opts.costPerSidePct}% (fee + slippage). First 80% = in-sample, last 20% = out-of-sample.`,
    `Ranked by OUT-OF-SAMPLE Sharpe. Past results do not guarantee future performance.`,
    "",
  ];
  console.log("\n=== TOURNAMENT RESULTS (ranked by out-of-sample Sharpe) ===\n");
  for (const [i, r] of rows.entries()) {
    const head = `${String(i + 1).padStart(2)}. ${r.strategy} on ${r.symbol} ${r.interval}`;
    console.log(head);
    console.log(`      in-sample : ${fmt(r.inSample)}`);
    console.log(`      out-sample: ${fmt(r.outOfSample)}`);
    reportLines.push(`## ${head}`, `- in-sample: ${fmt(r.inSample)}`, `- out-of-sample: ${fmt(r.outOfSample)}`, "");
  }

  const best = rows[0];
  const winner = {
    strategy: best.strategy,
    symbol: best.symbol,
    interval: best.interval,
    decidedAt: new Date().toISOString(),
    outOfSample: best.outOfSample,
    note: "Ranked by out-of-sample Sharpe over the last 20% of the window. Historical evidence only — not a guarantee, not financial advice.",
  };
  fs.mkdirSync(path.resolve("data"), { recursive: true });
  fs.writeFileSync(path.resolve("data", "backtest-winner.json"), JSON.stringify(winner, null, 2));
  fs.writeFileSync(path.resolve("backtest-results.md"), reportLines.join("\n"));

  console.log(`\nWinner (out-of-sample): ${best.strategy} on ${best.symbol} ${best.interval}`);
  console.log(`  ${fmt(best.outOfSample)}`);
  const positiveOOS = rows.filter((r) => r.outOfSample.totalReturnPct > 0).length;
  console.log(
    `\nHonesty check: ${positiveOOS} of ${rows.length} strategy/market combos were profitable out-of-sample after costs.`
  );
  if (best.outOfSample.totalReturnPct <= 0) {
    console.log(
      "NOTE: even the top-ranked combo LOST money out-of-sample. No strategy here has a demonstrated edge after costs — treat every alert as information, not a trade recommendation."
    );
  }
  log("Report written to backtest-results.md and data/backtest-winner.json");
}
