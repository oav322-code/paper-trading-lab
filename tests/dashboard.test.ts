import { test } from "node:test";
import assert from "node:assert/strict";
import { filterRecords, parseLogMeta, nextCandleClose, buildStatus } from "../src/dashboard/api.js";
import { buildForcedDryRunEnv } from "../src/dashboard/botController.js";
import { refreshEnvFromFile } from "../src/dashboard/envView.js";
import type { TradeRecord } from "../src/ledger/tradeLedger.js";

function record(over: Partial<TradeRecord>): TradeRecord {
  return {
    time: "2026-07-12T12:00:00.000Z",
    symbol: "BTCUSDT",
    side: "buy",
    qty: 0.001,
    intendedPrice: 60000,
    fillPrice: null,
    strategy: "sma-cross-9-21",
    reason: "test",
    riskApproved: true,
    riskResult: "approved",
    orderId: null,
    clientOrderId: "test-id",
    status: "dry-run",
    mode: "dry-run",
    pnl: null,
    ...over,
  };
}

test("filterRecords: action, status, result, and date filters", () => {
  const records = [
    record({ side: "buy", status: "dry-run", time: "2026-07-10T10:00:00.000Z" }),
    record({ side: "sell", status: "filled", pnl: 5, time: "2026-07-11T10:00:00.000Z" }),
    record({ side: "sell", status: "filled", pnl: -3, time: "2026-07-12T10:00:00.000Z" }),
    record({ side: "buy", status: "rejected", time: "2026-07-12T11:00:00.000Z" }),
  ];
  assert.equal(filterRecords(records, { action: "sell" }).length, 2);
  assert.equal(filterRecords(records, { status: "rejected" }).length, 1);
  assert.equal(filterRecords(records, { result: "win" }).length, 1);
  assert.equal(filterRecords(records, { result: "loss" }).length, 1);
  assert.equal(filterRecords(records, { from: "2026-07-11T00:00:00" }).length, 3);
  assert.equal(filterRecords(records, { to: "2026-07-10T23:59:59" }).length, 1);
  assert.equal(filterRecords(records, {}).length, 4);
});

test("parseLogMeta: finds last cycle and treats superseded errors as cleared", () => {
  const meta = parseLogMeta([
    "[2026-07-12T10:00:00.000Z] Cycle failed (loop continues, nothing is retried): boom",
    "[2026-07-12T10:05:00.000Z] Final decision: HOLD — nothing to execute.",
  ]);
  assert.equal(meta.lastCycleTime, "2026-07-12T10:05:00.000Z");
  assert.equal(meta.lastCycleMessage, "HOLD — nothing to execute.");
  assert.equal(meta.lastError, null);

  const withError = parseLogMeta([
    "[2026-07-12T10:05:00.000Z] Final decision: HOLD — nothing to execute.",
    "[2026-07-12T10:10:00.000Z] Cycle failed (loop continues, nothing is retried): boom",
  ]);
  assert.match(withError.lastError ?? "", /boom/);
});

test("nextCandleClose lands on the next interval boundary", () => {
  const fiveMin = 300_000;
  assert.equal(nextCandleClose(fiveMin, fiveMin * 10 + 1), fiveMin * 11);
  assert.equal(nextCandleClose(fiveMin, fiveMin * 10), fiveMin * 11);
});

test("one-off dry cycle env FORCES DRY_RUN=true over any other setting", () => {
  const env = buildForcedDryRunEnv({ DRY_RUN: "false", OTHER: "kept" } as NodeJS.ProcessEnv);
  assert.equal(env.DRY_RUN, "true");
  assert.equal(env.OTHER, "kept");
});

test("status payload never contains credential material", () => {
  refreshEnvFromFile();
  const serialized = JSON.stringify(buildStatus());
  assert.ok(!serialized.includes("ALPACA_KEY_ID"), "payload must not name the key env var");
  assert.ok(!serialized.includes("ALPACA_SECRET_KEY"), "payload must not name the secret env var");
  for (const secret of [process.env.ALPACA_KEY_ID, process.env.ALPACA_SECRET_KEY]) {
    if (secret && secret.length > 0) {
      assert.ok(!serialized.includes(secret), "payload must not contain a credential value");
    }
  }
});
