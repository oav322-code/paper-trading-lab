import type { Candle } from "../core/types.js";
import {
  smaSeries, emaSeries, rsiSeries, stddevSeries, macdSeries, donchianSeries, dailyVwapSeries,
} from "./indicators.js";
import { atrSeries, classifyRegime, modifierStrength } from "./modifiers.js";
import {
  clamp01, type StrategyModule, type StrategyContext, type StrategyParams, type StructuredSignal, type StrategyAction,
} from "./framework.js";

/**
 * The seven SIGNAL strategy modules — each pure, param-driven, and built on the
 * shared indicator library (reused, not reimplemented). Each returns a
 * per-candle desired-position series (no look-ahead) plus a structured signal
 * for the latest closed candle. None can place an order.
 */

/** Action implied by the newest position vs the prior one (event, not stance). */
function actionFromSeries(series: number[]): StrategyAction {
  const n = series.length;
  if (n < 2) return "HOLD";
  const cur = series[n - 1], prev = series[n - 2];
  if (cur === prev) return "HOLD";
  return cur === 1 ? "BUY" : cur === -1 ? "SELL" : "HOLD";
}

const STRATEGY_VERSION = "1.0.0";

/** Warmup = the largest period-like parameter (+2). Below it a strategy SKIPs. */
function warmupFor(p: StrategyParams): number {
  const periods = Object.values(p).filter((v) => v > 1);
  return (periods.length ? Math.max(...periods) : 2) + 2;
}

function build(
  id: string,
  label: string,
  description: string,
  defaultParams: StrategyParams,
  positions: (candles: Candle[], p: StrategyParams) => number[],
  strengthAt: (candles: Candle[], p: StrategyParams, i: number) => number,
  reasonAt: (candles: Candle[], p: StrategyParams, i: number, action: StrategyAction) => string,
  stopMult = 2,
): StrategyModule {
  return {
    id, version: STRATEGY_VERSION, label, description, kind: "signal", defaultParams,
    series: (candles, params) => positions(candles, { ...defaultParams, ...params }),
    evaluate: (candles, ctx: StrategyContext, params): StructuredSignal => {
      const p = { ...defaultParams, ...params };
      const i = candles.length - 1;
      const base = {
        strategyId: id, strategyVersion: STRATEGY_VERSION, symbol: ctx.symbol, assetType: ctx.assetType,
        timeframe: ctx.timeframe, timestamp: candles[i]?.closeTime ?? 0, parameters: p, researchOnly: true,
        regime: classifyRegime(candles, p),
      };
      // Insufficient warmup ⇒ SKIP (no opinion), never a fabricated HOLD/BUY/SELL.
      if (candles.length < warmupFor(p)) {
        return { ...base, action: "SKIP", reason: `insufficient data (need ≥ ${warmupFor(p)} candles)`, strength: 0, stopDistance: null };
      }
      const series = positions(candles, p);
      const action = actionFromSeries(series);
      const atr = atrSeries(candles, 14)[i];
      const strength = clamp01(strengthAt(candles, p, i) * (0.5 + 0.5 * modifierStrength(candles, p)));
      return {
        ...base,
        action,
        reason: reasonAt(candles, p, i, action),
        strength,
        stopDistance: action === "HOLD" || action === "SKIP" || Number.isNaN(atr) ? null : stopMult * atr,
      };
    },
  };
}

// 1. SMA/EMA crossover (param-driven: useEma toggles the average type)
const smaEmaCross = build(
  "sma-ema-cross", "SMA/EMA Crossover", "Long when the fast average is above the slow average, flat/short below.",
  { fast: 9, slow: 21, useEma: 0 },
  (c, p) => {
    const closes = c.map((x) => x.close);
    const f = p.useEma ? emaSeries(closes, p.fast) : smaSeries(closes, p.fast);
    const s = p.useEma ? emaSeries(closes, p.slow) : smaSeries(closes, p.slow);
    return closes.map((_, i) => (Number.isNaN(s[i]) ? 0 : f[i] > s[i] ? 1 : f[i] < s[i] ? -1 : 0));
  },
  (c, p, i) => {
    const closes = c.map((x) => x.close);
    const f = (p.useEma ? emaSeries(closes, p.fast) : smaSeries(closes, p.fast))[i];
    const s = (p.useEma ? emaSeries(closes, p.slow) : smaSeries(closes, p.slow))[i];
    return s > 0 ? clamp01(Math.abs(f - s) / s / 0.01) : 0;
  },
  (c, p, i, a) => `${p.useEma ? "EMA" : "SMA"} ${p.fast}/${p.slow} crossover → ${a} at ${c[i]?.close}`,
);

