import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../src/core/types.js";
import { intervalToMs, validateCandles } from "../src/marketdata/validate.js";

const M5 = 300_000;

/** A contiguous, healthy 5m series ending `endOffsetMs` before `now`. */
function healthySeries(count: number, now: number, endOffsetMs = 0): Candle[] {
  const lastClose = now - endOffsetMs;
  const candles: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const closeTime = lastClose - (count - 1 - i) * M5;
    const openTime = closeTime - M5 + 1;
    const price = 100 + i;
    candles.push({ openTime, open: price, high: price + 1, low: price - 1, close: price, volume: 10, closeTime });
  }
  return candles;
}

const NOW = 1_800_000_000_000;
const OPTS = { minCandles: 10, now: NOW };

test("intervalToMs parses supported intervals and rejects junk", () => {
  assert.equal(intervalToMs("5m"), 300_000);
  assert.equal(intervalToMs("1h"), 3_600_000);
  assert.equal(intervalToMs("1d"), 86_400_000);
  assert.throws(() => intervalToMs("5x"));
});

test("a healthy contiguous series is valid", () => {
  const result = validateCandles(healthySeries(20, NOW), "5m", OPTS);
  assert.deepEqual(result, { valid: true, problems: [] });
});

test("empty data is rejected", () => {
  assert.equal(validateCandles([], "5m", OPTS).valid, false);
});

test("too few candles are rejected", () => {
  const result = validateCandles(healthySeries(5, NOW), "5m", OPTS);
  assert.equal(result.valid, false);
  assert.match(result.problems.join(), /need at least 10/);
});

test("delayed data is rejected", () => {
  // Newest candle closed 30 minutes ago on a 5m interval (allowed: 2 intervals).
  const result = validateCandles(healthySeries(20, NOW, 30 * 60_000), "5m", OPTS);
  assert.equal(result.valid, false);
  assert.match(result.problems.join(), /delayed/);
});

test("a still-open final candle is not considered stale", () => {
  const candles = healthySeries(20, NOW);
  candles[candles.length - 1].closeTime = NOW + M5; // closes in the future
  assert.equal(validateCandles(candles, "5m", OPTS).valid, true);
});

test("NaN and non-positive prices are rejected", () => {
  const withNaN = healthySeries(20, NOW);
  withNaN[7].close = NaN;
  assert.equal(validateCandles(withNaN, "5m", OPTS).valid, false);

  const withZero = healthySeries(20, NOW);
  withZero[3].low = 0;
  assert.equal(validateCandles(withZero, "5m", OPTS).valid, false);
});

test("high below low is rejected", () => {
  const candles = healthySeries(20, NOW);
  candles[4].high = candles[4].low - 5;
  assert.equal(validateCandles(candles, "5m", OPTS).valid, false);
});

test("gaps (missing candles) are rejected", () => {
  const candles = healthySeries(20, NOW).filter((_, i) => i !== 10);
  const result = validateCandles(candles, "5m", OPTS);
  assert.equal(result.valid, false);
  assert.match(result.problems.join(), /missing candle/);
});

test("out-of-order candles are rejected", () => {
  const candles = healthySeries(20, NOW);
  [candles[5], candles[6]] = [candles[6], candles[5]];
  assert.equal(validateCandles(candles, "5m", OPTS).valid, false);
});
