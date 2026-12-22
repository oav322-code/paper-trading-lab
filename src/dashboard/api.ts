import fs from "node:fs";
import path from "node:path";
import { loadConfig, loadRiskLimits } from "../config/config.js";
import { validateCandles, intervalToMs } from "../marketdata/validate.js";
import { computeSignal, crossoverAt, sma } from "../strategies/smaCross.js";
import { AlpacaPaperBroker, loadAlpacaCredentials } from "../broker/alpacaPaper.js";
import { AlpacaStocksData } from "../marketdata/alpacaStocks.js";
import { cryptoProvider } from "../marketdata/crypto.js";
import { createDataRouter } from "../marketdata/router.js";
import { createClockSupplier } from "../marketdata/marketHours.js";
import { canonicalizeSymbol } from "../broker/symbols.js";
import { assessTrade, type TradeIntent } from "../risk/riskManager.js";
import { readTradeRecords, type TradeRecord } from "../ledger/tradeLedger.js";
import {
  computeMetrics,
  groupByStrategy,
  groupBySymbol,
  groupByAssetType,
} from "../research/evidence.js";
import {
  loadWatchlist,
  normalizeSymbol,
  classifyAssetType,
  type AssetType,
} from "../config/watchlist.js";
import { loadPortfolioLimits } from "../risk/portfolioRisk.js";
import { scanAllSymbols } from "../apps/scanner.js";
import { listStrategies } from "../strategies/registry.js";
import { loadAllOutcomes } from "../ledger/memorySource.js";
import { evaluateRules } from "../apps/memoryApp.js";
import { defaultThresholds } from "../ledger/memoryEngine.js";
import type { Candle } from "../core/types.js";
import type { MarketDataProvider } from "../marketdata/types.js";
import { isDryRun, refreshEnvFromFile } from "./envView.js";
import { loopStatus } from "./botController.js";

/** Shared data router (stocks via Alpaca, crypto via Binance) for the dashboard. */
function dashboardDataRouter(): MarketDataProvider {
  const credentials = loadAlpacaCredentials();
  const feed = process.env.ALPACA_DATA_FEED ?? "iex";
  return createDataRouter(new AlpacaStocksData(credentials, feed), cryptoProvider);
}

/** Canonical symbol for DISPLAY — falls back to the raw string (never throws in a view). */
function displaySymbol(raw: string): string {
  try { return canonicalizeSymbol(raw); } catch { return raw; }
}

/** Resolve a request symbol to canonical form + asset type (defaults to config symbol). */
function resolveSymbol(requested: string | undefined, fallback: string): { symbol: string; assetType: AssetType } {
  const canonical = requested ? normalizeSymbol(requested) : normalizeSymbol(fallback);
  const symbol = canonical ?? fallback;
  // Prefer the watchlist's classification (honors :type overrides), else classify.
  const entry = loadWatchlist().entries.find((e) => e.symbol === symbol);
  return { symbol, assetType: entry?.assetType ?? classifyAssetType(symbol) };
}

/**
 * Read-only JSON payload builders for the dashboard API.
 *
 * Security invariants:
 *  - Credentials never leave the server: every payload is built field-by-field
 *    from typed data; nothing serializes process.env or the credentials object.
 *  - All Alpaca traffic goes through the existing AlpacaPaperBroker (paper
 *    host pinned, account verified) — the browser never talks to Alpaca.
 */

const LOG_FILE = path.resolve("data", "trade-watch.log");

// ---------- status ----------

export interface LogMeta {
  lastCycleTime: string | null;
  lastCycleMessage: string | null;
  lastError: string | null;
}

