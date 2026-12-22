import type { BotConfig } from "../core/types.js";
import { binanceProvider } from "../marketdata/binance.js";
import { validateCandles, intervalToMs } from "../marketdata/validate.js";
import { computeSignal } from "../strategies/smaCross.js";
import { AlpacaPaperBroker, loadAlpacaCredentials } from "../broker/alpacaPaper.js";
import { assessTrade, type TradeIntent } from "../risk/riskManager.js";
import { loadRiskLimits } from "../config/config.js";
import { Executor } from "../execution/executor.js";
import { consultMemory } from "../ledger/adaptiveFilter.js";
import { log } from "../core/log.js";

/**
 * One full pipeline cycle against the Alpaca PAPER account:
 * data → validation → signal → memory → risk → execution.
 *
 * DRY_RUN defaults to true: the trade is evaluated and ledgered but NOT
 * submitted. Setting DRY_RUN=false submits a paper order — only do that after
 * explicitly deciding to start the paper-trading test phase.
 */
export async function tradeOnce(cfg: BotConfig): Promise<void> {
  const dryRun = (process.env.DRY_RUN ?? "true").toLowerCase() !== "false";
  log(`trade:once — ${cfg.symbol} ${cfg.interval}, mode: ${dryRun ? "DRY-RUN (no order will be sent)" : "PAPER (order may be sent to Alpaca paper)"}`);

  // Broker first: if the account cannot be confirmed as paper, this throws and
  // nothing else runs.
  const broker = new AlpacaPaperBroker(loadAlpacaCredentials());
  const account = await broker.verifyPaperAccount();

  const { candles } = await binanceProvider.fetchCandles(
    cfg.symbol,
    cfg.interval,
    Math.max(cfg.slowMA + 3, 60)
  );
  const validation = validateCandles(candles, cfg.interval, { minCandles: cfg.slowMA + 3 });
  if (!validation.valid) {
    log(`Market data INVALID — no trading decision will be made: ${validation.problems.join("; ")}`);
    return;
  }

  const signal = computeSignal(candles, cfg.fastMA, cfg.slowMA);
  log(`Signal: ${signal.action} @ ${signal.price.toFixed(2)} — ${signal.reason}`);
  if (signal.action === "HOLD") {
    log("Final decision: HOLD — nothing to execute.");
    return;
  }

  const verdict = consultMemory(cfg.symbol, signal.action);
  if (verdict.block) {
    log(`Memory: SKIP — ${verdict.reason}. No order considered.`);
    return;
  }
  log(`Memory: no block — ${verdict.reason}`);

  const intent: TradeIntent = {
    symbol: cfg.symbol,
    side: signal.action === "BUY" ? "buy" : "sell",
    qty: cfg.quantity,
    intendedPrice: signal.price,
    strategy: `sma-cross-${cfg.fastMA}-${cfg.slowMA}`,
    reason: signal.reason,
    signalTime: signal.time,
  };

  const positions = await broker.getPositions();
  const assessment = assessTrade(intent, {
    account,
    positions,
    dataValid: validation.valid,
    limits: loadRiskLimits(),
  });
  for (const check of assessment.checks) {
    log(`Risk ${check.passed ? "PASS" : "FAIL"} [${check.name}] ${check.detail}`);
  }

  const executor = new Executor(broker, { dryRun });
  const result = await executor.execute(intent, assessment);
  log(`Final decision: ${result.message}`);
}

/**
 * Continuous paper-trading loop (npm run trade:watch): runs the same pipeline
 * shortly after every candle close. Safe to re-run on the same candle — the
 * executor's per-candle client order id blocks duplicates. A failed cycle is
 * logged and the loop continues; it never retries an order within a cycle.
 */
export async function tradeWatch(cfg: BotConfig): Promise<void> {
  const intervalMs = intervalToMs(cfg.interval);
  const pollMs = Math.max(30_000, Math.min(intervalMs / 4, 120_000));
  log(`trade:watch — full pipeline on every ${cfg.symbol} ${cfg.interval} candle close (poll ${(pollMs / 1000).toFixed(0)}s). Ctrl+C to stop.`);

  let lastCycleCandle = 0;
  const tick = async () => {
    // Only run once per closed candle.
    const currentCandle = Math.floor(Date.now() / intervalMs);
    if (currentCandle === lastCycleCandle) return;
    lastCycleCandle = currentCandle;
    try {
      await tradeOnce(cfg);
    } catch (err) {
      log(`Cycle failed (loop continues, nothing is retried): ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  await tick();
  setInterval(tick, pollMs);
}
