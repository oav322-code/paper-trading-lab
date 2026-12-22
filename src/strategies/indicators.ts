import type { Candle } from "../core/types.js";

/** All indicators return arrays aligned to the input; NaN until enough data exists. */

export function smaSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function emaSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  const k = 2 / (period + 1);
  let ema = NaN;
  let seedSum = 0;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) { seedSum += values[i]; continue; }
    if (i === period - 1) { ema = (seedSum + values[i]) / period; }
    else ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

/** Wilder's RSI. */
export function rsiSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);
    if (i <= period) {
      avgGain += gain / period;
      avgLoss += loss / period;
      if (i === period) out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  return out;
}

export function stddevSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  for (let i = period - 1; i < values.length; i++) {
    let mean = 0;
    for (let j = i - period + 1; j <= i; j++) mean += values[j];
    mean /= period;
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) variance += (values[j] - mean) ** 2;
    out[i] = Math.sqrt(variance / period);
  }
  return out;
}

export function macdSeries(values: number[], fast: number, slow: number, signal: number): {
  macd: number[];
  signal: number[];
} {
  const emaFast = emaSeries(values, fast);
  const emaSlow = emaSeries(values, slow);
  const macd = values.map((_, i) => emaFast[i] - emaSlow[i]);
  // Signal line: EMA of macd, seeded once macd is valid.
  const firstValid = macd.findIndex((v) => !Number.isNaN(v));
  const valid = macd.slice(firstValid);
  const sig = emaSeries(valid, signal);
  const signalOut = new Array<number>(values.length).fill(NaN);
  for (let i = 0; i < sig.length; i++) signalOut[firstValid + i] = sig[i];
  return { macd, signal: signalOut };
}

/** Highest high / lowest low of the PREVIOUS `period` candles (excludes current). */
export function donchianSeries(candles: Candle[], period: number): { upper: number[]; lower: number[] } {
  const upper = new Array<number>(candles.length).fill(NaN);
  const lower = new Array<number>(candles.length).fill(NaN);
  for (let i = period; i < candles.length; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - period; j < i; j++) {
      hi = Math.max(hi, candles[j].high);
      lo = Math.min(lo, candles[j].low);
    }
    upper[i] = hi;
    lower[i] = lo;
  }
  return { upper, lower };
}

/** VWAP anchored to the start of each UTC day. */
export function dailyVwapSeries(candles: Candle[]): number[] {
  const out = new Array<number>(candles.length).fill(NaN);
  let cumPV = 0;
  let cumV = 0;
  let currentDay = -1;
  for (let i = 0; i < candles.length; i++) {
    const day = Math.floor(candles[i].openTime / 86_400_000);
    if (day !== currentDay) { currentDay = day; cumPV = 0; cumV = 0; }
    const typical = (candles[i].high + candles[i].low + candles[i].close) / 3;
    cumPV += typical * candles[i].volume;
    cumV += candles[i].volume;
    out[i] = cumV > 0 ? cumPV / cumV : candles[i].close;
  }
  return out;
}
