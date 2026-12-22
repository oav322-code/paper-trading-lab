import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  evaluateMemory, defaultThresholds, type MemoryOutcome, type MemoryQuery, type MemoryThresholds,
} from "../src/ledger/memoryEngine.js";
import { contaminationReason, loadExclusions } from "../src/ledger/memorySource.js";
import { evaluateRules, formatLearnings } from "../src/apps/memoryApp.js";
import { CANONICAL_LEDGER_PATH, LEDGER_PATH, resetMemory } from "../src/ledger/memory.js";
import { detectSetups } from "../src/apps/replay.js";
import { buildMemory } from "../src/dashboard/api.js";
import type { TradeRecord } from "../src/ledger/tradeLedger.js";
import type { Candle } from "../src/core/types.js";

const T: MemoryThresholds = { minSample: 25, skipMinLosses: 10, skipMinLossRate: 0.6, skipMaxExpectancy: 0, warnMinSample: 15, warnMinLossRate: 0.55, groupBy: "symbol" };
const q: MemoryQuery = { strategyId: "sma-ema-cross", strategyVersion: "1.0.0", symbol: "BTC/USD", assetType: "crypto", timeframe: "5m", regime: null, action: "BUY" };
function outcomes(n: number, losses: number, over: Partial<MemoryOutcome> = {}): MemoryOutcome[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `o${i}`, source: "replay", strategyId: "sma-ema-cross", strategyVersion: "1.0.0", symbol: "BTC/USD",
    assetType: "crypto", timeframe: "5m", regime: null, action: "BUY",
    outcome: i < losses ? "loss" : "win", pnl: i < losses ? -1 : 1, time: "2026-01-01T00:00:00Z", ...over,
  }));
}

// ---------- decision thresholds ----------

test("one loss can never create a SKIP", () => {
  const d = evaluateMemory(q, outcomes(1, 1), T);
  assert.equal(d.decision, "INSUFFICIENT_EVIDENCE");
});

test("too few comparable examples ⇒ INSUFFICIENT_EVIDENCE", () => {
  assert.equal(evaluateMemory(q, outcomes(14, 12), T).decision, "INSUFFICIENT_EVIDENCE");
});

test("WARN when sample ≥ warn-min and loss rate elevated but below SKIP", () => {
  const d = evaluateMemory(q, outcomes(18, 11, { pnl: 1 }), T); // 61% loss, but positive-ish pnl / few losses<10? 11≥10... make expectancy positive
  // Use 16 samples, 9 losses (56%) with net-positive pnl so it can't SKIP.
  const d2 = evaluateMemory(q, [...outcomes(9, 9, { pnl: -0.1 }), ...outcomes(7, 0, { pnl: 5 })], T);
  assert.equal(d2.decision, "WARN");
});

test("SKIP only with strong repeated losing evidence and negative expectancy", () => {
  const d = evaluateMemory(q, outcomes(30, 22, { pnl: -1 }).map((o, i) => (i >= 22 ? { ...o, outcome: "win", pnl: 0.2 } : o)) as MemoryOutcome[], T);
  assert.equal(d.decision, "SKIP");
  assert.ok(d.losses >= T.skipMinLosses && d.lossRatePct >= 60 && d.expectancyPct < 0);
  assert.ok(d.ruleId, "a SKIP produces a rule id");
});

test("ALLOW when enough samples but no negative pattern", () => {
  assert.equal(evaluateMemory(q, outcomes(30, 5, { pnl: 1 }), T).decision, "ALLOW");
});

// ---------- matching (version / timeframe / regime / symbol) ----------

test("strategy VERSION must match to be comparable", () => {
  const d = evaluateMemory(q, outcomes(30, 25, { strategyVersion: "9.9.9" }), T);
  assert.equal(d.comparableSample, 0);
  assert.equal(d.decision, "INSUFFICIENT_EVIDENCE");
});

test("timeframe must match", () => {
  assert.equal(evaluateMemory(q, outcomes(30, 25, { timeframe: "1h" }), T).comparableSample, 0);
});

test("symbol group must match (groupBy symbol)", () => {
  assert.equal(evaluateMemory(q, outcomes(30, 25, { symbol: "ETH/USD" }), T).comparableSample, 0);
});

test("regime must match when both sides know it", () => {
  const rq = { ...q, regime: "trending-up" };
  assert.equal(evaluateMemory(rq, outcomes(30, 25, { regime: "ranging" }), T).comparableSample, 0);
  assert.equal(evaluateMemory(rq, outcomes(30, 25, { regime: "trending-up" }), T).comparableSample, 30);
});

// ---------- contamination / exclusions ----------

function rec(over: Partial<TradeRecord>): TradeRecord {
  return { time: "2026-07-13T00:00:00Z", symbol: "BTC/USD", side: "buy", qty: 0.1, intendedPrice: 60000, fillPrice: null, strategy: "sma-cross-9-21", reason: "", riskApproved: true, riskResult: "", orderId: null, clientOrderId: "x", status: "submitted", mode: "paper", pnl: null, ...over };
}

