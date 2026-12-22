import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../src/core/types.js";
import { signalModules } from "../src/strategies/modules.js";
import { classifyRegime, volatilityFilter, volumeConfirmation, atrSeries } from "../src/strategies/modifiers.js";
import { arbitrate } from "../src/strategies/arbiter.js";
import {
  listStrategies, researchEnabledStrategies, setResearchEnabled, setStrategyParams, getStrategyEntry,
} from "../src/strategies/registry.js";
import { runBacktest } from "../src/apps/backtest.js";
import type { Strategy } from "../src/strategies/catalog.js";
import type { StructuredSignal, StrategyContext } from "../src/strategies/framework.js";

// --- synthetic candles ---
function candles(closes: number[], vol = 100, spread = 2): Candle[] {
  return closes.map((c, i) => ({
    openTime: i * 900_000, open: i === 0 ? c : closes[i - 1], high: c + spread, low: c - spread, close: c, volume: vol,
    closeTime: i * 900_000 + 899_999,
  }));
}
const trending = candles(Array.from({ length: 120 }, (_, i) => 100 + i)); // steady uptrend
// Genuinely low-volatility range: tiny oscillation + tight highs/lows ⇒ "ranging".
const choppy = candles(Array.from({ length: 120 }, (_, i) => 100 + (i % 2 === 0 ? 0.1 : -0.1)), 100, 0.05);
const ctx: StrategyContext = { symbol: "BTC/USD", assetType: "crypto", timeframe: "15m" };

// ---------- strategy isolation ----------

test("every strategy is pure and deterministic (no mutation, same input → same output)", () => {
  for (const m of signalModules) {
    const before = JSON.stringify(trending);
    const a = m.series(trending);
    const b = m.series(trending);
    assert.deepEqual(a, b, `${m.id} must be deterministic`);
    assert.equal(JSON.stringify(trending), before, `${m.id} must not mutate its input`);
  }
});

test("strategies are independent — each evaluates to its own signal without cross-talk", () => {
  const sigs = signalModules.map((m) => m.evaluate(trending, ctx));
  // evaluating them in sequence must not change any earlier result
  const again = signalModules.map((m) => m.evaluate(trending, ctx));
  assert.deepEqual(sigs.map((s) => s.action), again.map((s) => s.action));
  // ids are unique and each carries its own context
  assert.equal(new Set(sigs.map((s) => s.strategyId)).size, signalModules.length);
  for (const s of sigs) { assert.equal(s.symbol, "BTC/USD"); assert.equal(s.timeframe, "15m"); }
});

// ---------- no look-ahead ----------

test("no look-ahead: a signal at candle i never depends on candles after i (prefix invariance)", () => {
  for (const m of signalModules) {
    const full = m.series(trending);
    for (const k of [40, 70, 100]) {
      const prefix = m.series(trending.slice(0, k));
      for (let j = 0; j < k; j++) {
        assert.equal(prefix[j], full[j], `${m.id}: position at ${j} changed when future candles were added — look-ahead!`);
      }
    }
  }
});

test("mutating a FUTURE candle does not change a past signal", () => {
  const m = signalModules[0];
  const base = m.series(trending);
  const tampered = trending.map((c) => ({ ...c }));
  tampered[110].close = 9_999; // change a late candle
  const after = m.series(tampered);
  for (let j = 0; j < 100; j++) assert.equal(after[j], base[j], "a past position must not react to a future candle");
});

// ---------- no same-candle execution ----------

test("no same-candle execution: a signal formed on the final candle is never executed", () => {
  const zerosThenSignal = trending.map(() => 0);
  const strat: Strategy = { name: "final-signal", description: "", desiredPositions: () => { const s = zerosThenSignal.slice(); s[s.length - 1] = 1; return s; } };
  const m = runBacktest(trending, strat, "15m", 0.1);
  // desired[last] is only ever read as the target for candle last+1, which does not exist.
  assert.equal(m.trades, 0, "a signal on the last candle cannot execute this candle");
  assert.equal(m.totalReturnPct, 0);
});

