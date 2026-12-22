import type { BotConfig, Candle, ReplaySetup } from "../core/types.js";
import { fetchCandles } from "../marketdata/binance.js";
import { crossoverAt } from "../strategies/smaCross.js";
import { checkRisk } from "../risk/risk.js";
import { consultMemory } from "../ledger/adaptiveFilter.js";
import { appendLedgerRow, appendLearning } from "../ledger/memory.js";
import { log } from "../core/log.js";

/**
 * Detect every real crossover in the candle history and measure the forward
 * outcome N candles later. BUY pnl = forward move; SELL pnl = -forward move
 * (the short/avoided-loss framing). A configurable round-trip cost is subtracted
 * so results aren't inflated. Uses only real candles — never fixtures.
 */
export function detectSetups(candles: Candle[], cfg: BotConfig): ReplaySetup[] {
  const setups: ReplaySetup[] = [];
  const lastEvaluable = candles.length - 1 - cfg.forwardCandles;
  for (let i = cfg.slowMA; i <= lastEvaluable; i++) {
    const cross = crossoverAt(candles, i, cfg.fastMA, cfg.slowMA);
    if (!cross) continue;
    const entryPrice = candles[i].close;
    const exitPrice = candles[i + cfg.forwardCandles].close;
    const rawMovePct = ((exitPrice - entryPrice) / entryPrice) * 100;
    const directedPct = cross === "BUY" ? rawMovePct : -rawMovePct;
    const pnlPct = directedPct - cfg.roundTripCostPct;
    setups.push({
      index: i,
      time: candles[i].closeTime,
      direction: cross,
      entryPrice,
      exitPrice,
      pnlPct,
      outcome: pnlPct > 0 ? "win" : pnlPct < 0 ? "loss" : "flat",
    });
  }
  return setups;
}

function printSetupTable(setups: ReplaySetup[]): void {
  console.log("\ntime (UTC)           | side | entry      | exit +N    | pnl %   | outcome");
  console.log("---------------------|------|------------|------------|---------|--------");
  for (const s of setups) {
    const t = new Date(s.time).toISOString().slice(0, 16).replace("T", " ");
    console.log(
      `${t}     | ${s.direction.padEnd(4)} | ${s.entryPrice.toFixed(2).padStart(10)} | ` +
        `${s.exitPrice.toFixed(2).padStart(10)} | ${s.pnlPct.toFixed(3).padStart(7)} | ${s.outcome}`
    );
  }
}

function printSummary(setups: ReplaySetup[], cfg: BotConfig): void {
  const wins = setups.filter((s) => s.outcome === "win");
  const losses = setups.filter((s) => s.outcome === "loss");
  const pnls = setups.map((s) => s.pnlPct);
  const avg = pnls.reduce((a, b) => a + b, 0) / (pnls.length || 1);
  const best = Math.max(...pnls);
  const worst = Math.min(...pnls);
  // Max drawdown of the cumulative pnl curve across setups
  let peak = 0, cum = 0, maxDD = 0;
  for (const p of pnls) {
    cum += p;
    peak = Math.max(peak, cum);
    maxDD = Math.max(maxDD, peak - cum);
  }
  console.log("\nSummary metrics");
  console.log(`  Total setups : ${setups.length}`);
  console.log(`  Wins         : ${wins.length}`);
  console.log(`  Losses       : ${losses.length}`);
  console.log(`  Win rate     : ${((wins.length / (setups.length || 1)) * 100).toFixed(1)}%`);
  console.log(`  Avg PnL      : ${avg.toFixed(3)}% per setup (after ${cfg.roundTripCostPct}% round-trip cost)`);
  console.log(`  Best trade   : ${best.toFixed(3)}%`);
  console.log(`  Worst trade  : ${worst.toFixed(3)}%`);
  console.log(`  Max drawdown : ${maxDD.toFixed(3)}% (cumulative curve across setups)`);
}

