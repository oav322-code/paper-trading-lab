import { loadHistory } from "../marketdata/history.js";
import { runBacktest, type BacktestMetrics } from "../apps/backtest.js";
import { researchEnabledStrategies, type StrategyRegistryEntry } from "../strategies/registry.js";
import { moduleToStrategy } from "../strategies/engine.js";
import { regimeSeries } from "../strategies/modifiers.js";
import type { MarketRegime } from "../strategies/framework.js";
import type { AssetType } from "../config/watchlist.js";
import type { Candle } from "../core/types.js";

/**
 * Strategy Lab research engine. For every research-enabled strategy it runs a
 * TRAIN / VALIDATION / TEST / HOLDOUT split (55/15/15/15) over real historical
 * candles, reusing the no-look-ahead backtester (position at i executes at
 * i+1's open) with realistic per-side cost (fee + spread + slippage folded
 * together). It also runs rolling walk-forward windows, a parameter-robustness
 * sweep (on validation, never test/holdout), and by-regime attribution.
 *
 * Integrity: params are FIXED at their defaults — no selection is done on the
 * test or holdout sets. The final holdout is reported but never used to choose
 * anything. A strategy is NEVER called profitable: verdicts require a positive
 * OUT-OF-SAMPLE (test) result AND a meaningful sample, and even then only say
 * "needs more paper research". Research/dry-run only — nothing here can trade.
 */

export const STRATEGY_LAB_SCHEMA = 2;

export interface SegmentResult {
  metrics: BacktestMetrics;
  from: string;
  to: string;
  candles: number;
}
export type RegimeAttribution = Record<string, { returnPct: number; bars: number; exposurePct: number }>;
export interface WalkForwardFold { from: string; to: string; oosReturnPct: number; sharpe: number; trades: number }
export interface WalkForwardResult { folds: WalkForwardFold[]; avgOosReturnPct: number; positiveFoldPct: number; note: string }
export interface RobustnessResult { param: string; variants: { value: number; oosReturnPct: number }[]; spreadPct: number }

export interface StrategyLabResult {
  strategyId: string;
  strategyVersion: string;
  label: string;
  symbol: string;
  interval: string;
  assetType: AssetType;
  params: Record<string, number>;
  train: SegmentResult;
  validation: SegmentResult;
  test: SegmentResult;
  holdout: SegmentResult;
  regimeByTest: RegimeAttribution;
  walkForward: WalkForwardResult;
  robustness: RobustnessResult[];
  sufficientSample: boolean;
  positiveOutOfSample: boolean;
  verdict: string;
}

export interface StrategyLabReport {
  schemaVersion: number;
  generatedAt: string;
  costPerSidePct: number;
  minSampleTrades: number;
  costNote: string;
  holdoutNote: string;
  universe: { symbol: string; interval: string; assetType: AssetType }[];
  results: StrategyLabResult[];
}

export interface StrategyLabOptions {
  universe: { symbol: string; interval: string; assetType: AssetType }[];
  years: number;
  costPerSidePct: number;
  minSampleTrades: number;
  loadCandles?: (symbol: string, interval: string, years: number) => Promise<Candle[]>;
}

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const seg = (c: Candle[], interval: string, cost: number, strat: ReturnType<typeof moduleToStrategy>): SegmentResult => ({
  metrics: runBacktest(c, strat, interval, cost), from: iso(c[0].openTime), to: iso(c[c.length - 1].openTime), candles: c.length,
});

/** Per-bar strategy return (next-candle-open model, approximate cost timing) for attribution. */
function barReturnSeries(candles: Candle[], desired: number[], cost: number): number[] {
  const out: number[] = [];
  let pos = 0;
  for (let i = 1; i < candles.length; i++) {
    const target = desired[i - 1];
    let r = pos * (candles[i].close - candles[i - 1].close) / candles[i - 1].close;
    if (target !== pos) r -= cost * Math.abs(target - pos);
    out.push(r);
    pos = target;
  }
  return out;
}

function regimeAttribution(candles: Candle[], desired: number[], cost: number, regimes: MarketRegime[]): RegimeAttribution {
  const rets = barReturnSeries(candles, desired, cost);
  const acc: Record<string, { sum: number; bars: number }> = {};
  for (let j = 0; j < rets.length; j++) {
    const reg = regimes[j + 1] ?? "unknown";
    (acc[reg] ??= { sum: 0, bars: 0 }).sum += rets[j];
    acc[reg].bars++;
  }
  const total = rets.length || 1;
  const out: RegimeAttribution = {};
  for (const [reg, v] of Object.entries(acc)) out[reg] = { returnPct: v.sum * 100, bars: v.bars, exposurePct: (v.bars / total) * 100 };
  return out;
}

