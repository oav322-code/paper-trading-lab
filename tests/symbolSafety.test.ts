import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalizeSymbol, findPosition, openSellQty, sameSymbol } from "../src/broker/symbols.js";
import {
  assessPortfolioTrade,
  availableToClose,
  isEntry,
  type PortfolioContext,
  type PortfolioLimits,
} from "../src/risk/portfolioRisk.js";
import { sizePosition, type SizingLimits } from "../src/execution/sizing.js";
import type { RiskContext, TradeIntent } from "../src/risk/riskManager.js";
import type { BrokerAccount, BrokerOrder, BrokerPosition } from "../src/broker/types.js";

/* Regression suite for the crypto symbol-matching + safe-exit repair.
   Reproduces the exact production bug: broker returns "BTCUSD", the system uses
   "BTC/USD", and the mismatch defeated duplicate-prevention and the caps. */

const limits: PortfolioLimits = {
  maxOpenPositions: 5, maxSymbolAllocPct: 5, maxTotalExposurePct: 25, maxOrdersPerCycle: 1, maxDailyLossPct: null,
};
const account: BrokerAccount = {
  accountNumber: "PA1", equity: 100_000, lastEquity: 100_000, cash: 100_000,
  buyingPower: 400_000, currency: "USD", isPaper: true, fetchedAt: Date.now(),
};
const intent = (o: Partial<TradeIntent> = {}): TradeIntent => ({
  symbol: "BTC/USD", side: "buy", qty: 0.05, intendedPrice: 60_000,
  strategy: "sma-cross-9-21", reason: "t", signalTime: Date.now(), ...o,
});
const baseCtx = (o: Partial<RiskContext> = {}): RiskContext => ({
  account, positions: [], dataValid: true,
  limits: { maxPositionQty: 1e9, maxTradeNotionalUsd: 1e9, maxDailyLossUsd: 1e9, maxAccountAgeMs: 60_000 }, ...o,
});
const pf = (o: Partial<PortfolioContext> = {}): PortfolioContext => ({
  account, positions: [], openOrders: [], assetType: "crypto", marketSession: "open", ordersThisCycle: 0, limits, ...o,
});
const position = (o: Partial<BrokerPosition>): BrokerPosition => ({
  symbol: "BTCUSD", qty: 0.05, side: "long", marketValue: 3000, avgEntryPrice: 60_000, unrealizedPnl: 0, ...o,
});
const order = (o: Partial<BrokerOrder>): BrokerOrder => ({
  id: "o1", clientOrderId: "c1", symbol: "BTCUSD", side: "sell", qty: 0.05, filledQty: 0,
  filledAvgPrice: null, status: "new", submittedAt: new Date().toISOString(), ...o,
});

// ---------- the normalizer ----------

test("canonicalizeSymbol maps broker crypto + equities and throws on the unknown", () => {
  assert.equal(canonicalizeSymbol("BTCUSD"), "BTC/USD");
  assert.equal(canonicalizeSymbol("ETHUSD"), "ETH/USD");
  assert.equal(canonicalizeSymbol("AAPL"), "AAPL");     // #6 stocks unchanged
  assert.equal(canonicalizeSymbol("SPY"), "SPY");
  assert.equal(canonicalizeSymbol("BTC/USD"), "BTC/USD"); // idempotent
  assert.throws(() => canonicalizeSymbol("NOT A SYMBOL"), /fail closed/); // #11
});

test("findPosition matches BTCUSD↔BTC/USD, ETHUSD↔ETH/USD, AAPL↔AAPL", () => {
  assert.ok(findPosition([position({ symbol: "BTCUSD" })], "BTC/USD"));
  assert.ok(findPosition([position({ symbol: "ETHUSD" })], "ETH/USD"));
  assert.ok(findPosition([position({ symbol: "AAPL" })], "AAPL")); // #6
  assert.equal(findPosition([position({ symbol: "BTCUSD" })], "ETH/USD"), undefined);
});

test("findPosition throws (fails closed) when a position symbol cannot be canonicalized", () => {
  assert.throws(() => findPosition([position({ symbol: "???" })], "BTC/USD")); // #11
});

// ---------- #1 / #2: duplicate crypto entry is now blocked ----------