/** Pull the last completed cycle + last error out of trade-watch.log lines. */
export function parseLogMeta(lines: string[]): LogMeta {
  let lastCycleTime: string | null = null;
  let lastCycleMessage: string | null = null;
  let lastError: string | null = null;
  let lastErrorIdx = -1;
  let lastCycleIdx = -1;
  const stamp = /^\[([^\]]+)\]\s*(.*)$/;
  lines.forEach((line, i) => {
    const m = stamp.exec(line);
    if (!m) return;
    if (m[2].startsWith("Final decision:")) {
      lastCycleTime = m[1];
      lastCycleMessage = m[2].replace("Final decision: ", "");
      lastCycleIdx = i;
    } else if (m[2].startsWith("Cycle failed") || m[2].startsWith("BLOCKED:")) {
      lastError = m[2];
      lastErrorIdx = i;
    }
  });
  // An old error that a newer successful cycle superseded is not "current".
  if (lastErrorIdx !== -1 && lastErrorIdx < lastCycleIdx) lastError = null;
  return { lastCycleTime, lastCycleMessage, lastError };
}

export function readLogTail(maxLines = 300): string[] {
  if (!fs.existsSync(LOG_FILE)) return [];
  const text = fs.readFileSync(LOG_FILE, "utf8");
  const lines = text.split("\n").filter((l) => l.trim());
  return lines.slice(-maxLines);
}

export function nextCandleClose(intervalMs: number, now = Date.now()): number {
  return (Math.floor(now / intervalMs) + 1) * intervalMs;
}

export function buildStatus() {
  refreshEnvFromFile();
  const cfg = loadConfig();
  const loop = loopStatus();
  const meta = parseLogMeta(readLogTail());
  const intervalMs = intervalToMs(cfg.interval);
  const dryRun = isDryRun();
  return {
    bot: {
      state: loop.running ? (meta.lastError ? "error" : "running") : "stopped",
      pid: loop.pid,
      managedByDashboard: loop.managedByDashboard,
      uptimeMs: loop.uptimeMs,
      lastCycleTime: meta.lastCycleTime,
      lastCycleMessage: meta.lastCycleMessage,
      lastError: meta.lastError,
      nextCandleClose: nextCandleClose(intervalMs),
    },
    mode: {
      dryRun,
      label: dryRun ? "DRY RUN" : "PAPER TRADING",
      liveTradingPossible: false,
      note: "Live trading is structurally impossible: the broker adapter refuses any host other than paper-api.alpaca.markets and requires a verified PA-prefixed paper account.",
    },
    config: {
      symbol: cfg.symbol,
      interval: cfg.interval,
      fastMA: cfg.fastMA,
      slowMA: cfg.slowMA,
      quantity: cfg.quantity,
      limits: loadRiskLimits(),
    },
  };
}

// ---------- broker (read-only) ----------

export async function buildBroker() {
  refreshEnvFromFile();
  const broker = new AlpacaPaperBroker(loadAlpacaCredentials());
  const account = await broker.verifyPaperAccount();
  const [positions, openOrders] = await Promise.all([broker.getPositions(), broker.getOpenOrders()]);
  return {
    account: {
      accountNumber: account.accountNumber,
      status: account.isPaper ? "PAPER (verified)" : "UNVERIFIED",
      cash: account.cash,
      buyingPower: account.buyingPower,
      portfolioValue: account.equity,
      lastEquity: account.lastEquity,
      currency: account.currency,
      fetchedAt: account.fetchedAt,
    },
    // Display broker symbols in the internal canonical format (BTCUSD → BTC/USD).
    positions: positions.map((p) => ({ ...p, symbol: displaySymbol(p.symbol) })),
    openOrders: openOrders.map((o) => ({ ...o, symbol: displaySymbol(o.symbol) })),
  };
}

// ---------- market + chart ----------

