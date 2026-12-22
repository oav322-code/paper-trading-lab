import type { Candle } from "../core/types.js";

/**
 * SESSION-AWARE Opening-Range Breakout for ES futures — RESEARCH / PAPER ONLY.
 *
 * This is a self-contained ORB engine, deliberately NOT built on the pure
 * per-candle StrategyModule framework (which has no wall-clock or timezone
 * notion). An equities-session ORB is fundamentally a clock-driven idea:
 *
 *   1. The New York cash open is 09:30 America/New_York. The OPENING RANGE is
 *      the high/low of the first `rangeMinutes` (default 30 → six 5-min bars,
 *      09:30–10:00 ET). DST is handled via Intl in America/New_York.
 *   2. After the range is set, the FIRST 5-min bar that CLOSES beyond it arms a
 *      trade: close above OR-high ⇒ long, close below OR-low ⇒ short. Close-
 *      based (not intrabar touch) to cut whipsaw. One breakout per day.
 *   3. Stop = opposite edge of the opening range. Target = entry ± targetR × R,
 *      where R = |entry − stop| (points). Flat by `timeExit` ET if neither hits.
 *   4. Range-width filters skip days whose OR is too tight or too wide.
 *
 * No look-ahead: the range only uses 09:30–10:00 bars; entries/exits are decided
 * bar-by-bar in time order using only that bar and earlier. Intrabar stop/target
 * ambiguity is resolved WORST-CASE (stop assumed hit first) so results are never
 * flattered. Nothing here places an order — the backtester consumes trades for
 * analysis only.
 *
 * Contract math is ES-specific: $50 / point, 0.25 tick = $12.50.
 */

// ── ES contract constants ────────────────────────────────────────────────────
export const ES_POINT_VALUE = 50; // USD per 1.00 index point per contract
export const ES_TICK = 0.25; // minimum price increment (points)
export const ES_TICK_VALUE = ES_POINT_VALUE * ES_TICK; // $12.50 per tick

// ── ET session landmarks (minutes since ET midnight) ──────────────────────────
const OPEN_MIN = 9 * 60 + 30; // 09:30 → 570
const CLOSE_MIN = 16 * 60; // 16:00 → 960

export interface OrbParams {
  /** Length of the opening range in minutes from 09:30 ET. */
  rangeMinutes: number;
  /** Target as a multiple of the measured risk R (R = OR height). */
  targetR: number;
  /** Skip the day if the OR height (points) is below this. */
  minRangePts: number;
  /** Skip the day if the OR height (points) is above this. */
  maxRangePts: number;
  /** Force flat at/after this ET time (minutes since midnight). */
  timeExitMin: number;
  /** Slippage applied to every fill, in ticks (entry and exit each pay it). */
  slippageTicks: number;
  /** Commission per contract per round turn, USD. */
  commissionPerRT: number;
  /** Number of contracts per trade. */
  contracts: number;
  /**
   * Intrabar resolution when a bar spans both stop and target.
   * "stop-first" (default) is conservative; "target-first" is optimistic.
   */
  ambiguousBar: "stop-first" | "target-first";
}

export const DEFAULT_ORB_PARAMS: OrbParams = {
  rangeMinutes: 30,
  targetR: 1.0,
  minRangePts: 2,
  maxRangePts: 40,
  timeExitMin: 15 * 60 + 55, // 15:55 ET
  slippageTicks: 1,
  commissionPerRT: 4.0, // ~ retail round-turn on one ES contract
  contracts: 1,
  ambiguousBar: "stop-first",
};

export type ExitReason = "target" | "stop" | "time" | "session-end";
export type Direction = "long" | "short";

export interface OrbTrade {
  /** ET calendar day, YYYY-MM-DD. */
  day: string;
  direction: Direction;
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  exitReason: ExitReason;
  stop: number;
  target: number;
  rangeHigh: number;
  rangeLow: number;
  rangePts: number;
  /** Signed price move, points (already includes slippage in the fills). */
  points: number;
  /** Realized R multiple. */
  r: number;
  /** Net P&L in USD after slippage + commission, across all contracts. */
  netUsd: number;
}

/** Per-day outcome, including days that formed a range but never traded. */
export interface OrbDay {
  day: string;
  rangeHigh: number;
  rangeLow: number;
  rangePts: number;
  /** null when the day was skipped or never triggered. */
  trade: OrbTrade | null;
  status: "traded" | "no-breakout" | "range-too-tight" | "range-too-wide" | "incomplete-range";
}

// ── ET wall-clock helpers (DST-correct via Intl) ──────────────────────────────

const ET_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export interface EtStamp {
  /** YYYY-MM-DD in ET. */
  day: string;
  /** Minutes since ET midnight. */
  minutes: number;
}

/** Convert an epoch-ms instant to its ET calendar day + minute-of-day. */
export function toEt(ms: number): EtStamp {
  const parts: Record<string, string> = {};
  for (const p of ET_FMT.formatToParts(new Date(ms))) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  let hour = parseInt(parts.hour, 10);
  if (hour === 24) hour = 0; // en-US hour12:false renders midnight as "24"
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: hour * 60 + parseInt(parts.minute, 10),
  };
}

// ── Core engine ───────────────────────────────────────────────────────────────

/** Group bars into ET regular-session (09:30–16:00) days, in time order. */
export function groupByEtSession(bars: Candle[]): Map<string, Candle[]> {
  const sorted = [...bars].sort((a, b) => a.openTime - b.openTime);
  const byDay = new Map<string, Candle[]>();
  for (const bar of sorted) {
    const et = toEt(bar.openTime);
    if (et.minutes < OPEN_MIN || et.minutes >= CLOSE_MIN) continue; // RTH only
    if (!byDay.has(et.day)) byDay.set(et.day, []);
    byDay.get(et.day)!.push(bar);
  }
  return byDay;
}

