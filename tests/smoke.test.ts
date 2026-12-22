import { test } from "node:test";
import assert from "node:assert/strict";
import { smaSeries } from "../src/strategies/indicators.js";
import { crossoverAt } from "../src/strategies/smaCross.js";
import type { Candle } from "../src/core/types.js";

function candlesFromCloses(closes: number[]): Candle[] {
  return closes.map((close, i) => ({
    openTime: i * 60_000,
    open: close,
    high: close,
    low: close,
    close,
    volume: 1,
    closeTime: (i + 1) * 60_000 - 1,
  }));
}

test("smaSeries computes a simple moving average with NaN warm-up", () => {
  const out = smaSeries([1, 2, 3, 4, 5], 3);
  assert.ok(Number.isNaN(out[0]));
  assert.ok(Number.isNaN(out[1]));
  assert.equal(out[2], 2);
  assert.equal(out[3], 3);
  assert.equal(out[4], 4);
});

test("crossoverAt detects a bullish cross and returns null without one", () => {
  // Falling prices then a sharp recovery: fast MA crosses above slow MA.
  const closes = [10, 9, 8, 7, 6, 5, 4, 3, 12, 14, 16];
  const candles = candlesFromCloses(closes);
  const signals = candles.map((_, i) => crossoverAt(candles, i, 2, 4));
  assert.ok(signals.includes("BUY"), "expected a BUY crossover in the recovery");
  assert.equal(crossoverAt(candles, 1, 2, 4), null, "no signal before enough candles exist");
});