// 2. RSI mean reversion
const rsiReversion = build(
  "rsi-reversion", "RSI Mean Reversion", "Buy oversold RSI, sell overbought — reverts toward the mean.",
  { period: 14, buyBelow: 30, exitAbove: 55, sellAbove: 70, coverBelow: 45 },
  (c, p) => {
    const rsi = rsiSeries(c.map((x) => x.close), p.period);
    let pos = 0;
    return rsi.map((r) => {
      if (Number.isNaN(r)) return 0;
      if (pos === 0) { if (r < p.buyBelow) pos = 1; else if (r > p.sellAbove) pos = -1; }
      else if (pos === 1 && r > p.exitAbove) pos = 0;
      else if (pos === -1 && r < p.coverBelow) pos = 0;
      return pos;
    });
  },
  (c, p, i) => { const r = rsiSeries(c.map((x) => x.close), p.period)[i]; return Number.isNaN(r) ? 0 : clamp01(Math.abs(50 - r) / 50); },
  (c, p, i, a) => `RSI(${p.period})=${rsiSeries(c.map((x) => x.close), p.period)[i]?.toFixed(1)} → ${a}`,
);

// 3. MACD momentum
const macdMomentum = build(
  "macd-momentum", "MACD Momentum", "Long when MACD is above its signal line, short below.",
  { fast: 12, slow: 26, signal: 9 },
  (c, p) => {
    const { macd, signal } = macdSeries(c.map((x) => x.close), p.fast, p.slow, p.signal);
    return macd.map((m, i) => (Number.isNaN(signal[i]) ? 0 : m > signal[i] ? 1 : m < signal[i] ? -1 : 0));
  },
  (c, p, i) => {
    const { macd, signal } = macdSeries(c.map((x) => x.close), p.fast, p.slow, p.signal);
    const price = c[i]?.close ?? 1;
    return Number.isNaN(signal[i]) ? 0 : clamp01(Math.abs(macd[i] - signal[i]) / price / 0.005);
  },
  (_c, _p, _i, a) => `MACD vs signal → ${a}`,
);

// 4. Breakout (Donchian channel)
const breakout = build(
  "breakout", "Donchian Breakout", "Long on a break above the prior-N high, short below the prior-N low; exit on the opposite shorter channel.",
  { entryN: 20, exitN: 10 },
  (c, p) => {
    const { upper: hiE, lower: loE } = donchianSeries(c, p.entryN);
    const { upper: hiX, lower: loX } = donchianSeries(c, p.exitN);
    let pos = 0;
    return c.map((k, i) => {
      if (Number.isNaN(hiE[i])) return 0;
      if (pos === 0) { if (k.close > hiE[i]) pos = 1; else if (k.close < loE[i]) pos = -1; }
      else if (pos === 1 && k.close < loX[i]) pos = 0;
      else if (pos === -1 && k.close > hiX[i]) pos = 0;
      return pos;
    });
  },
  (c, p, i) => {
    const { upper, lower } = donchianSeries(c, p.entryN);
    const atr = atrSeries(c, 14)[i];
    if (Number.isNaN(upper[i]) || Number.isNaN(atr) || atr === 0) return 0;
    const dist = Math.max(c[i].close - upper[i], lower[i] - c[i].close, 0);
    return clamp01(dist / atr);
  },
  (c, p, i, a) => `Donchian(${p.entryN}) breakout → ${a} at ${c[i]?.close}`,
  2.5,
);

// 5. VWAP trend/reversion
const vwapTrend = build(
  "vwap-trend", "VWAP Trend/Reversion", "Long above daily-anchored VWAP by a band, short below, flat inside.",
  { bandPct: 0.001 },
  (c, p) => {
    const vwap = dailyVwapSeries(c);
    let pos = 0;
    return c.map((k, i) => {
      const v = vwap[i];
      if (k.close > v * (1 + p.bandPct)) pos = 1;
      else if (k.close < v * (1 - p.bandPct)) pos = -1;
      else if ((pos === 1 && k.close < v) || (pos === -1 && k.close > v)) pos = 0;
      return pos;
    });
  },
  (c, p, i) => { const v = dailyVwapSeries(c)[i]; return v > 0 ? clamp01(Math.abs(c[i].close - v) / v / (p.bandPct * 4)) : 0; },
  (_c, _p, _i, a) => `Price vs daily VWAP → ${a}`,
);

