import { signalModules } from "./modules.js";
import type { StrategyModule, StrategyParams } from "./framework.js";

/**
 * Central strategy registry. Every module is RESEARCH-ONLY and DISABLED for
 * paper execution — and there is deliberately NO api to enable paper execution
 * here. `enabledForResearch` gates inclusion in backtests only. This is the
 * single source of truth for which strategies exist, their state, and params.
 */

export interface StrategyRegistryEntry {
  module: StrategyModule;
  /** Included in backtest/research runs when true (default true). */
  enabledForResearch: boolean;
  /** HARD-false in this phase. No function flips it — new strategies can never
   *  reach paper execution through the registry. */
  readonly enabledForPaper: false;
  /** Marks the module as research/dry-run only. */
  readonly researchOnly: true;
  /** Configurable parameter overrides (start from module.defaultParams). */
  params: StrategyParams;
}

const registry = new Map<string, StrategyRegistryEntry>();
for (const module of signalModules) {
  registry.set(module.id, {
    module,
    enabledForResearch: true,
    enabledForPaper: false,
    researchOnly: true,
    params: { ...module.defaultParams },
  });
}

export function listStrategies(): StrategyRegistryEntry[] {
  return [...registry.values()];
}

export function getStrategyEntry(id: string): StrategyRegistryEntry | undefined {
  return registry.get(id);
}

export function researchEnabledStrategies(): StrategyRegistryEntry[] {
  return listStrategies().filter((e) => e.enabledForResearch);
}

/** Toggle a strategy's inclusion in RESEARCH runs (never affects paper execution). */
export function setResearchEnabled(id: string, enabled: boolean): void {
  const e = registry.get(id);
  if (e) e.enabledForResearch = enabled;
}

/** Override a strategy's parameters for research. */
export function setStrategyParams(id: string, params: StrategyParams): void {
  const e = registry.get(id);
  if (e) e.params = { ...e.module.defaultParams, ...params };
}
