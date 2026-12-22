import type { BotConfig } from "../core/types.js";
import { binanceProvider } from "../marketdata/binance.js";
import { validateCandles } from "../marketdata/validate.js";
import { computeSignal } from "../strategies/smaCross.js";
import { checkRisk } from "../risk/risk.js";
import { executePaperOrder } from "../execution/paperOrder.js";
import { consultMemory } from "../ledger/adaptiveFilter.js";
import { appendLedgerRow } from "../ledger/memory.js";
import { log } from "../core/log.js";

/**
 * One live scan: real candles -> signal -> risk -> memory -> paper execution.
 * Paper mode only. The memory check runs before any BUY or SELL, per the
 * instructions file. replay:raw remains the memory-free baseline.
 */
export async function scan(cfg: BotConfig): Promise<void> {
  log(`Scanner started for ${cfg.symbol} on ${cfg.interval} (paper mode)`);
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

  const risk = checkRisk(signal, cfg.quantity, cfg.maxPosition);
  log(`Risk: ${risk.finalAction} — ${risk.reason}`);

  if (!risk.approved) {
    log(`Final decision: ${risk.finalAction}. No paper order was sent.`);
    return;
  }

  const verdict = consultMemory(cfg.symbol, signal.action as "BUY" | "SELL");
  if (verdict.block) {
    log(`Memory: SKIP — ${verdict.reason}`);
    appendLedgerRow({
      timestamp: new Date().toISOString(),
      symbol: cfg.symbol,
      action: "SKIP",
      price: signal.price,
      quantity: cfg.quantity,
      reason: verdict.reason,
      mode: "paper",
      outcome: "skipped",
      pnl: 0,
    });
    log("Final decision: SKIP. Appended SKIP row to data/ledger.csv. No paper order was sent.");
    return;
  }
  log(`Memory: no block — ${verdict.reason}`);

  const order = executePaperOrder(cfg.symbol, signal.action as "BUY" | "SELL", signal.price, risk.quantity, signal.reason);
  appendLedgerRow({
    timestamp: order.timestamp,
    symbol: order.symbol,
    action: order.side,
    price: order.price,
    quantity: order.quantity,
    reason: order.reason,
    mode: "paper",
    outcome: "open",
    pnl: 0,
  });
  log("Final decision: paper order simulated and logged to data/ledger.csv. No real trade was placed.");
}