// 6. Bollinger Band mean reversion
const bollingerReversion = build(
  "bollinger-reversion", "Bollinger Mean Reversion", "Buy a close below the lower band, exit at the middle; mirror for shorts.",
  { period: 20, mult: 2 },
  (c, p) => {
    const closes = c.map((x) => x.close);
    const mid = smaSeries(closes, p.period);
    const sd = stddevSeries(closes, p.period);
    let pos = 0;
    return closes.map((px, i) => {
      if (Number.isNaN(mid[i])) return 0;
      const upper = mid[i] + p.mult * sd[i], lower = mid[i] - p.mult * sd[i];
      if (pos === 0) { if (px < lower) pos = 1; else if (px > upper) pos = -1; }
      else if (pos === 1 && px >= mid[i]) pos = 0;
      else if (pos === -1 && px <= mid[i]) pos = 0;
      return pos;
    });
  },
  (c, p, i) => {
    const closes = c.map((x) => x.close);
    const mid = smaSeries(closes, p.period)[i], sd = stddevSeries(closes, p.period)[i];
    return Number.isNaN(mid) || sd === 0 ? 0 : clamp01(Math.abs(closes[i] - mid) / (p.mult * sd));
  },
  (_c, p, _i, a) => `Bollinger(${p.period},${p.mult}) reversion → ${a}`,
);

// 7. Trend-following (price vs a rising/falling long EMA)
const trendFollowing = build(
  "trend-following", "Trend Following", "Long when price holds above a rising long EMA, short below a falling one.",
  { ema: 50, slopeLookback: 10 },
  (c, p) => {
    const closes = c.map((x) => x.close);
    const ema = emaSeries(closes, p.ema);
    return closes.map((px, i) => {
      if (Number.isNaN(ema[i]) || i < p.slopeLookback) return 0;
      const rising = ema[i] > ema[i - p.slopeLookback];
      if (px > ema[i] && rising) return 1;
      if (px < ema[i] && !rising) return -1;
      return 0;
    });
  },
  (c, p, i) => {
    const ema = emaSeries(c.map((x) => x.close), p.ema);
    if (i < p.slopeLookback || Number.isNaN(ema[i]) || ema[i - p.slopeLookback] <= 0) return 0;
    return clamp01(Math.abs(ema[i] - ema[i - p.slopeLookback]) / ema[i - p.slopeLookback] / 0.02);
  },
  (_c, p, _i, a) => `Price vs ${p.ema}-EMA trend → ${a}`,
  2.5,
);

// 8. Opening-range breakout (ported from the legacy catalog — the one strategy
//    unique to catalog.ts, preserved here so consolidation loses nothing).
const holdForward = (positions: number[]): number[] => {
  let last = 0;
  return positions.map((p) => { if (p === 1 || p === -1 || p === 0) last = p; return last; });
};
const openingRangeBreakout = build(
  "opening-range-breakout", "Opening-Range Breakout",
  "The first part of each UTC day sets a range; long on a break above, short below, flat at day end.",
  { rangeHours: 1 },
  (c, p) => {
    const positions: number[] = [];
    let day = -1, hi = -Infinity, lo = Infinity, rc = 0, pos = 0;
    const intervalMs = c.length > 1 ? c[1].openTime - c[0].openTime : 3_600_000;
    const perRange = Math.max(1, Math.round((p.rangeHours * 3_600_000) / intervalMs));
    for (const k of c) {
      const d = Math.floor(k.openTime / 86_400_000);
      if (d !== day) { day = d; hi = -Infinity; lo = Infinity; rc = 0; pos = 0; }
      if (rc < perRange) { hi = Math.max(hi, k.high); lo = Math.min(lo, k.low); rc++; positions.push(0); continue; }
      if (pos === 0) { if (k.close > hi) pos = 1; else if (k.close < lo) pos = -1; }
      else if (pos === 1 && k.close < lo) pos = -1;
      else if (pos === -1 && k.close > hi) pos = 1;
      positions.push(pos);
    }
    return holdForward(positions);
  },
  (c, _p, i) => { const atr = atrSeries(c, 14)[i]; return Number.isNaN(atr) || atr === 0 ? 0 : 0.5; },
  (_c, _p, _i, a) => `Opening-range breakout → ${a}`,
  2.5,
);

export const signalModules: StrategyModule[] = [
  smaEmaCross, rsiReversion, macdMomentum, breakout, vwapTrend, bollingerReversion, trendFollowing, openingRangeBreakout,
];