const roundToTick = (price: number): number => Math.round(price / ES_TICK) * ES_TICK;

/**
 * Simulate one ET session. `dayBars` must be that day's RTH bars in time order.
 * Pure and no-look-ahead: each decision uses only the bar it is made on.
 */
export function simulateDay(day: string, dayBars: Candle[], params: OrbParams): OrbDay {
  const rangeEndMin = OPEN_MIN + params.rangeMinutes;
  const rangeBars = dayBars.filter((b) => {
    const m = toEt(b.openTime).minutes;
    return m >= OPEN_MIN && m < rangeEndMin;
  });

  // Need at least one bar in the opening window to define a range.
  if (rangeBars.length === 0) {
    return { day, rangeHigh: NaN, rangeLow: NaN, rangePts: NaN, trade: null, status: "incomplete-range" };
  }

  const rangeHigh = Math.max(...rangeBars.map((b) => b.high));
  const rangeLow = Math.min(...rangeBars.map((b) => b.low));
  const rangePts = rangeHigh - rangeLow;

  const base: Omit<OrbDay, "trade" | "status"> = { day, rangeHigh, rangeLow, rangePts };

  if (rangePts < params.minRangePts) return { ...base, trade: null, status: "range-too-tight" };
  if (rangePts > params.maxRangePts) return { ...base, trade: null, status: "range-too-wide" };

  // Bars eligible for entry: strictly after the range window, before the close.
  const postBars = dayBars.filter((b) => toEt(b.openTime).minutes >= rangeEndMin);

  const slip = params.slippageTicks * ES_TICK;

  // 1) Find the first close beyond the range (first breakout of the day wins).
  let entryIdx = -1;
  let direction: Direction | null = null;
  for (let i = 0; i < postBars.length; i++) {
    if (postBars[i].close > rangeHigh) {
      entryIdx = i;
      direction = "long";
      break;
    }
    if (postBars[i].close < rangeLow) {
      entryIdx = i;
      direction = "short";
      break;
    }
  }

  if (entryIdx === -1 || direction === null) {
    return { ...base, trade: null, status: "no-breakout" };
  }

  const entryBar = postBars[entryIdx];
  // Fill at the breakout bar's close, worsened by slippage against us.
  const entryPrice = roundToTick(direction === "long" ? entryBar.close + slip : entryBar.close - slip);
  const stop = roundToTick(direction === "long" ? rangeLow : rangeHigh);
  const risk = Math.abs(entryPrice - stop);
  const target = roundToTick(
    direction === "long" ? entryPrice + params.targetR * risk : entryPrice - params.targetR * risk
  );

  // 2) Walk forward bar-by-bar for stop / target / time exit.
  let exitPrice = entryBar.close;
  let exitTime = entryBar.openTime;
  let exitReason: ExitReason = "session-end";

  for (let i = entryIdx + 1; i < postBars.length; i++) {
    const bar = postBars[i];
    const m = toEt(bar.openTime).minutes;

    // Force flat at/after the time-exit landmark, using this bar's open.
    if (m >= params.timeExitMin) {
      exitPrice = direction === "long" ? bar.open - slip : bar.open + slip;
      exitTime = bar.openTime;
      exitReason = "time";
      break;
    }

    const hitStop = direction === "long" ? bar.low <= stop : bar.high >= stop;
    const hitTarget = direction === "long" ? bar.high >= target : bar.low <= target;

    if (hitStop && hitTarget) {
      // Ambiguous bar: pick per policy. Slippage worsens a stop, not a limit target.
      if (params.ambiguousBar === "stop-first") {
        exitPrice = direction === "long" ? stop - slip : stop + slip;
        exitReason = "stop";
      } else {
        exitPrice = target;
        exitReason = "target";
      }
      exitTime = bar.openTime;
      break;
    }
    if (hitStop) {
      exitPrice = direction === "long" ? stop - slip : stop + slip;
      exitTime = bar.openTime;
      exitReason = "stop";
      break;
    }
    if (hitTarget) {
      exitPrice = target; // limit fill, no adverse slippage
      exitTime = bar.openTime;
      exitReason = "target";
      break;
    }
  }

  // If the loop finished without an exit, flatten at the last session bar's close.
  if (exitReason === "session-end") {
    const last = postBars[postBars.length - 1];
    exitPrice = direction === "long" ? last.close - slip : last.close + slip;
    exitTime = last.openTime;
  }

  const points = direction === "long" ? exitPrice - entryPrice : entryPrice - exitPrice;
  const commission = params.commissionPerRT * params.contracts;
  const netUsd = points * ES_POINT_VALUE * params.contracts - commission;
  const r = risk > 0 ? points / risk : 0;

  const trade: OrbTrade = {
    day,
    direction,
    entryTime: entryBar.openTime,
    entryPrice,
    exitTime,
    exitPrice: roundToTick(exitPrice),
    exitReason,
    stop,
    target,
    rangeHigh,
    rangeLow,
    rangePts,
    points,
    r,
    netUsd,
  };
  return { ...base, trade, status: "traded" };
}

/** Run the ORB over an arbitrary span of bars, one ET session at a time. */
export function runOrb(bars: Candle[], params: OrbParams = DEFAULT_ORB_PARAMS): OrbDay[] {
  const byDay = groupByEtSession(bars);
  const days = [...byDay.keys()].sort();
  return days.map((d) => simulateDay(d, byDay.get(d)!, params));
}
