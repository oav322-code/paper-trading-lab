import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessPortfolioTrade,
  isEntry,
  type PortfolioContext,
  type PortfolioLimits,
} from "../src/risk/portfolioRisk.js";
import type { RiskContext, TradeIntent } from "../src/risk/riskManager.js";
import type { BrokerAccount, BrokerPosition } from "../src/broker/types.js";

const limits: PortfolioLimits = {
  maxOpenPositions: 5,
  maxSymbolAllocPct: 5,
  maxTotalExposurePct: 25,
  maxOrdersPerCycle: 1,
  maxDailyLossPct: null,
};

const account: BrokerAccount = {
  accountNumber: "PA123",
  equity: 100_000,
  lastEquity: 100_000,
  cash: 100_000,
  buyingPower: 400_000,
  currency: "USD",
  isPaper: true,
  fetchedAt: Date.now(),
};

const intent = (over: Partial<TradeIntent> = {}): TradeIntent => ({
  symbol: "AAPL",
  side: "buy",
  qty: 10,
  intendedPrice: 100,
  strategy: "sma-cross-9-21",
  reason: "test",
  signalTime: Date.now(),
  ...over,
});

const baseCtx = (over: Partial<RiskContext> = {}): RiskContext => ({
  account,
  positions: [],
  dataValid: true,
  limits: { maxPositionQty: 1e9, maxTradeNotionalUsd: 1e9, maxDailyLossUsd: 1e9, maxAccountAgeMs: 60_000 },
  ...over,
});

const pf = (over: Partial<PortfolioContext> = {}): PortfolioContext => ({
  account,
  positions: [],
  openOrders: [],
  assetType: "stock",
  marketSession: "open",
  ordersThisCycle: 0,
  limits,
  ...over,
});

const position = (over: Partial<BrokerPosition>): BrokerPosition => ({
  symbol: "AAPL",
  qty: 10,
  side: "long",
  marketValue: 1000,
  avgEntryPrice: 100,
  unrealizedPnl: 0,
  ...over,
});

test("approves a clean entry (base 8 + portfolio checks all pass)", () => {
  const a = assessPortfolioTrade(intent(), baseCtx(), pf());
  assert.equal(a.approved, true);
  assert.ok(a.checks.some((c) => c.name === "max-open-positions" && c.passed));
  assert.ok(a.checks.some((c) => c.name === "max-total-exposure" && c.passed));
});

test("blocks when the market session cannot be confirmed (default deny)", () => {
  const a = assessPortfolioTrade(intent(), baseCtx(), pf({ marketSession: "unknown" }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /market-session/);
});

test("blocks equity orders when the market is closed", () => {
  const a = assessPortfolioTrade(intent(), baseCtx(), pf({ marketSession: "closed" }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /market-session/);
});

test("blocks when asset type is unconfirmed (default deny)", () => {
  const a = assessPortfolioTrade(intent(), baseCtx(), pf({ assetType: "unknown" }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /asset-type-confirmed/);
});

test("enforces max open positions on a NEW symbol", () => {
  const positions = ["A", "B", "C", "D", "E"].map((s) => position({ symbol: s }));
  const a = assessPortfolioTrade(intent(), baseCtx({ positions }), pf({ positions }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /max-open-positions/);
});

test("enforces per-symbol allocation cap (5% of equity)", () => {
  // 100 shares @ $100 = $10,000 = 10% of equity > 5% cap
  const a = assessPortfolioTrade(intent({ qty: 100 }), baseCtx(), pf());
  assert.equal(a.approved, false);
  assert.match(a.reason, /max-symbol-allocation/);
});

test("enforces total exposure cap (25% of equity)", () => {
  // already $23k exposure across other symbols; a $3k add crosses 25% ($25k)
  const positions = [position({ symbol: "X", marketValue: 23_000 })];
  const a = assessPortfolioTrade(intent({ qty: 30 }), baseCtx({ positions }), pf({ positions }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /max-total-exposure/);
});

test("one-order-per-cycle: rejects once the cycle budget is used", () => {
  const a = assessPortfolioTrade(intent(), baseCtx(), pf({ ordersThisCycle: 1 }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /orders-per-cycle/);
});

test("no duplicate position entry (adding to a same-side position)", () => {
  const positions = [position({ symbol: "AAPL", side: "long" })];
  const a = assessPortfolioTrade(intent({ side: "buy" }), baseCtx({ positions }), pf({ positions }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /no-duplicate-position/);
});

test("blocks when buying power is insufficient for an entry", () => {
  const poorAccount = { ...account, buyingPower: 100 };
  const a = assessPortfolioTrade(
    intent({ qty: 10, intendedPrice: 100 }), // needs $1000 > $100
    baseCtx({ account: poorAccount }),
    pf({ account: poorAccount })
  );
  assert.equal(a.approved, false);
  assert.match(a.reason, /buying-power/);
});

test("blocks when portfolio data is unavailable (default deny)", () => {
  const a = assessPortfolioTrade(intent(), baseCtx(), pf({ positions: null }));
  assert.equal(a.approved, false);
  assert.match(a.reason, /portfolio-data-available/);
});

test("a base-layer rejection is returned without portfolio approval", () => {
  const a = assessPortfolioTrade(intent(), baseCtx({ dataValid: false }), pf());
  assert.equal(a.approved, false);
  assert.match(a.reason, /data-valid/);
});

test("isEntry: buying more is an entry, selling to reduce is not", () => {
  const positions = [position({ symbol: "AAPL", side: "long", qty: 10 })];
  assert.equal(isEntry(intent({ side: "buy", qty: 5 }), positions), true);
  assert.equal(isEntry(intent({ side: "sell", qty: 5 }), positions), false);
});

test("a reducing sell skips entry caps but still passes session checks", () => {
  const positions = [position({ symbol: "AAPL", side: "long", qty: 100, marketValue: 10_000 })];
  const a = assessPortfolioTrade(intent({ side: "sell", qty: 10 }), baseCtx({ positions }), pf({ positions }));
  assert.equal(a.approved, true);
  assert.ok(a.checks.some((c) => c.name === "entry-caps" && c.passed));
});