function walkForward(candles: Candle[], strat: ReturnType<typeof moduleToStrategy>, interval: string, cost: number, folds = 5): WalkForwardResult {
  const chunk = Math.floor(candles.length / (folds + 1));
  if (chunk < 200) return { folds: [], avgOosReturnPct: 0, positiveFoldPct: 0, note: "insufficient data for walk-forward" };
  const results: WalkForwardFold[] = [];
  for (let j = 1; j <= folds; j++) {
    const test = candles.slice(j * chunk, (j + 1) * chunk);
    if (test.length < 100) continue;
    const m = runBacktest(test, strat, interval, cost);
    results.push({ from: iso(test[0].openTime), to: iso(test[test.length - 1].openTime), oosReturnPct: m.totalReturnPct, sharpe: m.sharpe, trades: m.trades });
  }
  const avg = results.length ? results.reduce((a, f) => a + f.oosReturnPct, 0) / results.length : 0;
  const posPct = results.length ? (results.filter((f) => f.oosReturnPct > 0).length / results.length) * 100 : 0;
  return { folds: results, avgOosReturnPct: avg, positiveFoldPct: posPct, note: "params fixed (not fitted); rolling out-of-sample windows across time" };
}

/** Sensitivity of OOS return to ±20% parameter changes — computed on VALIDATION (not test/holdout). */
function robustness(entry: StrategyRegistryEntry, validation: Candle[], interval: string, cost: number): RobustnessResult[] {
  const out: RobustnessResult[] = [];
  for (const [k, v] of Object.entries(entry.params)) {
    if (!(v > 1)) continue; // sweep only period-like params
    const variants = [0.8, 1.0, 1.2].map((f) => {
      const value = Math.max(2, Math.round(v * f));
      const m = runBacktest(validation, moduleToStrategy(entry.module, { ...entry.params, [k]: value }), interval, cost);
      return { value, oosReturnPct: m.totalReturnPct };
    });
    const rets = variants.map((x) => x.oosReturnPct);
    out.push({ param: k, variants, spreadPct: Math.max(...rets) - Math.min(...rets) });
  }
  return out;
}

export async function runStrategyLab(opts: StrategyLabOptions): Promise<StrategyLabReport> {
  const results: StrategyLabResult[] = [];
  const entries = researchEnabledStrategies();
  const load = opts.loadCandles ?? loadHistory;

  for (const u of opts.universe) {
    const candles = await load(u.symbol, u.interval, opts.years);
    if (candles.length < 400) continue;
    const a = Math.floor(candles.length * 0.55);
    const b = Math.floor(candles.length * 0.70);
    const c = Math.floor(candles.length * 0.85);
    const train = candles.slice(0, a);
    const validation = candles.slice(a, b);
    const test = candles.slice(b, c);          // out-of-sample
    const holdout = candles.slice(c);           // untouched final holdout
    const testRegimes = regimeSeries(test);

    for (const entry of entries) {
      const strat = moduleToStrategy(entry.module, entry.params);
      const testSeg = seg(test, u.interval, opts.costPerSidePct, strat);
      const sufficientSample = testSeg.metrics.trades >= opts.minSampleTrades;
      const positiveOutOfSample = testSeg.metrics.totalReturnPct > 0;
      const verdict = !sufficientSample
        ? `inconclusive — only ${testSeg.metrics.trades} out-of-sample trade(s) (need ≥ ${opts.minSampleTrades})`
        : positiveOutOfSample
          ? "positive out-of-sample after costs — candidate for more paper research (NOT proven profitable)"
          : "failed out-of-sample — negative after costs";

      results.push({
        strategyId: entry.module.id,
        strategyVersion: entry.module.version,
        label: entry.module.label,
        symbol: u.symbol,
        interval: u.interval,
        assetType: u.assetType,
        params: entry.params,
        train: seg(train, u.interval, opts.costPerSidePct, strat),
        validation: seg(validation, u.interval, opts.costPerSidePct, strat),
        test: testSeg,
        holdout: seg(holdout, u.interval, opts.costPerSidePct, strat),
        regimeByTest: regimeAttribution(test, entry.module.series(test, entry.params), opts.costPerSidePct / 100, testRegimes),
        walkForward: walkForward(candles, strat, u.interval, opts.costPerSidePct),
        robustness: robustness(entry, validation, u.interval, opts.costPerSidePct),
        sufficientSample,
        positiveOutOfSample,
        verdict,
      });
    }
  }

  results.sort((x, y) => y.test.metrics.sharpe - x.test.metrics.sharpe);

  return {
    schemaVersion: STRATEGY_LAB_SCHEMA,
    generatedAt: new Date().toISOString(),
    costPerSidePct: opts.costPerSidePct,
    minSampleTrades: opts.minSampleTrades,
    costNote: `Each side pays ${opts.costPerSidePct}% covering fee + spread + slippage; a position flip pays two sides.`,
    holdoutNote: "The holdout segment (final 15%) is reported for reference only and is NEVER used to select strategies or parameters.",
    universe: opts.universe,
    results,
  };
}
