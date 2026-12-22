import { test } from "node:test";
import assert from "node:assert/strict";
import type { TradeRecord } from "../src/ledger/tradeLedger.js";
import { computeMetrics, pairRoundTrips, slippagePct } from "../src/research/evidence.js";

function fill(overrides: Partial<TradeRecord>): TradeRecord {
  return {
    time: "2026-07-12T00:00:00Z",
    symbol: "BTCUSDT",
    side: "buy",
    qty: 0.001,
    intendedPrice: 100_000,
    fillPrice: 100_000,
    strategy: "sma-cross-9-21",
    reason: "test",
    riskApproved: true,
    riskResult: "approved",
    orderId: "o1",
    clientOrderId: "c1",
    status: "filled",
    mode: "paper",
    pnl: null,
    ...overrides,
  };
}

test("round trips pair a buy with the next sell and compute P/L", () => {
  const records = [
    fill({ side: "buy", fillPrice: 100_000, clientOrderId: "a" }),
    fill({ side: "sell", fillPrice: 101_000, clientOrderId: "b", time: "2026-07-12T01:00:00Z" }),
  ];
  const trips = pairRoundTrips(records);
  assert.equal(trips.length, 1);
  assert.equal(trips[0].pnlUsd, 1); // (101000-100000) * 0.001
  assert.equal(trips[0].returnPct, 1);
});

test("losing round trips and rejections show up honestly in the metrics", () => {
  const records = [
    fill({ side: "buy", fillPrice: 100_000, clientOrderId: "a" }),
    fill({ side: "sell", fillPrice: 99_000, clientOrderId: "b" }),
    fill({ status: "rejected", clientOrderId: "c", fillPrice: null }),
    fill({ status: "dry-run", clientOrderId: "d", fillPrice: null }),
  ];
  const metrics = computeMetrics(records);
  assert.equal(metrics.roundTrips, 1);
  assert.equal(metrics.winRatePct, 0);
  assert.equal(metrics.totalPnlUsd, -1);
  assert.equal(metrics.rejected, 1);
  assert.equal(metrics.dryRuns, 1);
  assert.equal(metrics.profitFactor, 0);
});

test("slippage is positive when fills are worse than intended, for both sides", () => {
  assert.ok(slippagePct(fill({ side: "buy", intendedPrice: 100, fillPrice: 101 }))! > 0);
  assert.ok(slippagePct(fill({ side: "sell", intendedPrice: 100, fillPrice: 99 }))! > 0);
  assert.ok(slippagePct(fill({ side: "buy", intendedPrice: 100, fillPrice: 99 }))! < 0);
  assert.equal(slippagePct(fill({ fillPrice: null })), null);
});