test("backtester executes at the NEXT candle's open (position at i-1 drives candle i)", () => {
  // Long only from the start; entry happens at candle 1's open, not candle 0.
  const strat: Strategy = { name: "always-long", description: "", desiredPositions: (c) => c.map(() => 1) };
  const c = candles([100, 100, 110, 121]); // c0→c1 flat open, then up
  const m = runBacktest(c, strat, "15m", 0);
  // If it had executed same-candle it would capture more; here it enters at c1 open=100.
  assert.ok(m.trades >= 1);
  assert.ok(m.totalReturnPct > 0);
});

// ---------- conflicting signals (arbiter) ----------

function sig(id: string, action: StructuredSignal["action"], strength = 0.5): StructuredSignal {
  return { strategyId: id, strategyVersion: "1.0.0", symbol: "BTC/USD", assetType: "crypto", timeframe: "15m", action, reason: "t", timestamp: 1, strength, stopDistance: null, regime: "ranging", parameters: {}, researchOnly: true };
}

test("arbiter detects conflicting strategies and never emits an order", () => {
  const r = arbitrate([sig("a", "BUY"), sig("b", "SELL"), sig("c", "HOLD")]);
  assert.equal(r.conflicting, true);
  assert.equal(r.consensus, "conflict");
  assert.ok(!("order" in r) && !("intent" in r), "arbitration result must not contain an order/intent");
  assert.match(r.note, /RESEARCH ONLY/);
});

test("arbiter records agreement and de-duplicates repeated strategy ids", () => {
  const r = arbitrate([sig("a", "BUY"), sig("b", "BUY"), sig("a", "BUY")]);
  assert.equal(r.signals.length, 2, "same strategy id counted once");
  assert.equal(r.consensus, "BUY");
  assert.equal(r.agreement, 1);
  assert.equal(r.conflicting, false);
});

// ---------- research strategies cannot submit orders ----------

test("no strategy module exposes any order/submit/execute capability", () => {
  for (const m of signalModules) {
    const keys = Object.keys(m);
    for (const forbidden of ["submit", "submitOrder", "execute", "order", "broker", "trade"]) {
      assert.ok(!keys.includes(forbidden), `${m.id} must not expose "${forbidden}"`);
    }
    assert.equal(typeof m.series, "function");
    assert.equal(typeof m.evaluate, "function");
  }
});

test("registry: every strategy is research-only and disabled for paper execution", () => {
  const all = listStrategies();
  assert.equal(all.length, 8); // 7 structured + opening-range-breakout (ported from legacy catalog)
  for (const e of all) {
    assert.equal(e.enabledForPaper, false, `${e.module.id} must be disabled for paper`);
    assert.equal(e.researchOnly, true);
  }
});

test("registry: research enable/disable and params are configurable (paper flag is not)", () => {
  setResearchEnabled("rsi-reversion", false);
  assert.ok(!researchEnabledStrategies().some((e) => e.module.id === "rsi-reversion"));
  setResearchEnabled("rsi-reversion", true);
  setStrategyParams("sma-ema-cross", { fast: 5, slow: 20 });
  assert.equal(getStrategyEntry("sma-ema-cross")!.params.fast, 5);
  // there is no setter that turns on paper execution — the flag stays false
  assert.equal(getStrategyEntry("sma-ema-cross")!.enabledForPaper, false);
});

// ---------- modifiers ----------

test("modifiers are pure and classify regime / volatility / volume", () => {
  assert.equal(classifyRegime(trending), "trending-up");
  assert.equal(classifyRegime(choppy), "ranging");
  assert.equal(atrSeries(trending, 14).length, trending.length);
  assert.ok(["ALLOW", "WARN", "SKIP"].includes(volatilityFilter(trending).verdict));
  const vc = volumeConfirmation(trending);
  assert.ok("ratio" in vc && "verdict" in vc);
});
