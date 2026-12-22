import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrokerAccount, BrokerPosition } from "../src/broker/types.js";
import {
  assessTrade,
  type RiskContext,
  type RiskLimits,
  type TradeIntent,
} from "../src/risk/riskManager.js";

const NOW = 1_800_000_000_000;

const LIMITS: RiskLimits = {
  maxPositionQty: 0.01,
  maxTradeNotionalUsd: 200,
  maxDailyLossUsd: 500,
  maxAccountAgeMs: 60_000,
};

function paperAccount(overrides: Partial<BrokerAccount> = {}): BrokerAccount {
  return {
    accountNumber: "PA3TEST00001",
    equity: 100_000,
    lastEquity: 100_000,
    cash: 100_000,
    buyingPower: 100_000,
    currency: "USD",
    isPaper: true,
    fetchedAt: NOW - 1_000,
    ...overrides,
  };
}

function intent(overrides: Partial<TradeIntent> = {}): TradeIntent {
  return {
    symbol: "BTCUSDT",
    side: "buy",
    qty: 0.001,
    intendedPrice: 100_000,
    strategy: "sma-cross-9-21",
    reason: "test",
    signalTime: NOW - 5_000,
    ...overrides,
  };
}

function context(overrides: Partial<RiskContext> = {}): RiskContext {
  return { account: paperAccount(), positions: [], dataValid: true, limits: LIMITS, now: NOW, ...overrides };
}

test("a well-formed trade inside every limit is approved", () => {
  const result = assessTrade(intent(), context());
  assert.equal(result.approved, true, result.reason);
  assert.ok(result.checks.every((c) => c.passed));
});

test("missing account data is rejected", () => {
  const result = assessTrade(intent(), context({ account: null }));
  assert.equal(result.approved, false);
  assert.match(result.reason, /account-available/);
});

test("a stale account snapshot is rejected", () => {
  const result = assessTrade(intent(), context({ account: paperAccount({ fetchedAt: NOW - 120_000 }) }));
  assert.equal(result.approved, false);
  assert.match(result.reason, /account snapshot is/);
});

test("a non-paper account is rejected — live trading is forbidden", () => {
  const result = assessTrade(
    intent(),
    context({ account: paperAccount({ isPaper: false, accountNumber: "LIVE01" }) })
  );
  assert.equal(result.approved, false);
  assert.match(result.reason, /paper-only/);
});

test("invalid market data is rejected", () => {
  const result = assessTrade(intent(), context({ dataValid: false }));
  assert.equal(result.approved, false);
  assert.match(result.reason, /data-valid/);
});

test("malformed intents (zero, negative, NaN) are rejected", () => {
  for (const bad of [intent({ qty: 0 }), intent({ qty: -1 }), intent({ qty: NaN }), intent({ intendedPrice: 0 })]) {
    const result = assessTrade(bad, context());
    assert.equal(result.approved, false, `expected rejection for ${JSON.stringify(bad)}`);
    assert.match(result.reason, /intent-well-formed/);
  }
});

test("unknown positions are rejected", () => {
  const result = assessTrade(intent(), context({ positions: null }));
  assert.equal(result.approved, false);
  assert.match(result.reason, /positions-available/);
});

test("a trade that would exceed max position size is rejected", () => {
  const existing: BrokerPosition = {
    symbol: "BTCUSDT",
    qty: 0.0095,
    side: "long",
    marketValue: 950,
    avgEntryPrice: 100_000,
    unrealizedPnl: 0,
  };
  const result = assessTrade(intent({ qty: 0.001 }), context({ positions: [existing] }));
  assert.equal(result.approved, false);
  assert.match(result.reason, /max-position/);

  // Selling from the same position reduces exposure and is fine.
  const sell = assessTrade(intent({ side: "sell", qty: 0.001 }), context({ positions: [existing] }));
  assert.equal(sell.approved, true, sell.reason);
});

test("a trade over the notional cap is rejected", () => {
  const result = assessTrade(intent({ qty: 0.003, intendedPrice: 100_000 }), context()); // $300 > $200
  assert.equal(result.approved, false);
  assert.match(result.reason, /max-trade-risk/);
});

test("trading halts once the daily loss limit is hit", () => {
  const result = assessTrade(
    intent(),
    context({ account: paperAccount({ equity: 99_400, lastEquity: 100_000 }) }) // down $600 ≥ $500
  );
  assert.equal(result.approved, false);
  assert.match(result.reason, /max-daily-loss/);
});

test("default deny: an internal error during evaluation rejects the trade", () => {
  // A context crafted to throw: positions is a non-array object so .find explodes.
  const broken = context({ positions: {} as unknown as BrokerPosition[] });
  const result = assessTrade(intent(), broken);
  assert.equal(result.approved, false);
  assert.match(result.reason, /no-internal-error|rejecting by default/);
});
