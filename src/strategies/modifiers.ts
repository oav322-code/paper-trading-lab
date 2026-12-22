import type { Candle } from "../core/types.js";
import { smaSeries, stddevSeries } from "./indicators.js";
import { clamp01, type MarketRegime, type StrategyParams } from "./framework.js";
import type { AssetType } from "../config/watchlist.js";
import type { MarketSession } from "../marketdata/marketHours.js";

/**
 * Signal MODIFIERS — pure functions that gate or annotate signals. Their ONLY
 * outputs are ALLOW / WARN / SKIP. A modifier can never create a BUY or SELL,
 * increase signal strength or quantity, bypass risk, or submit an order — it can
 * only leave a signal alone or make the system MORE cautious.
 */

export type ModifierVerdict = "ALLOW" | "WARN" | "SKIP";
export interface ModifierResult {
  verdict: ModifierVerdict;
  detail: string;
}
/** Verdict → strength multiplier in (0,1]. A modifier can only reduce conviction. */
export function verdictWeight(v: ModifierVerdict): number {
  return v === "ALLOW" ? 1 : v === "WARN" ? 0.6 : 0.25;
}

/** Average True Range (Wilder). Aligned to input; NaN until seeded. */
export function atrSeries(candles: Candle[], period = 14): number[] {
  const out = new Array<number>(candles.length).fill(NaN);
  if (candles.length === 0) return out;
  let atr = NaN;
  let seed = 0;
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high, l = candles[i].low, pc = candles[i - 1].close;
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    if (i <= period) {
      seed += tr;
      if (i === period) { atr = seed / period; out[i] = atr; }
    } else {
      atr = (atr * (period - 1) + tr) / period;
      out[i] = atr;
    }
  }
  return out;
}

/** ATR as a fraction of price at the last candle (volatility %). */
export function atrPctAt(candles: Candle[], period = 14): number {
  const atr = atrSeries(candles, period);
  const i = candles.length - 1;
  const a = atr[i];
  const price = candles[i]?.close ?? 0;
  return Number.isNaN(a) || price <= 0 ? 0 : a / price;
}

/**
 * Market-regime classification (modifier). Uses SMA slope for direction and
 * ATR%/price for volatility. Pure and look-ahead-free.
 */
export function classifyRegime(candles: Candle[], params: StrategyParams = {}): MarketRegime {
  const period = params.regimePeriod ?? 50;
  const volHigh = params.volHighPct ?? 0.03; // 3% ATR ⇒ "volatile"
  if (candles.length < period + 2) return "unknown";
  const closes = candles.map((c) => c.close);
  const sma = smaSeries(closes, period);
  const i = closes.length - 1;
  if (Number.isNaN(sma[i]) || Number.isNaN(sma[i - period + 1 < 0 ? 0 : i - Math.min(period - 1, i)])) {
    // fall through with best-effort slope below
  }
  const back = Math.min(period - 1, i);
  const slopePct = sma[i - back] > 0 ? (sma[i] - sma[i - back]) / sma[i - back] : 0;
  const vol = atrPctAt(candles, 14);
  if (vol >= volHigh) return "volatile";
  const trendThresh = params.trendSlopePct ?? 0.01; // 1% move of the MA over the window
  if (slopePct > trendThresh) return "trending-up";
  if (slopePct < -trendThresh) return "trending-down";
  return "ranging";
}

/** Per-bar market regime (O(n)) for research attribution — same rule as classifyRegime. */
export function regimeSeries(candles: Candle[], params: StrategyParams = {}): MarketRegime[] {
  const period = params.regimePeriod ?? 50;
  const volHigh = params.volHighPct ?? 0.03;
  const trendThresh = params.trendSlopePct ?? 0.01;
  const closes = candles.map((c) => c.close);
  const sma = smaSeries(closes, period);
  const atr = atrSeries(candles, 14);
  return candles.map((c, i) => {
    if (i < period + 1 || Number.isNaN(sma[i])) return "unknown";
    const back = Math.min(period - 1, i);
    const slopePct = sma[i - back] > 0 ? (sma[i] - sma[i - back]) / sma[i - back] : 0;
    const vol = c.close > 0 && !Number.isNaN(atr[i]) ? atr[i] / c.close : 0;
    if (vol >= volHigh) return "volatile";
    if (slopePct > trendThresh) return "trending-up";
    if (slopePct < -trendThresh) return "trending-down";
    return "ranging";
  });
}