/** Honest baseline: no memory reads influence any decision here. */
export async function replayRaw(cfg: BotConfig, writeOutcomesToMemory: boolean): Promise<ReplaySetup[]> {
  log(`replay:raw — ${cfg.symbol} ${cfg.interval}, ${cfg.lookback} candles, outcome measured ${cfg.forwardCandles} candles forward`);
  const { candles } = await fetchCandles(cfg.symbol, cfg.interval, cfg.lookback);
  const setups = detectSetups(candles, cfg);

  if (setups.length === 0) {
    log(`Not enough setups: no ${cfg.fastMA}/${cfg.slowMA} crossovers occurred in the last ${cfg.lookback} candles. Widen LOOKBACK or wait for more market movement.`);
    return setups;
  }

  printSetupTable(setups);
  printSummary(setups, cfg);

  // Flag repeated weak setups only if they actually appear in the data.
  for (const dir of ["BUY", "SELL"] as const) {
    const dirSetups = setups.filter((s) => s.direction === dir);
    const dirLosses = dirSetups.filter((s) => s.outcome === "loss");
    if (dirLosses.length >= 2 && dirLosses.length > dirSetups.length / 2) {
      log(`Repeated weak setup detected: ${dir} crossovers lost ${dirLosses.length} of ${dirSetups.length} times in this window`);
    }
  }
  const totalLosses = setups.filter((s) => s.outcome === "loss").length;
  if (totalLosses === 0) {
    log("No repeated losses in this lookback window — the raw strategy did not show a losing pattern here.");
  }

  if (writeOutcomesToMemory) {
    for (const s of setups) {
      appendLedgerRow({
        timestamp: new Date(s.time).toISOString(),
        symbol: cfg.symbol,
        action: s.direction,
        price: s.entryPrice,
        quantity: cfg.quantity,
        reason: `replay:raw ${cfg.fastMA}/${cfg.slowMA} ${s.direction === "BUY" ? "bullish" : "bearish"} crossover, outcome after ${cfg.forwardCandles} candles`,
        mode: "replay",
        outcome: s.outcome,
        pnl: s.pnlPct,
      });
    }
    log(`Appended ${setups.length} REAL replay outcomes to data/ledger.csv`);
    for (const dir of ["BUY", "SELL"] as const) {
      const dirSetups = setups.filter((s) => s.direction === dir);
      const dirLosses = dirSetups.filter((s) => s.outcome === "loss");
      if (dirLosses.length > 0 && dirLosses.length > dirSetups.length / 2) {
        const side = dir === "BUY" ? "bullish" : "bearish";
        appendLearning(
          `${cfg.symbol} ${side} ${cfg.fastMA}/${cfg.slowMA} crossovers on ${cfg.interval} lost ` +
            `${dirLosses.length} of ${dirSetups.length} setups (avg ${(
              dirSetups.reduce((a, s) => a + s.pnlPct, 0) / dirSetups.length
            ).toFixed(3)}% per setup) in a real ${cfg.lookback}-candle replay. ` +
            `Treat fresh ${side} crossovers with caution until a confirming filter is added.`
        );
        log(`Wrote a real lesson about losing ${side} crossovers to data/learnings.md`);
      }
    }
  }
  return setups;
}

/** Memory-enabled replay: same real data, but memory is consulted before any BUY/SELL. */
export async function replayMemory(cfg: BotConfig): Promise<void> {
  log(`Scanner started for ${cfg.symbol} on ${cfg.interval}`);
  const { candles } = await fetchCandles(cfg.symbol, cfg.interval, cfg.lookback);
  log("Loaded real historical candles");
  const setups = detectSetups(candles, cfg);

  if (setups.length === 0) {
    log("No crossover candidates in this window. Decision: HOLD — keep paper testing.");
    return;
  }

  // Evaluate the most recent candidate through risk + memory, exactly as the live scan would.
  const candidate = setups[setups.length - 1];
  log(`Detected a moving-average crossover candidate: ${candidate.direction} at ${candidate.entryPrice.toFixed(2)} (${new Date(candidate.time).toISOString()})`);

  const risk = checkRisk(
    { action: candidate.direction, reason: "replay candidate", price: candidate.entryPrice, time: candidate.time },
    cfg.quantity,
    cfg.maxPosition
  );
  log(`Risk check ${risk.approved ? "passed" : "failed"}: ${risk.reason}`);
  if (!risk.approved) {
    log(`Decision: ${risk.finalAction}. No paper order was sent.`);
    return;
  }

  const verdict = consultMemory(cfg.symbol, candidate.direction);
  if (verdict.block) {
    log(`Decision: SKIP — ${verdict.reason}`);
    appendLedgerRow({
      timestamp: new Date().toISOString(),
      symbol: cfg.symbol,
      action: "SKIP",
      price: candidate.entryPrice,
      quantity: cfg.quantity,
      reason: verdict.reason,
      mode: "replay:memory",
      outcome: "skipped",
      pnl: 0,
    });
    log("Appended SKIP row to data/ledger.csv");
  } else if (!verdict.hasAnyMemory) {
    log(`Decision: HOLD — ${verdict.reason}`);
    log("Run npm run replay:raw first so memory has real outcomes to learn from.");
  } else {
    log(`Decision: HOLD (memory does not block, but replay only observes — it never re-trades history). ${verdict.reason}`);
    appendLedgerRow({
      timestamp: new Date().toISOString(),
      symbol: cfg.symbol,
      action: "HOLD",
      price: candidate.entryPrice,
      quantity: cfg.quantity,
      reason: `memory consulted: ${verdict.reason}`,
      mode: "replay:memory",
      outcome: "flat",
      pnl: 0,
    });
    log("Appended memory decision row to data/ledger.csv");
  }
  log("No paper order was sent");
}