export async function buildMarket(requestedSymbol?: string) {
  refreshEnvFromFile();
  const cfg = loadConfig();
  const { symbol, assetType } = resolveSymbol(requestedSymbol, cfg.symbol);
  const lookback = Math.max(cfg.slowMA + 3, 150);
  const { candles, source } = await dashboardDataRouter().fetchCandles(symbol, cfg.interval, lookback);
  const validation = validateCandles(candles, cfg.interval, { minCandles: cfg.slowMA + 3 });
  const signal = validation.valid ? computeSignal(candles, cfg.fastMA, cfg.slowMA) : null;

  const closes = candles.map((c) => c.close);
  const series = candles.map((c: Candle, i: number) => ({
    time: Math.floor(c.openTime / 1000),
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    fastMA: i >= cfg.fastMA - 1 ? sma(closes, cfg.fastMA, i) : null,
    slowMA: i >= cfg.slowMA - 1 ? sma(closes, cfg.slowMA, i) : null,
  }));

  const markers = candles
    .map((c, i) => ({ cross: crossoverAt(candles, i, cfg.fastMA, cfg.slowMA), c }))
    .filter((m) => m.cross !== null)
    .map((m) => ({ time: Math.floor(m.c.openTime / 1000), action: m.cross as "BUY" | "SELL", price: m.c.close }));

  const closed = candles.filter((c) => c.closeTime <= Date.now());
  const lastClosed = closed[closed.length - 1] ?? null;

  return {
    symbol,
    assetType,
    interval: cfg.interval,
    source,
    latestPrice: candles[candles.length - 1].close,
    lastClosedCandleTime: lastClosed ? lastClosed.closeTime : null,
    fastPeriod: cfg.fastMA,
    slowPeriod: cfg.slowMA,
    fastMA: series[series.length - 1]?.fastMA ?? null,
    slowMA: series[series.length - 1]?.slowMA ?? null,
    signal,
    dataValid: validation.valid,
    dataProblems: validation.valid ? [] : validation.problems,
    candles: series,
    markers,
  };
}

// ---------- market scanner (read-only, cached) ----------

let scannerCache: { at: number; payload: unknown } | null = null;
const SCANNER_CACHE_MS = 8_000;

export async function buildScanner() {
  refreshEnvFromFile();
  if (scannerCache && Date.now() - scannerCache.at < SCANNER_CACHE_MS) return scannerCache.payload;

  const cfg = loadConfig();
  const { entries, problems } = loadWatchlist();
  const credentials = loadAlpacaCredentials();
  const rows = await scanAllSymbols({
    entries,
    data: dashboardDataRouter(),
    clockSupplier: createClockSupplier(credentials),
    cfg,
    concurrency: Math.max(1, Number(process.env.SCAN_CONCURRENCY ?? 3)),
  });
  const payload = {
    interval: cfg.interval,
    fastPeriod: cfg.fastMA,
    slowPeriod: cfg.slowMA,
    watchlistProblems: problems,
    rows,
  };
  scannerCache = { at: Date.now(), payload };
  return payload;
}

// ---------- portfolio ----------

export async function buildPortfolio() {
  refreshEnvFromFile();
  const broker = new AlpacaPaperBroker(loadAlpacaCredentials());
  const account = await broker.verifyPaperAccount();
  const [positions, openOrders] = await Promise.all([broker.getPositions(), broker.getOpenOrders()]);
  const limits = loadPortfolioLimits();

  const totalExposure = positions.reduce((a, p) => a + Math.abs(p.marketValue), 0);
  const equity = account.equity;
  const totalExposurePct = equity > 0 ? (totalExposure / equity) * 100 : 0;
  const dailyPnl = account.equity - account.lastEquity;

  const symbolCapUsd = (equity * limits.maxSymbolAllocPct) / 100;
  const bySymbol = positions.map((p) => {
    const exposurePct = equity > 0 ? (Math.abs(p.marketValue) / equity) * 100 : 0;
    return {
      symbol: displaySymbol(p.symbol), // canonical display (BTCUSD → BTC/USD)
      side: p.side,
      qty: p.qty,
      marketValue: p.marketValue,
      avgEntryPrice: p.avgEntryPrice,
      exposurePct,
      allocCapPct: limits.maxSymbolAllocPct,
      overCapPct: Math.max(0, exposurePct - limits.maxSymbolAllocPct),
      overCapUsd: Math.max(0, Math.abs(p.marketValue) - symbolCapUsd),
      unrealizedPnl: p.unrealizedPnl,
    };
  });

  return {
    equity,
    dailyPnl,
    dailyPnlPct: account.lastEquity > 0 ? (dailyPnl / account.lastEquity) * 100 : 0,
    positionsUsed: positions.length,
    positionCapacity: limits.maxOpenPositions,
    remainingCapacity: Math.max(limits.maxOpenPositions - positions.length, 0),
    totalExposure,
    totalExposurePct,
    totalExposureCapPct: limits.maxTotalExposurePct,
    symbolCapUsd,
    bySymbol,
    openOrders: openOrders.map((o) => ({ ...o, symbol: displaySymbol(o.symbol) })),
    limits,
    usage: {
      positions: { used: positions.length, max: limits.maxOpenPositions },
      totalExposurePct: { used: totalExposurePct, max: limits.maxTotalExposurePct },
    },
  };
}

