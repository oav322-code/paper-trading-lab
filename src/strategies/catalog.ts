import { listStrategies, getStrategyEntry } from "./registry.js";
import { moduleToStrategy, type EngineStrategy } from "./engine.js";

/**
 * Compatibility view of the ONE authoritative strategy registry, exposed in the
 * minimal engine shape for the backtester and signal tooling. There is no
 * strategy logic here anymore — every strategy is defined once in modules.ts and
 * registered in registry.ts. This file only adapts and preserves stable IDs.
 *
 * (Historically catalog.ts held 8 hand-written strategies; those implementations
 * were consolidated into modules.ts to eliminate duplication. Their unique
 * member — opening-range-breakout — was ported so nothing was lost.)
 */

export type Strategy = EngineStrategy;

/** The authoritative strategy set in engine shape, derived from the registry. */
export const strategies: Strategy[] = listStrategies().map((e) => moduleToStrategy(e.module, e.params));

/** Legacy catalog IDs → current registry IDs, so historical winner files resolve. */
const ID_ALIASES: Record<string, string> = {
  "sma-cross-9-21": "sma-ema-cross",
  "ema-cross-12-26": "sma-ema-cross",
  "macd-cross": "macd-momentum",
  "donchian-breakout": "breakout",
};

export function getStrategy(name: string): Strategy {
  const resolved = getStrategyEntry(name) ? name : ID_ALIASES[name];
  const entry = resolved ? getStrategyEntry(resolved) : undefined;
  if (!entry) {
    throw new Error(
      `Unknown strategy "${name}". Available: ${listStrategies().map((e) => e.module.id).join(", ")}`
    );
  }
  return moduleToStrategy(entry.module, entry.params);
}