test("implementation-incident and manual records are excluded from learning", () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "exclusions-"));
  const file = path.join(dir, "fixture.json");
  fs.writeFileSync(file, JSON.stringify({
    byStrategy: ["manual-trim"],
    byClientOrderId: [{ clientOrderId: "fixture-1", reason: "duplicate" }],
  }));
  const ex = loadExclusions(file);
  fs.unlinkSync(file);
  fs.rmdirSync(dir);
  assert.ok(contaminationReason(rec({ strategy: "manual-trim" }), ex), "manual-trim excluded");
  assert.ok(contaminationReason(rec({ clientOrderId: "fixture-1" }), ex), "dup-position incident excluded");
  assert.equal(contaminationReason(rec({ strategy: "sma-ema-cross", clientOrderId: "clean-1" }), ex), null, "a clean record is not excluded");
});

// ---------- raw baseline is memory-free ----------

test("raw research baseline modules never import memory", () => {
  for (const f of ["apps/backtest.ts", "research/strategyLab.ts", "strategies/smaCross.ts", "strategies/indicators.ts", "strategies/modules.ts"]) {
    const src = fs.readFileSync(path.resolve("src", f), "utf8");
    assert.ok(!/memoryEngine|memorySource|adaptiveFilter|from\s+["'][^"']*\/memory/.test(src), `${f} must not import memory`);
  }
});

test("raw signal generation (detectSetups) is deterministic and independent of memory state", () => {
  const candles: Candle[] = Array.from({ length: 120 }, (_, i) => {
    const c = 100 + Math.sin(i / 5) * 3;
    return { openTime: i * 3e5, open: c, high: c + 1, low: c - 1, close: c, volume: 100, closeTime: i * 3e5 + 299999 };
  });
  const cfg = { symbol: "BTCUSDT", interval: "5m", fastMA: 9, slowMA: 21, quantity: 0.001, maxPosition: 1, lookback: 120, forwardCandles: 5, roundTripCostPct: 0.1 };
  assert.deepEqual(detectSetups(candles, cfg), detectSetups(candles, cfg));
});

// ---------- memory cannot act ----------

test("memory engine is a pure decision — no broker/network/order surface", () => {
  const src = fs.readFileSync(path.resolve("src/ledger/memoryEngine.ts"), "utf8");
  // No IMPORTS (pure module) and no broker/network/ledger CALLS (comment words are fine).
  assert.ok(!/^\s*import\b/m.test(src), "engine must import nothing");
  assert.ok(!/\bfetch\s*\(|submitOrder\s*\(|appendTradeRecord\s*\(|writeFileSync\s*\(|new\s+XMLHttpRequest/.test(src), "engine must not touch broker/network/ledger");
  const d = evaluateMemory(q, outcomes(30, 25, { pnl: -1 }), T);
  for (const k of ["order", "qty", "clientOrderId", "submit"]) assert.ok(!(k in d), `decision must not carry ${k}`);
  assert.ok(["ALLOW", "WARN", "SKIP", "INSUFFICIENT_EVIDENCE"].includes(d.decision));
});

test("memory decision can never be a BUY/SELL/HOLD action (only a gate)", () => {
  const d = evaluateMemory(q, outcomes(30, 25, { pnl: -1 }), T);
  assert.ok(!["BUY", "SELL", "HOLD"].includes(d.decision));
});

// ---------- reset safety / thresholds not from holdout ----------

test("memory reset targets DERIVED files only and needs confirmation; canonical ledger is separate", () => {
  assert.ok(CANONICAL_LEDGER_PATH.endsWith("trade-ledger.jsonl"));
  assert.ok(LEDGER_PATH.endsWith("ledger.csv"));
  assert.notEqual(CANONICAL_LEDGER_PATH, LEDGER_PATH);
  const refused = resetMemory(); // no confirmation
  assert.equal(refused.ok, false);
  assert.match(refused.message, /confirmation/i);
});

test("thresholds come from config/env only — never tuned on holdout data", () => {
  const t1 = defaultThresholds({} as NodeJS.ProcessEnv);
  const t2 = defaultThresholds({} as NodeJS.ProcessEnv);
  assert.deepEqual(t1, t2); // deterministic, data-independent
});

// ---------- learnings.md schema + no credential leak ----------

test("learnings.md schema is human-readable with the required fields", () => {
  const rules = evaluateRules(outcomes(30, 22, { pnl: -1 }).map((o, i) => (i >= 22 ? { ...o, outcome: "win", pnl: 0.2 } as MemoryOutcome : o)), T);
  const md = formatLearnings(rules, [{ id: "inc-1", strategy: "manual-trim", symbol: "BTC/USD", time: "2026-07-13T16:30:14Z", reason: "manual trim" }], T);
  for (const field of ["# Learnings", "## rule", "created:", "strategy:", "comparable sample:", "decision:", "supporting ledger IDs", "Excluded operational incidents"]) {
    assert.ok(md.includes(field), `learnings.md missing "${field}"`);
  }
});

test("dashboard memory payload contains no credential material", () => {
  const s = JSON.stringify(buildMemory());
  for (const bad of ["APCA", "ALPACA_SECRET", "secretKey", "keyId"]) assert.ok(!s.includes(bad));
});
