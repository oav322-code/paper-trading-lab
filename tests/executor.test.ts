import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Executor, clientOrderIdFor } from "../src/execution/executor.js";
import { MockBroker } from "../src/broker/mock.js";
import { readTradeRecords } from "../src/ledger/tradeLedger.js";
import type { RiskAssessment, TradeIntent } from "../src/risk/riskManager.js";

const APPROVED: RiskAssessment = { approved: true, checks: [], reason: "approved: all checks passed" };
const REJECTED: RiskAssessment = { approved: false, checks: [], reason: "REJECTED by max-position: too big" };

function intent(overrides: Partial<TradeIntent> = {}): TradeIntent {
  return {
    symbol: "BTCUSDT",
    side: "buy",
    qty: 0.001,
    intendedPrice: 100_000,
    strategy: "sma-cross-9-21",
    reason: "test crossover",
    signalTime: 1_800_000_000_000,
    ...overrides,
  };
}

function tempLedger(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ledger-")), "trade-ledger.jsonl");
}

async function verifiedMock(): Promise<MockBroker> {
  const broker = new MockBroker();
  await broker.verifyPaperAccount();
  return broker;
}

test("a rejected risk assessment never reaches the broker and is ledgered", async () => {
  const broker = await verifiedMock();
  const ledgerPath = tempLedger();
  const executor = new Executor(broker, { dryRun: false, ledgerPath });

  const result = await executor.execute(intent(), REJECTED);
  assert.equal(result.submitted, false);
  assert.equal(result.status, "rejected");
  assert.equal(broker.orders.length, 0, "broker must not see a rejected trade");

  const records = readTradeRecords(ledgerPath);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "rejected");
  assert.equal(records[0].riskApproved, false);
  assert.match(records[0].riskResult, /max-position/);
});

test("dry-run mode logs and ledgers but submits nothing", async () => {
  const broker = await verifiedMock();
  const ledgerPath = tempLedger();
  const executor = new Executor(broker, { dryRun: true, ledgerPath });

  const result = await executor.execute(intent(), APPROVED);
  assert.equal(result.submitted, false);
  assert.equal(result.status, "dry-run");
  assert.equal(broker.orders.length, 0, "dry-run must never call the broker");

  const records = readTradeRecords(ledgerPath);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "dry-run");
  assert.equal(records[0].mode, "dry-run");
});

test("an approved trade submits exactly once with a deterministic client order id", async () => {
  const broker = await verifiedMock();
  broker.fillPrice = 100_100;
  const ledgerPath = tempLedger();
  const executor = new Executor(broker, { dryRun: false, ledgerPath });

  const result = await executor.execute(intent(), APPROVED);
  assert.equal(result.submitted, true);
  assert.equal(result.status, "filled");
  assert.equal(broker.orders.length, 1);
  assert.equal(broker.orders[0].clientOrderId, clientOrderIdFor(intent()));

  const record = readTradeRecords(ledgerPath)[0];
  assert.equal(record.intendedPrice, 100_000);
  assert.equal(record.fillPrice, 100_100); // slippage is visible in the ledger
  assert.equal(record.orderId, broker.orders[0].id);
});

test("the same signal is not executed twice (ledger-level duplicate guard)", async () => {
  const broker = await verifiedMock();
  const ledgerPath = tempLedger();
  const executor = new Executor(broker, { dryRun: false, ledgerPath });

  await executor.execute(intent(), APPROVED);
  const second = await executor.execute(intent(), APPROVED);
  assert.equal(second.submitted, false);
  assert.match(second.message, /Duplicate blocked/);
  assert.equal(broker.orders.length, 1, "only the first attempt may reach the broker");
});

test("dry-run duplicates are also blocked", async () => {
  const broker = await verifiedMock();
  const ledgerPath = tempLedger();
  const executor = new Executor(broker, { dryRun: true, ledgerPath });

  await executor.execute(intent(), APPROVED);
  const second = await executor.execute(intent(), APPROVED);
  assert.equal(second.submitted, false);
  assert.match(second.message, /Duplicate blocked/);
});

test("broker-side duplicate check blocks resubmission when the ledger is missing", async () => {
  const broker = await verifiedMock();
  const first = new Executor(broker, { dryRun: false, ledgerPath: tempLedger() });
  await first.execute(intent(), APPROVED);

  // Fresh ledger (as if the file were lost) — the broker check still catches it.
  const second = new Executor(broker, { dryRun: false, ledgerPath: tempLedger() });
  const result = await second.execute(intent(), APPROVED);
  assert.equal(result.submitted, false);
  assert.match(result.message, /broker already has/);
  assert.equal(broker.orders.length, 1);
});

test("a failed submission is recorded and NOT retried", async () => {
  const broker = await verifiedMock();
  const ledgerPath = tempLedger();
  const executor = new Executor(broker, { dryRun: false, ledgerPath });
  broker.failNextSubmit = new Error("simulated 500 from broker");

  const result = await executor.execute(intent(), APPROVED);
  assert.equal(result.submitted, false);
  assert.equal(result.status, "error");
  assert.match(result.message, /not retried/);
  assert.equal(broker.orders.length, 0, "no retry may have happened");

  const record = readTradeRecords(ledgerPath)[0];
  assert.equal(record.status, "error");
  assert.match(record.reason, /simulated 500/);
});

test("different signal candles produce different client order ids", () => {
  const a = clientOrderIdFor(intent({ signalTime: 1_800_000_000_000 }));
  const b = clientOrderIdFor(intent({ signalTime: 1_800_000_300_000 }));
  assert.notEqual(a, b);
});
