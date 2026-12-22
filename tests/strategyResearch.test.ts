import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Candle } from "../src/core/types.js";
import { signalModules } from "../src/strategies/modules.js";
import { listStrategies, getStrategyEntry, setStrategyParams } from "../src/strategies/registry.js";
import { moduleToStrategy } from "../src/strategies/engine.js";
import {
  volatilityFilter, volumeConfirmation, liquiditySpreadFilter, sessionFilter, modifierStrength,
} from "../src/strategies/modifiers.js";
import { arbitrate } from "../src/strategies/arbiter.js";
import { runBacktest } from "../src/apps/backtest.js";
import { runStrategyLab } from "../src/research/strategyLab.js";
import type { StrategyContext } from "../src/strategies/framework.js";

const EXPECTED_IDS = [
  "sma-ema-cross", "rsi-reversion", "macd-momentum", "breakout",
  "vwap-trend", "bollinger-reversion", "trend-following", "opening-range-breakout",
];
const ctx: StrategyContext = { symbol: "BTC/USD", assetType: "crypto", timeframe: "15m" };
function candles(n: number, fn: (i: number) => number): Candle[] {
  return Array.from({ length: n }, (_, i) => {
    const c = fn(i);
    return { openTime: i * 900_000, open: i ? fn(i - 1) : c, high: c + 1, low: c - 1, close: c, volume: 100, closeTime: i * 900_000 + 899_999 };
  });
}
const trend = candles(400, (i) => 100 + i * 0.5);

// ---------- one shared interface / stable IDs / versions ----------

test("every strategy implements the one shared interface with a structured signal", () => {
  for (const m of signalModules) {
    assert.equal(m.kind, "signal");
    assert.equal(typeof m.id, "string");
    assert.equal(typeof m.version, "string");
    assert.equal(typeof m.series, "function");
    assert.equal(typeof m.evaluate, "function");
    const s = m.evaluate(trend, ctx);
    for (const k of ["strategyId", "strategyVersion", "symbol", "assetType", "timeframe", "action", "reason", "timestamp", "strength", "stopDistance", "regime", "parameters", "researchOnly"]) {
      assert.ok(k in s, `${m.id} signal missing ${k}`);
    }
    assert.ok(["BUY", "SELL", "HOLD", "SKIP"].includes(s.action));
    assert.equal(s.researchOnly, true);
  }
});

test("strategy IDs are stable and versioned (consolidated set of 8)", () => {
  const ids = listStrategies().map((e) => e.module.id).sort();
  assert.deepEqual(ids, [...EXPECTED_IDS].sort());
  for (const e of listStrategies()) assert.match(e.module.version, /^\d+\.\d+\.\d+$/);
});

// ---------- purity ----------

