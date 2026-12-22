import fs from "node:fs";
import path from "node:path";
import type { BotConfig } from "../core/types.js";
import { binanceProvider } from "../marketdata/binance.js";
import { validateCandles } from "../marketdata/validate.js";
import { getStrategy, type Strategy } from "../strategies/catalog.js";
import { notify } from "../core/notify.js";
import { appendLedgerRow } from "../ledger/memory.js";
import { log } from "../core/log.js";

const INTERVAL_MS: Record<string, number> = {
  "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000,
};

interface WinnerFile { strategy: string; symbol: string; interval: string }

function resolveTarget(cfg: BotConfig): { strategy: Strategy; symbol: string; interval: string } {
  // Priority: explicit STRATEGY env var, then the tournament winner file, then error.
  const winnerPath = path.resolve("data", "backtest-winner.json");
  if (process.env.STRATEGY) {
    return {
      strategy: getStrategy(process.env.STRATEGY),
      symbol: cfg.symbol,
      interval: cfg.interval,
    };
  }
  if (fs.existsSync(winnerPath)) {
    const w = JSON.parse(fs.readFileSync(winnerPath, "utf8")) as WinnerFile;
    log(`Using tournament winner from data/backtest-winner.json: ${w.strategy} on ${w.symbol} ${w.interval}`);
    return { strategy: getStrategy(w.strategy), symbol: w.symbol, interval: w.interval };
  }
  throw new Error("No STRATEGY env var and no data/backtest-winner.json — run npm run backtest first.");
}

const posLabel = (p: number) => (p === 1 ? "LONG" : p === -1 ? "SHORT" : "FLAT");

async function evaluate(strategy: Strategy, symbol: string, interval: string): Promise<{ pos: number; price: number; time: number }> {
  const { candles } = await binanceProvider.fetchCandles(symbol, interval, 300);
  const validation = validateCandles(candles, interval, { minCandles: 50 });
  if (!validation.valid) {
    throw new Error(`market data invalid: ${validation.problems.join("; ")}`);
  }
  // Signal on the last CLOSED candle only.
  const closed = candles.filter((c) => c.closeTime <= Date.now());
  const desired = strategy.desiredPositions(closed);
  const i = closed.length - 1;
  return { pos: desired[i], price: closed[i].close, time: closed[i].closeTime };
}

/** One-shot signal check (npm run signal). */
export async function signalOnce(cfg: BotConfig): Promise<void> {
  const target = resolveTarget(cfg);
  const { pos, price, time } = await evaluate(target.strategy, target.symbol, target.interval);
  log(
    `${target.strategy.name} on ${target.symbol} ${target.interval}: current stance is ${posLabel(pos)} ` +
      `as of candle closed ${new Date(time).toISOString()} @ ${price.toFixed(2)}`
  );
  log("Informational only — no trade was placed and none ever will be by this bot.");
}

/**
 * Continuous watcher (npm run watch): re-evaluates on every candle close and
 * notifies ONLY when the strategy's stance changes (e.g. FLAT→LONG). Never trades.
 */
export async function watch(cfg: BotConfig): Promise<void> {
  const target = resolveTarget(cfg);
  const intervalMs = INTERVAL_MS[target.interval] ?? 300_000;
  log(`Watching ${target.symbol} ${target.interval} with ${target.strategy.name} — alerts on stance change. Ctrl+C to stop.`);
  log(`Strategy rule: ${target.strategy.description}`);

  let lastPos: number | null = null;
  let lastCandleTime = 0;

  const tick = async () => {
    try {
      const { pos, price, time } = await evaluate(target.strategy, target.symbol, target.interval);
      if (time === lastCandleTime) return; // candle hasn't closed yet
      lastCandleTime = time;
      if (lastPos === null) {
        lastPos = pos;
        log(`Baseline stance: ${posLabel(pos)} @ ${price.toFixed(2)} — will alert on the next change`);
        return;
      }
      if (pos !== lastPos) {
        const msg = `${target.strategy.name}: ${posLabel(lastPos)} → ${posLabel(pos)} on ${target.symbol} ${target.interval} @ ${price.toFixed(2)}. Your decision — bot never trades.`;
        notify(`Signal: ${posLabel(pos)} ${target.symbol}`, msg);
        appendLedgerRow({
          timestamp: new Date().toISOString(),
          symbol: target.symbol,
          action: pos === 1 ? "BUY" : pos === -1 ? "SELL" : "HOLD",
          price,
          quantity: 0,
          reason: `watch alert: ${msg}`,
          mode: "signal",
          outcome: "flat",
          pnl: 0,
        });
        lastPos = pos;
      } else {
        log(`Candle closed @ ${price.toFixed(2)} — stance unchanged (${posLabel(pos)})`);
      }
    } catch (err) {
      log(`Watch tick failed (will retry): ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  await tick();
  // Poll shortly after each expected candle close, and at a floor of 30s for sanity.
  const pollMs = Math.max(30_000, Math.min(intervalMs / 4, 120_000));
  setInterval(tick, pollMs);
}
