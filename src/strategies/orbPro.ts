import type { Candle } from "../core/types.js";
import { toEt } from "./esOpeningRange.js";
import { rsiSeries, macdSeries, smaSeries, stddevSeries } from "./indicators.js";

/**
 * ORB Pro — faithful port of the described 09:30–09:45 ET Opening-Range
 * Breakout (research only). One trade per day: the FIRST 5-min close beyond the
 * range high/low inside the validity window (default to 11:00 ET). Stops: ATR /
 * Candle / Midline. Take-profit by R:R. Optional breakeven. No look-ahead;
 * intrabar stop/target ties resolve worst-case (stop first).
 *
 * Instrument-agnostic: results are expressed in R multiples, so it works on any
 * proxy (SPY/QQQ/GLD standing in for ES/NQ/GC) without contract specifics.
 */

const OPEN_MIN = 9 * 60 + 30; // 09:30

export type StopType = "atr" | "candle" | "midline";
export type Direction = "long" | "short";
export type ExitReason = "target" | "stop" | "time";

export interface OrbProParams {
  rangeMinutes: number; // opening-range length (15 → 09:30–09:45)
  validEndMin: number; // entries allowed until this ET minute (660 → 11:00)
  flatMin: number; // force flat at/after this ET minute (955 → 15:55)
  sessionEndMin: number; // RTH end (960 → 16:00)
  stopType: StopType;
  atrLen: number;
  atrMult: number;
  candleN: number;
  rr: number; // take-profit as R multiple
  useBE: boolean;
  beR: number; // move stop to breakeven once price reaches this R
  allowLong: boolean;
  allowShort: boolean;
  slippageBps: number; // per fill, basis points of price
  /** Trend filter: only long above / short below this EMA. 0 disables. */
  trendEmaLen: number;
  /** Skip the day unless OR height is within [min,max] as % of price. 0 = off. */
  orMinPct: number;
  orMaxPct: number;
  /** Require close to clear the range edge by this × ATR (momentum). 0 = off. */
  breakoutBufferAtr: number;
  /** Require breakout bar to close in the top/bottom fraction of its range. 0 = off. */
  strongClosePct: number;
  /** VWAP confluence: only long above / short below session-anchored VWAP. */
  useVwap: boolean;
  /** RSI momentum confluence (long RSI>50 / short RSI<50). 0 = off. */
  rsiFilterLen: number;
  /** MACD confluence (long macd>signal / short macd<signal), 12/26/9. */
  macdFilter: boolean;
  /** Bollinger confluence: "off" | "mid" (vs basis) | "band" (breakout of band). */
  bbFilterMode: "off" | "mid" | "band";
  bbLen: number;
  bbMult: number;
}

export const DEFAULT_ORBPRO: OrbProParams = {
  rangeMinutes: 15,
  validEndMin: 11 * 60, // 11:00
  flatMin: 15 * 60 + 55, // 15:55
  sessionEndMin: 16 * 60, // 16:00
  stopType: "atr",
  atrLen: 14,
  atrMult: 1.5,
  candleN: 2,
  rr: 2.0,
  useBE: true,
  beR: 1.0,
  allowLong: true,
  allowShort: true,
  slippageBps: 1.0,
  trendEmaLen: 0,
  orMinPct: 0,
  orMaxPct: 0,
  breakoutBufferAtr: 0,
  strongClosePct: 0,
  useVwap: false,
  rsiFilterLen: 0,
  macdFilter: false,
  bbFilterMode: "off",
  bbLen: 20,
  bbMult: 2,
};

export interface OrbProTrade {
  day: string;
  direction: Direction;
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  exitReason: ExitReason;
  stop: number;
  target: number;
  /** Realized R multiple, net of slippage. */
  r: number;
}

/** Wilder's ATR over the full (sorted) series. */
function wilderAtr(bars: Candle[], len: number): number[] {
  const atr = new Array(bars.length).fill(NaN);
  if (bars.length === 0) return atr;
  let prevClose = bars[0].close;
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
    if (i < len) {
      sum += tr;
      atr[i] = sum / (i + 1); // simple average until seeded
      if (i === len - 1) atr[i] = sum / len;
    } else {
      atr[i] = (atr[i - 1] * (len - 1) + tr) / len;
    }
    prevClose = b.close;
  }
  return atr;
}