test("strategy source never imports the ledger (no ledger writes)", () => {
  const dir = path.resolve("src/strategies");
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    assert.ok(!/from\s+["'][^"']*\/ledger/.test(src), `${f} must not import the ledger`);
    assert.ok(!/appendTradeRecord|writeFileSync|readFileSync|require\(['"]fs/.test(src), `${f} must not touch the filesystem/ledger`);
  }
});

test("parameter isolation: changing one strategy's params never affects another", () => {
  const rsiBefore = { ...getStrategyEntry("rsi-reversion")!.params };
  setStrategyParams("sma-ema-cross", { fast: 3, slow: 8 });
  assert.deepEqual(getStrategyEntry("rsi-reversion")!.params, rsiBefore);
  // evaluate is param-isolated: different params → different series, defaults untouched
  const m = signalModules.find((x) => x.id === "sma-ema-cross")!;
  const a = m.series(trend, { fast: 3, slow: 8 });
  const b = m.series(trend, { fast: 20, slow: 50 });
  assert.notDeepEqual(a, b);
  setStrategyParams("sma-ema-cross", { fast: 9, slow: 21 }); // restore
});

// ---------- costs / slippage ----------

test("transaction costs (incl. spread + slippage) are applied and reduce returns", () => {
  const flip: ReturnType<typeof moduleToStrategy> = { name: "flip", description: "", desiredPositions: (c) => c.map((_, i) => (i % 2 ? 1 : -1)) };
  const free = runBacktest(trend, flip, "15m", 0);
  const costly = runBacktest(trend, flip, "15m", 0.2);
  assert.equal(free.totalCostPct, 0);
  assert.ok(costly.totalCostPct > 0, "cost must accumulate");
  assert.ok(costly.totalReturnPct < free.totalReturnPct, "cost must reduce net return");
  assert.ok(costly.turnover > 0);
});

// ---------- modifiers cannot create signals or increase conviction ----------

test("modifiers only ALLOW/WARN/SKIP — never create BUY/SELL or an action", () => {
  for (const r of [volatilityFilter(trend), volumeConfirmation(trend), liquiditySpreadFilter(trend), sessionFilter("stock", "closed")]) {
    assert.ok(["ALLOW", "WARN", "SKIP"].includes(r.verdict));
    assert.ok(!("action" in r) && !("qty" in r), "a modifier must not carry an action or quantity");
  }
  assert.equal(sessionFilter("stock", "closed").verdict, "SKIP");
  assert.equal(sessionFilter("crypto", "unknown").verdict, "ALLOW");
  assert.equal(sessionFilter("unknown", "open").verdict, "SKIP");
});

test("modifier strength can only reduce conviction (0 < s ≤ 1)", () => {
  const s = modifierStrength(trend);
  assert.ok(s > 0 && s <= 1, `modifier strength ${s} must be in (0,1]`);
});

// ---------- arbitration / ensemble ----------

test("ensemble arbitration is research-only and can never submit an order", () => {
  const r = arbitrate([
    { strategyId: "a", strategyVersion: "1.0.0", symbol: "BTC/USD", assetType: "crypto", timeframe: "15m", action: "BUY", reason: "", timestamp: 1, strength: 0.5, stopDistance: null, regime: "ranging", parameters: {}, researchOnly: true },
    { strategyId: "b", strategyVersion: "1.0.0", symbol: "BTC/USD", assetType: "crypto", timeframe: "15m", action: "SELL", reason: "", timestamp: 1, strength: 0.5, stopDistance: null, regime: "ranging", parameters: {}, researchOnly: true },
  ]);
  assert.equal(r.conflicting, true);
  for (const forbidden of ["order", "intent", "submit", "execute", "clientOrderId"]) assert.ok(!(forbidden in r));
  assert.match(r.note, /RESEARCH ONLY/);
});

// ---------- research integrity: split boundaries, holdout, sample warnings ----------

test("research split has non-overlapping train/validation/test/untouched-holdout segments", async () => {
  const synth = candles(2000, (i) => 100 + Math.sin(i / 20) * 5 + i * 0.01);
  const report = await runStrategyLab({
    universe: [{ symbol: "BTCUSDT", interval: "15m", assetType: "crypto" }],
    years: 5, costPerSidePct: 0.1, minSampleTrades: 30,
    loadCandles: async () => synth,
  });
  assert.ok(report.results.length > 0);
  assert.equal(report.schemaVersion, 2);
  const r = report.results[0];
  // Segments cover the series and do not overlap (train → val → test → holdout).
  assert.equal(r.train.candles + r.validation.candles + r.test.candles + r.holdout.candles, synth.length);
  assert.ok(r.train.to <= r.validation.from && r.validation.to <= r.test.from && r.test.to <= r.holdout.from);
  assert.ok(r.holdout.candles > 0, "an untouched holdout must exist");
  assert.match(report.holdoutNote, /never used to select/i);
  // params are the module defaults — no selection on any set
  assert.deepEqual(r.params, getStrategyEntry(r.strategyId)!.module.defaultParams);
});

test("insufficient out-of-sample sample is flagged, not hidden", async () => {
  const flatShort = candles(500, () => 100); // no moves ⇒ ~0 trades
  const report = await runStrategyLab({
    universe: [{ symbol: "BTCUSDT", interval: "1h", assetType: "crypto" }],
    years: 5, costPerSidePct: 0.1, minSampleTrades: 30, loadCandles: async () => flatShort,
  });
  const r = report.results[0];
  assert.equal(r.sufficientSample, false);
  assert.match(r.verdict, /inconclusive|out-of-sample trade/);
});
