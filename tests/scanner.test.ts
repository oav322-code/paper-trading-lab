import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Candle } from "../src/core/types.js";
import type { MarketDataProvider } from "../src/marketdata/types.js";
import type { Broker, BrokerAccount, BrokerOrder, BrokerPosition, OrderRequest } from "../src/broker/types.js";
import type { MarketClock } from "../src/marketdata/marketHours.js";
import type { WatchlistEntry } from "../src/config/watchlist.js";
import type { BotConfig } from "../src/core/types.js";
import { scanAllSymbols, runScanCycle, scanSymbol, type CycleDeps } from "../src/apps/scanner.js";
import { Executor } from "../src/execution/executor.js";
import { readTradeRecords } from "../src/ledger/tradeLedger.js";
import { loadPortfolioLimits } from "../src/risk/portfolioRisk.js";
import { loadSizingLimits } from "../src/execution/sizing.js";

const INTERVAL = "5m";
const INTERVAL_MS = 300_000;
const NOW = 1_760_000_000_000; // fixed clock

const cfg: BotConfig = {
  symbol: "BTCUSDT", interval: INTERVAL, fastMA: 9, slowMA: 21,
  quantity: 0.001, maxPosition: 1e9, lookback: 500, forwardCandles: 12, roundTripCostPct: 0.1,
};

/** Build evenly-spaced candles from closes, last candle closed just before NOW. */
function candlesFrom(closes: number[]): Candle[] {
  const n = closes.length;
  const lastOpen = NOW - INTERVAL_MS; // last candle closeTime = NOW - 1 (closed & fresh)
  return closes.map((close, i) => {
    const openTime = lastOpen - (n - 1 - i) * INTERVAL_MS;
    return { openTime, open: close, high: close + 1, low: close - 1, close, volume: 100, closeTime: openTime + INTERVAL_MS - 1 };
  });
}

// 34 flat candles then one final spike ⇒ crossover exactly on the last closed candle.
const risingCloses = [...Array(34).fill(100), 110];   // fast crosses ABOVE slow ⇒ BUY
const fallingCloses = [...Array(34).fill(100), 90];    // fast crosses BELOW slow ⇒ SELL
const flatCloses = [...Array(35).fill(100)];           // no cross ⇒ HOLD

class MockData implements MarketDataProvider {
  readonly name = "mock";
  fetchCalls: string[] = [];
  constructor(private readonly bySymbol: Record<string, number[] | "throw">) {}
  async fetchCandles(symbol: string) {
    this.fetchCalls.push(symbol);
    const spec = this.bySymbol[symbol];
    if (spec === undefined) throw new Error(`no mock data for ${symbol}`);
    if (spec === "throw") throw new Error(`simulated data outage for ${symbol}`);
    return { candles: candlesFrom(spec), source: "mock" };
  }
}

const openClock = async (): Promise<MarketClock> => ({ isOpen: true, nextOpen: "", nextClose: "", fetchedAt: NOW });

function entry(symbol: string, assetType: WatchlistEntry["assetType"]): WatchlistEntry {
  return { symbol, assetType, raw: symbol };
}

test("each symbol is scanned in isolation — no state bleed between symbols", async () => {
  const data = new MockData({ "AAA/USD": risingCloses, "BBB/USD": fallingCloses, "CCC/USD": flatCloses });
  const entries = [entry("AAA/USD", "crypto"), entry("BBB/USD", "crypto"), entry("CCC/USD", "crypto")];
  const rows = await scanAllSymbols({ entries, data, clockSupplier: openClock, cfg, concurrency: 3, now: NOW });

  const a = rows.find((r) => r.symbol === "AAA/USD")!;
  const b = rows.find((r) => r.symbol === "BBB/USD")!;
  const c = rows.find((r) => r.symbol === "CCC/USD")!;

  // Opposite series must produce opposite signals — proof there is no shared state.
  assert.equal(a.signal, "BUY");
  assert.equal(a.trend, "up");
  assert.equal(b.signal, "SELL");
  assert.equal(b.trend, "down");
  assert.equal(c.signal, "HOLD");

  // Each row carries its own MAs, not a neighbor's.
  assert.notEqual(a.fastMA, b.fastMA);
  assert.ok(a.fastMA! > a.slowMA!); // bullish
  assert.ok(b.fastMA! < b.slowMA!); // bearish
});

test("a failed symbol data request does not stop the scan; the failure is recorded", async () => {
  const data = new MockData({ "AAA/USD": risingCloses, "BAD/USD": "throw", "CCC/USD": flatCloses });
  const entries = [entry("AAA/USD", "crypto"), entry("BAD/USD", "crypto"), entry("CCC/USD", "crypto")];
  const rows = await scanAllSymbols({ entries, data, clockSupplier: openClock, cfg, concurrency: 2, now: NOW });

  assert.equal(rows.length, 3); // every symbol still produced a row
  const bad = rows.find((r) => r.symbol === "BAD/USD")!;
  assert.ok(bad.error && bad.error.includes("simulated data outage"));
  assert.equal(bad.signal, null);
  assert.equal(bad.riskEligible, false);
  // The other symbols were scanned normally.
  assert.equal(rows.find((r) => r.symbol === "AAA/USD")!.signal, "BUY");
  assert.equal(rows.find((r) => r.symbol === "CCC/USD")!.signal, "HOLD");
});