/** EMA of close over the full (sorted) series. */
function emaSeries(bars: Candle[], len: number): number[] {
  const out = new Array(bars.length).fill(NaN);
  if (bars.length === 0) return out;
  const k = 2 / (len + 1);
  let e = bars[0].close;
  out[0] = e;
  for (let i = 1; i < bars.length; i++) {
    e = bars[i].close * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

/**
 * Run ORB Pro over a sorted bar series. Returns one trade per qualifying day.
 * `globalIndex` maps each day's bars back to the continuous series so ATR and
 * candle-lookback stops use real prior context.
 */
export function runOrbPro(bars: Candle[], params: OrbProParams = DEFAULT_ORBPRO): OrbProTrade[] {
  const sorted = [...bars].sort((a, b) => a.openTime - b.openTime);
  const atr = wilderAtr(sorted, params.atrLen);
  const ema = params.trendEmaLen > 0 ? emaSeries(sorted, params.trendEmaLen) : null;
  const rangeEndMin = OPEN_MIN + params.rangeMinutes;
  const slip = params.slippageBps / 10000;

  // Confluence indicator series over the continuous close stream.
  const closes = sorted.map((b) => b.close);
  const rsi = params.rsiFilterLen > 0 ? rsiSeries(closes, params.rsiFilterLen) : null;
  const macd = params.macdFilter ? macdSeries(closes, 12, 26, 9) : null;
  let bbBasis: number[] | null = null;
  let bbUp: number[] | null = null;
  let bbLo: number[] | null = null;
  if (params.bbFilterMode !== "off") {
    bbBasis = smaSeries(closes, params.bbLen);
    const sd = stddevSeries(closes, params.bbLen);
    bbUp = bbBasis.map((m, i) => m + params.bbMult * sd[i]);
    bbLo = bbBasis.map((m, i) => m - params.bbMult * sd[i]);
  }

  // Group global indices by ET day, RTH only.
  const byDay = new Map<string, number[]>();
  for (let i = 0; i < sorted.length; i++) {
    const et = toEt(sorted[i].openTime);
    if (et.minutes < OPEN_MIN || et.minutes >= params.sessionEndMin) continue;
    if (!byDay.has(et.day)) byDay.set(et.day, []);
    byDay.get(et.day)!.push(i);
  }

  const trades: OrbProTrade[] = [];
  for (const day of [...byDay.keys()].sort()) {
    const idx = byDay.get(day)!;
    const min = (i: number) => toEt(sorted[i].openTime).minutes;

    // Opening range = first `rangeMinutes` of the session.
    const rangeIdx = idx.filter((i) => min(i) >= OPEN_MIN && min(i) < rangeEndMin);
    if (rangeIdx.length === 0) continue;
    const orbH = Math.max(...rangeIdx.map((i) => sorted[i].high));
    const orbL = Math.min(...rangeIdx.map((i) => sorted[i].low));
    const mid = (orbH + orbL) / 2;

    // OR-size filter (height as % of price).
    const orPct = ((orbH - orbL) / mid) * 100;
    if (params.orMinPct > 0 && orPct < params.orMinPct) continue;
    if (params.orMaxPct > 0 && orPct > params.orMaxPct) continue;

    // Session-anchored VWAP for the day (resets at the RTH open).
    const vwapAt = new Map<number, number>();
    if (params.useVwap) {
      let cumPV = 0;
      let cumV = 0;
      for (const i of idx) {
        const b = sorted[i];
        const tp = (b.high + b.low + b.close) / 3;
        cumPV += tp * b.volume;
        cumV += b.volume;
        vwapAt.set(i, cumV > 0 ? cumPV / cumV : b.close);
      }
    }

    // First close beyond the range within [rangeEnd, validEnd), passing the trend filter.
    let entryPos = -1;
    let direction: Direction | null = null;
    for (const i of idx) {
      const m = min(i);
      if (m < rangeEndMin || m >= params.validEndMin) continue;
      const b = sorted[i];
      const c = b.close;
      const trendUp = ema === null || c > ema[i];
      const trendDn = ema === null || c < ema[i];
      const buf = params.breakoutBufferAtr * (atr[i] || 0);
      // Where the close sits within the breakout bar's own range (momentum).
      const rng = b.high - b.low;
      const closePos = rng > 0 ? (c - b.low) / rng : 0.5;
      const strongUp = params.strongClosePct === 0 || closePos >= params.strongClosePct;
      const strongDn = params.strongClosePct === 0 || closePos <= 1 - params.strongClosePct;
      const vw = params.useVwap ? vwapAt.get(i)! : 0;
      const vwapUp = !params.useVwap || c > vw;
      const vwapDn = !params.useVwap || c < vw;
      const rsiUp = rsi === null || rsi[i] > 50;
      const rsiDn = rsi === null || rsi[i] < 50;
      const macdUp = macd === null || macd.macd[i] > macd.signal[i];
      const macdDn = macd === null || macd.macd[i] < macd.signal[i];
      const bbUpOk =
        params.bbFilterMode === "off" ? true : params.bbFilterMode === "mid" ? c > bbBasis![i] : c > bbUp![i];
      const bbDnOk =
        params.bbFilterMode === "off" ? true : params.bbFilterMode === "mid" ? c < bbBasis![i] : c < bbLo![i];
      if (params.allowLong && c > orbH + buf && trendUp && strongUp && vwapUp && rsiUp && macdUp && bbUpOk) {
        entryPos = i;
        direction = "long";
        break;
      }
      if (params.allowShort && c < orbL - buf && trendDn && strongDn && vwapDn && rsiDn && macdDn && bbDnOk) {
        entryPos = i;
        direction = "short";
        break;
      }
    }
    if (entryPos === -1 || direction === null) continue;

    const entryRaw = sorted[entryPos].close;
    const entryPrice = direction === "long" ? entryRaw * (1 + slip) : entryRaw * (1 - slip);

    // Stop selection.
    let stop: number;
    if (params.stopType === "atr") {
      const a = atr[entryPos];
      stop = direction === "long" ? entryRaw - a * params.atrMult : entryRaw + a * params.atrMult;
    } else if (params.stopType === "candle") {
      const from = Math.max(0, entryPos - params.candleN);
      const slice = sorted.slice(from, entryPos + 1);
      stop = direction === "long" ? Math.min(...slice.map((b) => b.low)) : Math.max(...slice.map((b) => b.high));
    } else {
      stop = mid;
    }

    const risk = Math.abs(entryPrice - stop);
    if (!(risk > 0)) continue;
    const target = direction === "long" ? entryPrice + params.rr * risk : entryPrice - params.rr * risk;

    // Walk forward for stop / target / breakeven / time exit.
    const dayEnd = idx[idx.length - 1];
    let curStop = stop;
    let exitPrice = entryRaw;
    let exitTime = sorted[entryPos].openTime;
    let exitReason: ExitReason = "time";
    let resolved = false;
    let beMoved = false;

    for (let i = entryPos + 1; i <= dayEnd; i++) {
      const b = sorted[i];
      const m = min(i);
      if (m >= params.flatMin) {
        exitPrice = direction === "long" ? b.open * (1 - slip) : b.open * (1 + slip);
        exitTime = b.openTime;
        exitReason = "time";
        resolved = true;
        break;
      }
      // Breakeven ratchet.
      if (params.useBE && !beMoved) {
        if (direction === "long" && b.high >= entryPrice + params.beR * risk) {
          curStop = Math.max(curStop, entryPrice);
          beMoved = true;
        } else if (direction === "short" && b.low <= entryPrice - params.beR * risk) {
          curStop = Math.min(curStop, entryPrice);
          beMoved = true;
        }
      }
      const hitStop = direction === "long" ? b.low <= curStop : b.high >= curStop;
      const hitTarget = direction === "long" ? b.high >= target : b.low <= target;
      if (hitStop) {
        // Worst-case: stop resolves before target on the same bar.
        exitPrice = direction === "long" ? curStop * (1 - slip) : curStop * (1 + slip);
        exitTime = b.openTime;
        exitReason = "stop";
        resolved = true;
        break;
      }
      if (hitTarget) {
        exitPrice = target; // limit fill, no adverse slippage
        exitTime = b.openTime;
        exitReason = "target";
        resolved = true;
        break;
      }
    }
    if (!resolved) {
      const b = sorted[dayEnd];
      exitPrice = direction === "long" ? b.close * (1 - slip) : b.close * (1 + slip);
      exitTime = b.openTime;
      exitReason = "time";
    }

    const move = direction === "long" ? exitPrice - entryPrice : entryPrice - exitPrice;
    trades.push({
      day,
      direction,
      entryTime: sorted[entryPos].openTime,
      entryPrice,
      exitTime,
      exitPrice,
      exitReason,
      stop,
      target,
      r: move / risk,
    });
  }
  return trades;
}