// ---------- risk ----------

export async function buildRisk() {
  refreshEnvFromFile();
  const cfg = loadConfig();
  const broker = new AlpacaPaperBroker(loadAlpacaCredentials());
  const account = await broker.verifyPaperAccount();
  const positions = await broker.getPositions();
  const { candles } = await dashboardDataRouter().fetchCandles(cfg.symbol, cfg.interval, Math.max(cfg.slowMA + 3, 60));
  const validation = validateCandles(candles, cfg.interval, { minCandles: cfg.slowMA + 3 });
  const signal = validateCandles(candles, cfg.interval, { minCandles: cfg.slowMA + 3 }).valid
    ? computeSignal(candles, cfg.fastMA, cfg.slowMA)
    : null;

  // Assess the trade the bot WOULD propose right now. On HOLD there is no live
  // intent, so a hypothetical BUY at the current price shows the gate state.
  const hypothetical = signal === null || signal.action === "HOLD";
  const side = signal && signal.action === "SELL" ? "sell" : "buy";
  const intent: TradeIntent = {
    symbol: cfg.symbol,
    side,
    qty: cfg.quantity,
    intendedPrice: signal ? signal.price : candles[candles.length - 1].close,
    strategy: `sma-cross-${cfg.fastMA}-${cfg.slowMA}`,
    reason: hypothetical ? "dashboard hypothetical check (no live signal)" : signal!.reason,
    signalTime: signal ? signal.time : candles[candles.length - 1].closeTime,
  };
  const assessment = assessTrade(intent, { account, positions, dataValid: validation.valid, limits: loadRiskLimits() });

  const recentRejections = readTradeRecords()
    .filter((r) => r.status === "rejected")
    .slice(-10)
    .reverse()
    .map((r) => ({ time: r.time, symbol: r.symbol, side: r.side, reason: r.riskResult }));

  return {
    hypothetical,
    intent: { symbol: intent.symbol, side: intent.side, qty: intent.qty, intendedPrice: intent.intendedPrice },
    approved: assessment.approved,
    reason: assessment.reason,
    checks: assessment.checks,
    recentRejections,
  };
}

// ---------- trade history ----------

export interface LedgerFilters {
  action?: string; // "buy" | "sell"
  status?: string; // rejected | dry-run | error | submitted | filled | ...
  result?: string; // "win" | "loss" (needs pnl)
  from?: string; // ISO date
  to?: string; // ISO date
}

export function filterRecords(records: TradeRecord[], f: LedgerFilters): TradeRecord[] {
  return records.filter((r) => {
    if (f.action && r.side !== f.action) return false;
    if (f.status && r.status !== f.status) return false;
    if (f.result === "win" && !(r.pnl !== null && r.pnl > 0)) return false;
    if (f.result === "loss" && !(r.pnl !== null && r.pnl < 0)) return false;
    if (f.from && r.time < f.from) return false;
    if (f.to && r.time > `${f.to}~`) return false; // "~" sorts after any time suffix on that date
    return true;
  });
}

