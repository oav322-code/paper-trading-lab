import type { Candle } from "../core/types.js";
import type { StrategyModule, StrategyParams } from "./framework.js";

/**
 * Minimal ENGINE interface the backtester consumes: a name + a per-candle
 * desired-position series. This is NOT a second strategy system — it is the
 * thin shape the backtest engine needs, produced from the ONE authoritative
 * StrategyModule via moduleToStrategy(). Strategy logic lives only in modules.ts.
 */
export interface EngineStrategy {
  name: string;
  description: string;
  desiredPositions(candles: Candle[]): number[];
}

export function moduleToStrategy(module: StrategyModule, params?: StrategyParams): EngineStrategy {
  return {
    name: module.id,
    description: module.label,
    desiredPositions: (candles) => module.series(candles, params ?? module.defaultParams),
  };
}
