import type { Candle, Signal } from "../core/types.js";

export function sma(values: number[], period: number, endIndex: number): number {
  let sum = 0;
  for (let i = endIndex - period + 1; i <= endIndex; i++) sum += values[i];
  return sum / period;
}

/**
 * 9/21 MA crossover on closed candles.
 * BUY  when fast MA crosses above slow MA on candle `index`.
 * SELL when fast MA crosses below slow MA on candle `index`.
 * HOLD otherwise. Uses only data up to `index` — no future data.
 */
export function crossoverAt(
  candles: Candle[],
  index: number,
  fastPeriod: number,
  slowPeriod: number
): "BUY" | "SELL" | null {
  if (index < slowPeriod) return null; // need slowPeriod candles before a prior MA exists
  const closes = candles.map((c) => c.close);
  const fastNow = sma(closes, fastPeriod, index);
  const slowNow = sma(closes, slowPeriod, index);
  const fastPrev = sma(closes, fastPeriod, index - 1);
  const slowPrev = sma(closes, slowPeriod, index - 1);
  if (fastPrev <= slowPrev && fastNow > slowNow) return "BUY";
  if (fastPrev >= slowPrev && fastNow < slowNow) return "SELL";
  return null;
}

export function computeSignal(candles: Candle[], fastPeriod: number, slowPeriod: number): Signal {
  // Last element may be a still-open candle; signal on the last CLOSED candle.
  const lastClosed = candles[candles.length - 1].closeTime > Date.now()
    ? candles.length - 2
    : candles.length - 1;
  const candle = candles[lastClosed];
  const cross = crossoverAt(candles, lastClosed, fastPeriod, slowPeriod);
  const closes = candles.map((c) => c.close);
  const fast = sma(closes, fastPeriod, lastClosed).toFixed(2);
  const slow = sma(closes, slowPeriod, lastClosed).toFixed(2);

  if (cross === "BUY") {
    return {
      action: "BUY",
      reason: `Fast ${fastPeriod}-MA (${fast}) crossed ABOVE slow ${slowPeriod}-MA (${slow}) on the latest closed candle`,
      price: candle.close,
      time: candle.closeTime,
    };
  }
  if (cross === "SELL") {
    return {
      action: "SELL",
      reason: `Fast ${fastPeriod}-MA (${fast}) crossed BELOW slow ${slowPeriod}-MA (${slow}) on the latest closed candle`,
      price: candle.close,
      time: candle.closeTime,
    };
  }
  return {
    action: "HOLD",
    reason: `No fresh crossover: fast ${fastPeriod}-MA is ${fast}, slow ${slowPeriod}-MA is ${slow}`,
    price: candle.close,
    time: candle.closeTime,
  };
}