export function buildLedger(filters: LedgerFilters) {
  const all = readTradeRecords();
  const filtered = filterRecords(all, filters);
  return {
    total: all.length,
    matching: filtered.length,
    records: filtered.slice(-500).reverse(),
  };
}

// ---------- evidence ----------

export function buildEvidence() {
  const records = readTradeRecords();
  const overall = computeMetrics(records);
  const breakdown = (groups: Map<string, TradeRecord[]>, keyName: string) =>
    [...groups].map(([key, group]) => ({ [keyName]: key, metrics: computeMetrics(group) }));
  return {
    totalDecisions: records.length,
    submittedPaperTrades: records.filter((r) => r.status === "submitted" || r.status === "filled").length,
    overall,
    byStrategy: breakdown(groupByStrategy(records), "strategy"),
    bySymbol: breakdown(groupBySymbol(records), "symbol"),
    byAssetType: breakdown(groupByAssetType(records), "assetType"),
    sampleWarning:
      overall.roundTrips < 30
        ? `${overall.roundTrips} round trip(s) is far too small a sample to conclude anything.`
        : null,
  };
}

// ---------- strategy lab (research, read-only) ----------

export function buildStrategyLab() {
  const strategies = listStrategies().map((e) => ({
    id: e.module.id,
    version: e.module.version,
    label: e.module.label,
    description: e.module.description,
    kind: e.module.kind,
    enabledForResearch: e.enabledForResearch,
    enabledForPaper: e.enabledForPaper, // always false — no path to true
    researchOnly: e.researchOnly,
    params: e.params,
  }));
  const reportPath = path.resolve("data", "strategy-lab.json");
  let report: unknown = null;
  if (fs.existsSync(reportPath)) {
    try { report = JSON.parse(fs.readFileSync(reportPath, "utf8")); } catch { report = null; }
  }
  return {
    strategies,
    modifiers: ["volatility-filter", "volume-confirmation", "market-regime", "liquidity-spread", "session"],
    report,
    note: "Research / dry-run only. No strategy here is enabled for paper execution and none can be from this dashboard.",
  };
}

// ---------- memory & learnings (read-only) ----------

export function buildMemory() {
  const t = defaultThresholds();
  const { outcomes, excluded } = loadAllOutcomes();
  const rules = evaluateRules(outcomes, t);
  const byDecision = (k: string) => rules.filter((r) => r.decision.decision === k).map((r) => r.decision);
  const skip = byDecision("SKIP"), warn = byDecision("WARN"), insufficient = byDecision("INSUFFICIENT_EVIDENCE"), clear = byDecision("ALLOW");
  const learningsPath = path.resolve("data", "learnings.md");
  const learnings = fs.existsSync(learningsPath) ? fs.readFileSync(learningsPath, "utf8") : "";
  return {
    status: skip.length ? `${skip.length} active SKIP rule(s)` : warn.length ? `${warn.length} warning-only rule(s)` : "insufficient evidence — no rules",
    thresholds: t,
    counts: { outcomes: outcomes.length, excluded: excluded.length, skip: skip.length, warn: warn.length, insufficient: insufficient.length, clear: clear.length },
    activeSkip: skip,
    warningOnly: warn,
    insufficient,
    clear,
    exclusions: excluded,
    comparison: {
      wouldSkip: skip.length,
      note: skip.length === 0
        ? "Memory currently has no SKIP rules — on the available evidence it would not skip any setup, and the sample is too small to conclude memory helps. Run `npm run replay:compare` for the full raw-vs-memory table."
        : `Memory has ${skip.length} SKIP rule(s). Run \`npm run replay:compare\` for the raw-vs-memory table.`,
    },
    learnings,
    resetNote: "Memory reset is CLI-gated: `npm run memory:reset CONFIRM` (archives derived memory first; the canonical trade-ledger.jsonl is NEVER deleted). Memory can only ALLOW/WARN/SKIP — it can never enable paper execution, submit orders, or bypass risk.",
    lastRefresh: new Date().toISOString(),
  };
}