test("#1 an existing BTCUSD broker position blocks a new BTC/USD BUY", () => {
  const positions = [position({ symbol: "BTCUSD", side: "long", qty: 0.078, marketValue: 5000 })];
  const a = assessPortfolioTrade(intent({ symbol: "BTC/USD", side: "buy" }), baseCtx({ positions }), pf({ positions }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /no-duplicate-position/);
});

test("#2 an existing ETHUSD broker position blocks a new ETH/USD BUY", () => {
  const positions = [position({ symbol: "ETHUSD", side: "long", qty: 2.8, marketValue: 5000 })];
  const a = assessPortfolioTrade(intent({ symbol: "ETH/USD", side: "buy", intendedPrice: 1800 }), baseCtx({ positions }), pf({ positions }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /no-duplicate-position/);
});

// ---------- #3 / #4: crypto exposure is counted in the caps ----------

test("#3 crypto exposure is included in the per-symbol allocation calc (via findPosition sizing input)", () => {
  const positions = [position({ symbol: "BTCUSD", marketValue: 4900 })];
  const found = findPosition(positions, "BTC/USD");
  assert.equal(Math.abs(found!.marketValue), 4900); // the exposure sizing will subtract
});

test("#4 existing crypto exposure is included in TOTAL portfolio exposure", () => {
  // $23k BTC already held; a fresh $3k AAPL buy would push total to $26k > 25% cap.
  const positions = [position({ symbol: "BTCUSD", marketValue: 23_000 })];
  const a = assessPortfolioTrade(
    intent({ symbol: "AAPL", side: "buy", qty: 20, intendedPrice: 150 }), // $3,000
    baseCtx({ positions }),
    pf({ positions, assetType: "stock" })
  );
  assert.equal(a.approved, false);
  assert.match(a.reason, /max-total-exposure/);
});

test("#5 position sizing returns zero when the symbol is already at its cap", () => {
  const sizing: SizingLimits = { riskPerTradePct: 0.5, defaultStopPct: 2, maxSymbolAllocPct: 5, minOrderNotionalUsd: 1 };
  const r = sizePosition({
    price: 60_000, equity: 100_000, buyingPower: 400_000,
    existingSymbolExposure: 5000, // = the 5% cap, from an existing BTCUSD position
    assetType: "crypto", fractionable: true, limits: sizing,
  });
  assert.equal(r.qty, 0);
  assert.match(r.reason, /allocation/);
});

// ---------- #6: stocks still work ----------

test("#6 stock symbol matching still blocks an AAPL duplicate", () => {
  const positions = [position({ symbol: "AAPL", side: "long", qty: 10, marketValue: 1500 })];
  const a = assessPortfolioTrade(intent({ symbol: "AAPL", side: "buy", qty: 5, intendedPrice: 150 }), baseCtx({ positions }), pf({ positions, assetType: "stock" }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /no-duplicate-position/);
});

// ---------- #7–#10: safe long-only exits ----------

test("#7 a SELL with no position is rejected and never becomes a short", () => {
  const a = assessPortfolioTrade(intent({ symbol: "BTC/USD", side: "sell", qty: 0.05 }), baseCtx({ positions: [] }), pf({ positions: [] }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /sell-closes-long/);
  assert.equal(availableToClose("BTC/USD", [], []).qty, 0);
});

test("#8 a SELL quantity cannot exceed the available long position", () => {
  const positions = [position({ symbol: "BTCUSD", side: "long", qty: 0.1 })];
  const a = assessPortfolioTrade(intent({ symbol: "BTC/USD", side: "sell", qty: 0.2 }), baseCtx({ positions }), pf({ positions }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /sell-closes-long|exceeds/);
  assert.equal(availableToClose("BTC/USD", positions, []).qty, 0.1);
});

test("#9 a SELL that fits the long is approved and is a reduction, not a short", () => {
  const positions = [position({ symbol: "BTCUSD", side: "long", qty: 0.1, marketValue: 6000 })];
  const sell = intent({ symbol: "BTC/USD", side: "sell", qty: 0.1 });
  assert.equal(isEntry(sell, positions), false); // reduces, never opens a short
  const a = assessPortfolioTrade(sell, baseCtx({ positions }), pf({ positions }));
  assert.equal(a.approved, true);
  assert.ok(a.checks.some((c) => c.name === "sell-closes-long" && c.passed));
});

test("#10 open sell orders are subtracted before computing available quantity", () => {
  const positions = [position({ symbol: "BTCUSD", side: "long", qty: 0.1 })];
  const openOrders = [order({ symbol: "BTCUSD", side: "sell", qty: 0.1, filledQty: 0 })];
  assert.equal(openSellQty(openOrders, "BTC/USD"), 0.1);
  assert.equal(availableToClose("BTC/USD", positions, openOrders).qty, 0); // fully covered
  const a = assessPortfolioTrade(intent({ symbol: "BTC/USD", side: "sell", qty: 0.05 }), baseCtx({ positions }), pf({ positions, openOrders }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /sell-closes-long/);
});

// ---------- #11: unknown symbols fail closed ----------

test("#11 an un-canonicalizable position symbol fails closed (default deny)", () => {
  const positions = [position({ symbol: "WEIRD_OPT_9" })];
  const a = assessPortfolioTrade(intent({ symbol: "BTC/USD", side: "buy" }), baseCtx({ positions }), pf({ positions }));
  assert.equal(a.approved, false); // the throw is caught → default-deny
  assert.equal(sameSymbol("AAPL", "AAPL"), true);
});

// ---------- #12: one-order-per-cycle still holds ----------

test("#12 one-order-per-cycle still rejects once the budget is used", () => {
  const a = assessPortfolioTrade(intent({ symbol: "BTC/USD" }), baseCtx(), pf({ ordersThisCycle: 1 }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /orders-per-cycle/);
});