test("stock signals outside market hours are recorded but not executable", async () => {
  const closedClock = async (): Promise<MarketClock> => ({ isOpen: false, nextOpen: "", nextClose: "", fetchedAt: NOW });
  const data = new MockData({ AAPL: risingCloses });
  const rows = await scanAllSymbols({
    entries: [entry("AAPL", "stock")], data, clockSupplier: closedClock, cfg, concurrency: 1, now: NOW,
  });
  const aapl = rows[0];
  assert.equal(aapl.signal, "BUY");
  assert.equal(aapl.marketSession, "closed");
  assert.equal(aapl.executable, false);
  assert.equal(aapl.riskEligible, false);
  assert.match(aapl.riskReason, /closed/);
});

// --- one-order-per-cycle at the cycle level, with a real Executor (dry-run) ---

class MockBroker implements Broker {
  readonly name = "mock-broker";
  submitted: OrderRequest[] = [];
  private account: BrokerAccount = {
    accountNumber: "PA000", equity: 100_000, lastEquity: 100_000, cash: 100_000,
    buyingPower: 400_000, currency: "USD", isPaper: true, fetchedAt: NOW,
  };
  async verifyPaperAccount() { return { ...this.account, fetchedAt: Date.now() }; }
  async getAccount() { return { ...this.account, fetchedAt: Date.now() }; }
  async getPositions(): Promise<BrokerPosition[]> { return []; }
  async getOpenOrders(): Promise<BrokerOrder[]> { return []; }
  async getOrderByClientId() { return null; }
  async submitOrder(req: OrderRequest): Promise<BrokerOrder> {
    this.submitted.push(req);
    return { id: "x", clientOrderId: req.clientOrderId, symbol: req.symbol, side: req.side, qty: req.qty, filledQty: 0, filledAvgPrice: null, status: "accepted", submittedAt: new Date().toISOString() };
  }
  async cancelOrder() {}
}

test("runScanCycle executes at most ONE order per cycle even with many eligible BUYs", async () => {
  const tmpLedger = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "scan-")), "ledger.jsonl");
  const data = new MockData({ "AAA/USD": risingCloses, "BBB/USD": risingCloses, "DDD/USD": risingCloses });
  const entries = [entry("AAA/USD", "crypto"), entry("BBB/USD", "crypto"), entry("DDD/USD", "crypto")];
  const broker = new MockBroker();

  const deps: CycleDeps = {
    entries, data, clockSupplier: openClock, cfg, concurrency: 3, now: NOW,
    broker,
    executor: new Executor(broker, { dryRun: true, ledgerPath: tmpLedger }),
    portfolioLimits: { ...loadPortfolioLimits({} as NodeJS.ProcessEnv), maxOrdersPerCycle: 1 },
    sizingLimits: loadSizingLimits({} as NodeJS.ProcessEnv),
    // Multi-asset base caps: the legacy per-trade defaults (0.01 units / $200)
    // are crypto-micro sized; the portfolio 5% cap ($5k) is the real limit here.
    baseRiskLimits: { maxPositionQty: 1e9, maxTradeNotionalUsd: 1e9, maxDailyLossUsd: 1e9, maxAccountAgeMs: 60_000 },
    fractionable: () => true,
  };

  const result = await runScanCycle(deps);
  assert.equal(result.executed, 1, "exactly one order should be placed this cycle");
  assert.equal(broker.submitted.length, 0, "dry-run submits nothing to the broker");

  const dryRuns = readTradeRecords(tmpLedger).filter((r) => r.status === "dry-run");
  assert.equal(dryRuns.length, 1, "exactly one dry-run order recorded in the ledger");
  // The recorded order carries the v3 metadata.
  assert.equal(dryRuns[0].assetType, "crypto");
  assert.equal(dryRuns[0].timeframe, INTERVAL);
  assert.equal(dryRuns[0].signalAction, "BUY");
  assert.equal(dryRuns[0].marketSession, "open");
});

// --- session-aware equity validation (Increment A regression) ---

class RawData implements MarketDataProvider {
  readonly name = "raw";
  constructor(private readonly c: Candle[]) {}
  async fetchCandles() { return { candles: this.c.map((x) => ({ ...x })), source: "raw" }; }
}

test("equities tolerate structural (overnight/weekend) gaps but still compute a signal", async () => {
  // 50 fresh contiguous candles, then shove the first half far earlier to create a
  // ~800-slot gap (a weekend) between halves — exactly what tripped the scanner Monday.
  const c = candlesFrom([...Array(34).fill(100), 110, ...Array(15).fill(110)]);
  const GAP = INTERVAL_MS * 800;
  for (let i = 0; i < 25; i++) { c[i].openTime -= GAP; c[i].closeTime -= GAP; }
  const rows = await scanAllSymbols({
    entries: [entry("AAPL", "stock")], data: new RawData(c), clockSupplier: openClock, cfg, concurrency: 1, now: NOW,
  });
  assert.equal(rows[0].error, null, "a structural equity gap must not invalidate the series");
  assert.equal(rows[0].dataFresh, true);
  assert.notEqual(rows[0].signal, null);
});

test("equities still fail closed on a STALE feed while the market is open", async () => {
  const stale = candlesFrom(flatCloses.concat(Array(20).fill(100)));
  const OLD = INTERVAL_MS * 100; // newest candle 100 intervals old
  for (const k of stale) { k.openTime -= OLD; k.closeTime -= OLD; }
  const rows = await scanSymbol(entry("AAPL", "stock"), { data: new RawData(stale), clockSupplier: openClock, cfg, now: NOW });
  assert.equal(rows.dataFresh, false, "a stalled feed during open hours must fail closed");
  assert.match(rows.error ?? "", /delayed/);
});
