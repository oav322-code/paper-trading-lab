import type { Candle } from "../core/types.js";
import type { AssetType } from "../config/watchlist.js";

/**
 * Multi-strategy RESEARCH framework — the shared typed interface every strategy
 * implements. Strategies are PURE: no broker imports, no market-data network
 * calls, no order submission. They map candle history to a per-candle desired
 * position series (the same no-look-ahead contract the backtester enforces:
 * the position at candle i uses only data ≤ i and is executed at i+1's open),
 * and derive a structured signal for the latest CLOSED candle.
 *
 * Nothing in this framework can place an order. The registry marks every module
 * research-only and disabled for paper execution; the arbiter produces research
 * output that is never converted into a trade during this phase.
 */

export type StrategyAction = "BUY" | "SELL" | "HOLD" | "SKIP";
export type StrategyKind = "signal" | "modifier";
export type MarketRegime = "trending-up" | "trending-down" | "ranging" | "volatile" | "unknown";

export interface StrategyParams {
  [key: string]: number;
}

export interface StrategyContext {
  symbol: string; // canonical
  assetType: AssetType;
  timeframe: string;
}

export interface StructuredSignal {
  strategyId: string;
  strategyVersion: string;
  symbol: string;
  assetType: AssetType;
  timeframe: string;
  action: StrategyAction;
  reason: string;
  /** Close time (epoch ms) of the signal candle. */
  timestamp: number;
  /** 0..1 conviction heuristic — NOT a probability and NOT advice. */
  strength: number;
  /** Suggested stop / invalidation distance in price units, when implied. */
  stopDistance: number | null;
  regime: MarketRegime;
  /** The exact parameter set that produced this signal. */
  parameters: StrategyParams;
  /** Always true in this phase — no strategy may reach paper execution. */
  researchOnly: boolean;
}

export interface StrategyModule {
  id: string;
  /** Stable semantic version of this strategy's logic. Bump on behavior change. */
  version: string;
  label: string;
  description: string;
  kind: StrategyKind;
  defaultParams: StrategyParams;
  /**
   * Per-candle desired position (+1 long, -1 short, 0 flat). Uses ONLY data up
   * to and including each index — no look-ahead. This feeds the backtester.
   */
  series(candles: Candle[], params?: StrategyParams): number[];
  /** Structured signal for the latest CLOSED candle, derived from series(). */
  evaluate(candles: Candle[], ctx: StrategyContext, params?: StrategyParams): StructuredSignal;
}

export const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);