/** Volatility filter: ALLOW inside a sane ATR% band, WARN just outside, SKIP far outside. */
export function volatilityFilter(candles: Candle[], params: StrategyParams = {}): ModifierResult & { atrPct: number } {
  const lo = params.minAtrPct ?? 0.0005;
  const hi = params.maxAtrPct ?? 0.06;
  const atrPct = atrPctAt(candles, params.atrPeriod ?? 14);
  const verdict: ModifierVerdict = atrPct >= lo && atrPct <= hi ? "ALLOW" : atrPct >= lo / 2 && atrPct <= hi * 1.5 ? "WARN" : "SKIP";
  return { verdict, atrPct, detail: `ATR ${(atrPct * 100).toFixed(2)}% → ${verdict} (band ${(lo * 100).toFixed(2)}–${(hi * 100).toFixed(1)}%)` };
}

/** Volume confirmation: ALLOW when volume ≥ its average, else WARN (never a hard SKIP). */
export function volumeConfirmation(candles: Candle[], params: StrategyParams = {}): ModifierResult & { ratio: number } {
  const period = params.volPeriod ?? 20;
  const mult = params.volMult ?? 1.0;
  if (candles.length < period + 1) return { verdict: "WARN", ratio: 0, detail: "insufficient volume history" };
  const vols = candles.map((c) => c.volume);
  const avg = smaSeries(vols, period);
  const i = vols.length - 1;
  const ratio = avg[i] > 0 ? vols[i] / avg[i] : 0;
  const verdict: ModifierVerdict = ratio >= mult ? "ALLOW" : "WARN";
  return { verdict, ratio, detail: `volume ${ratio.toFixed(2)}× its ${period}-avg → ${verdict}` };
}

/** Liquidity/spread filter: ALLOW tight ranges, WARN wide, SKIP untradeably wide (illiquid). */
export function liquiditySpreadFilter(candles: Candle[], params: StrategyParams = {}): ModifierResult & { spreadPct: number } {
  const period = params.spreadPeriod ?? 20;
  const warnPct = params.spreadWarnPct ?? 0.02;  // 2% avg candle range
  const skipPct = params.spreadSkipPct ?? 0.06;  // 6% avg candle range
  const n = Math.min(period, candles.length);
  if (n === 0) return { verdict: "SKIP", spreadPct: 0, detail: "no candles — fail closed" };
  const recent = candles.slice(-n);
  const spreadPct = recent.reduce((a, c) => a + (c.close > 0 ? (c.high - c.low) / c.close : 0), 0) / n;
  const verdict: ModifierVerdict = spreadPct >= skipPct ? "SKIP" : spreadPct >= warnPct ? "WARN" : "ALLOW";
  return { verdict, spreadPct, detail: `avg range ${(spreadPct * 100).toFixed(2)}% → ${verdict}` };
}

/** Session filter: crypto always ALLOW; equities ALLOW only when open; unknown SKIPs (fail closed). */
export function sessionFilter(assetType: AssetType, session: MarketSession): ModifierResult {
  if (assetType === "crypto") return { verdict: "ALLOW", detail: "crypto trades 24/7" };
  if (assetType === "unknown") return { verdict: "SKIP", detail: "unknown asset type — fail closed" };
  if (session === "open") return { verdict: "ALLOW", detail: "regular US session open" };
  if (session === "closed") return { verdict: "SKIP", detail: "US market closed — non-executable" };
  return { verdict: "SKIP", detail: "session unknown — fail closed" };
}

/** Combined modifier strength multiplier in (0,1]: modifiers can only REDUCE conviction. */
export function modifierStrength(candles: Candle[], params: StrategyParams = {}): number {
  const v = volatilityFilter(candles, params);
  const vol = volumeConfirmation(candles, params);
  const liq = liquiditySpreadFilter(candles, params);
  return clamp01(verdictWeight(v.verdict) * 0.4 + verdictWeight(vol.verdict) * 0.3 + verdictWeight(liq.verdict) * 0.3);
}
