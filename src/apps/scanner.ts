import type { MarketDataProvider } from "../marketdata/types.js";
import type { Broker, BrokerAccount, BrokerOrder, BrokerPosition } from "../broker/types.js";
import type { MarketClock, MarketSession } from "../marketdata/marketHours.js";
import type { AssetType, WatchlistEntry } from "../config/watchlist.js";
import type { BotConfig } from "../core/types.js";
import { validateCandles } from "../marketdata/validate.js";
import { computeSignal } from "../strategies/smaCross.js";
import { sma } from "../strategies/smaCross.js";
import { sessionFor } from "../marketdata/marketHours.js";
import { assessTrade, type RiskAssessment, type TradeIntent } from "../risk/riskManager.js";
import { loadRiskLimits } from "../config/config.js";
import { findPosition } from "../broker/symbols.js";
import {
  assessPortfolioTrade,
  loadPortfolioLimits,
  availableToClose,
  type PortfolioContext,
  type PortfolioLimits,
} from "../risk/portfolioRisk.js";
import { sizePosition, loadSizingLimits, type SizingLimits } from "../execution/sizing.js";
import { Executor } from "../execution/executor.js";
import { consultMemory } from "../ledger/adaptiveFilter.js";
import { log } from "../core/log.js";

/**
 * Multi-symbol market scanner. Each symbol is scanned in COMPLETE ISOLATION —
 * its own data fetch, validation, MAs, signal, and risk view — so one symbol's
 * outcome or failure can never leak into another's. A failed data fetch is
 * recorded on that symbol's row and the scan continues.
 *
 * At most ONE eligible signal per cycle is turned into a (dry-run by default)
 * order, honoring the portfolio one-order-per-cycle cap. Nothing here can
 * bypass DRY_RUN or the pinned paper adapters.
 */

export type Trend = "up" | "down" | "flat";

export interface ScanRow {
  symbol: string;
  assetType: AssetType;
  source: string | null;
  latestPrice: number | null;
  lastClosedCandleTime: number | null;
  dataAgeMs: number | null;
  dataFresh: boolean;
  fastPeriod: number;
  slowPeriod: number;
  fastMA: number | null;
  slowMA: number | null;
  signal: "BUY" | "SELL" | "HOLD" | null;
  signalReason: string | null;
  trend: Trend | null;
  marketSession: MarketSession;
  executable: boolean;
  riskEligible: boolean;
  riskReason: string;
  error: string | null;
}

export interface ScannerDeps {
  entries: WatchlistEntry[];
  data: MarketDataProvider;
  clockSupplier: () => Promise<MarketClock | null>;
  cfg: BotConfig;
  concurrency: number;
  now?: number;
}

/** Run an async mapper over items with a fixed concurrency ceiling. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

function trendOf(fast: number | null, slow: number | null): Trend | null {
  if (fast === null || slow === null) return null;
  if (fast > slow) return "up";
  if (fast < slow) return "down";
  return "flat";
}

/**
 * Scan ONE symbol. Never throws — a data/validation failure returns a row with
 * `error` set so the caller can keep scanning the rest of the watchlist.
 */
export async function scanSymbol(
  entry: WatchlistEntry,
  deps: Pick<ScannerDeps, "data" | "clockSupplier" | "cfg" | "now">
): Promise<ScanRow> {
  const now = deps.now ?? Date.now();
  const { cfg } = deps;
  const base: ScanRow = {
    symbol: entry.symbol,
    assetType: entry.assetType,
    source: null,
    latestPrice: null,
    lastClosedCandleTime: null,
    dataAgeMs: null,
    dataFresh: false,
    fastPeriod: cfg.fastMA,
    slowPeriod: cfg.slowMA,
    fastMA: null,
    slowMA: null,
    signal: null,
    signalReason: null,
    trend: null,
    marketSession: "unknown",
    executable: false,
    riskEligible: false,
    riskReason: "not evaluated",
    error: null,
  };

  // Market session is independent of data — resolve it even if data fails.
  let clock: MarketClock | null = null;
  try {
    clock = await deps.clockSupplier();
  } catch {
    clock = null; // default deny — sessionFor(null) ⇒ unknown
  }
  const marketSession = sessionFor(entry.assetType, clock, now);
  base.marketSession = marketSession;

  try {
    const limit = Math.max(cfg.slowMA + 3, 150);
    const { candles, source } = await deps.data.fetchCandles(entry.symbol, cfg.interval, limit);
    // Validation profile by asset type. Crypto trades 24/7, so gaps and
    // staleness are genuine faults (strict defaults). Equity intraday bars have
    // structural overnight/weekend gaps and legitimately stop updating when the
    // market is closed — so gaps are tolerated, and staleness is only enforced
    // while the session is OPEN (a stalled feed mid-session is still a fault).
    const validation =
      entry.assetType === "crypto"
        ? validateCandles(candles, cfg.interval, { minCandles: cfg.slowMA + 3, now })
        : validateCandles(candles, cfg.interval, {
            minCandles: cfg.slowMA + 3,
            now,
            // Intraday equity bars ALWAYS have structural gaps (overnight, weekends,
            // holidays), so the gap count must not disqualify them. Safety instead
            // comes from: minCandles (enough data), and staleness — enforced only
            // while the session is OPEN, which catches a stalled/broken live feed.
            maxGaps: Number.MAX_SAFE_INTEGER,
            maxStaleIntervals: marketSession === "open" ? 2 : Number.MAX_SAFE_INTEGER,
          });
    base.source = source;
    base.latestPrice = candles[candles.length - 1]?.close ?? null;

    const closed = candles.filter((c) => c.closeTime <= now);
    const lastClosed = closed[closed.length - 1] ?? null;
    base.lastClosedCandleTime = lastClosed ? lastClosed.closeTime : null;
    base.dataAgeMs = lastClosed ? now - lastClosed.closeTime : null;
    base.dataFresh = validation.valid;

    if (!validation.valid) {
      base.error = `data invalid: ${validation.problems.join("; ")}`;
      base.riskReason = "market data failed validation — not eligible";
      return base;
    }

    const closes = candles.map((c) => c.close);
    const i = candles.length - 1;
    base.fastMA = sma(closes, cfg.fastMA, i);
    base.slowMA = sma(closes, cfg.slowMA, i);
    base.trend = trendOf(base.fastMA, base.slowMA);

    const signal = computeSignal(candles, cfg.fastMA, cfg.slowMA);
    base.signal = signal.action;
    base.signalReason = signal.reason;

    // Executable = asset type confirmed AND session tradable for that type.
    const sessionTradable = entry.assetType === "crypto" ? marketSession === "open" : marketSession === "open";
    base.executable = entry.assetType !== "unknown" && sessionTradable;

    if (signal.action === "HOLD") {
      base.riskReason = "HOLD — no actionable signal";
    } else if (!base.executable) {
      base.riskReason =
        entry.assetType === "unknown"
          ? "asset type unconfirmed — never executable"
          : marketSession === "unknown"
            ? "market session unconfirmed — not executable"
            : "market closed — signal recorded but not executable now";
    } else {
      base.riskEligible = true;
      base.riskReason = `eligible: ${signal.action} signal during tradable session`;
    }
    return base;
  } catch (err) {
    base.error = err instanceof Error ? err.message : String(err);
    base.riskReason = `data request failed — ${base.error}`;
    log(`Scan ${entry.symbol}: data request failed (continuing): ${base.error}`);
    return base;
  }
}

/** Scan every configured symbol with bounded concurrency. Isolated per symbol. */
export async function scanAllSymbols(deps: ScannerDeps): Promise<ScanRow[]> {
  return mapPool(deps.entries, deps.concurrency, (entry) =>
    scanSymbol(entry, { data: deps.data, clockSupplier: deps.clockSupplier, cfg: deps.cfg, now: deps.now })
  );
}

export interface CycleDeps extends ScannerDeps {
  broker: Broker;
  executor: Executor;
  portfolioLimits: PortfolioLimits;
  sizingLimits: SizingLimits;
  /** Base 8-check limits; defaults to loadRiskLimits() (env-driven). */
  baseRiskLimits?: ReturnType<typeof loadRiskLimits>;
  /** Whether the symbol supports fractional orders (equities); crypto always fractional. */
  fractionable?: (symbol: string) => boolean;
}

export interface CycleResult {
  rows: ScanRow[];
  executed: number;
  actions: string[];
}

/**
 * One full scan cycle: scan all symbols, then attempt AT MOST ONE order from
 * the eligible actionable signals (respecting the one-order-per-cycle cap).
 * Every attempt runs the base 8 checks + portfolio checks + risk sizing before
 * the executor (which is dry-run by default and never bypasses DRY_RUN).
 */
export async function runScanCycle(deps: CycleDeps): Promise<CycleResult> {
  const rows = await scanAllSymbols(deps);
  const actions: string[] = [];
  let ordersThisCycle = 0;

  // Snapshot portfolio state ONCE for the whole cycle.
  let account: BrokerAccount | null = null;
  let positions: BrokerPosition[] | null = null;
  let openOrders: BrokerOrder[] | null = null;
  try {
    account = await deps.broker.verifyPaperAccount();
    positions = await deps.broker.getPositions();
    openOrders = await deps.broker.getOpenOrders();
  } catch (err) {
    log(`Scan cycle: portfolio snapshot unavailable (${err instanceof Error ? err.message : String(err)}) — no orders this cycle`);
  }

  const candidates = rows.filter((r) => r.riskEligible && (r.signal === "BUY" || r.signal === "SELL"));

  const strategyName = `sma-cross-${deps.cfg.fastMA}-${deps.cfg.slowMA}`;
  for (const row of candidates) {
    if (ordersThisCycle >= deps.portfolioLimits.maxOrdersPerCycle) break;
    const entry = deps.entries.find((e) => e.symbol === row.symbol)!;
    const price = row.latestPrice ?? 0;
    const signalTime = row.lastClosedCandleTime ?? deps.now ?? Date.now();
    const metadata = {
      assetType: entry.assetType,
      marketSession: row.marketSession,
      timeframe: deps.cfg.interval,
      signalAction: row.signal ?? undefined,
    };

    // Each candidate is isolated: a fail-closed symbol error rejects/skips that
    // one symbol and the cycle continues with the rest.
    try {
      let qty: number;

      if (row.signal === "BUY") {
        // Memory filter applies to ENTRIES only — an exit must never be blocked.
        const memory = consultMemory(row.symbol, "BUY");
        if (memory.block) {
          actions.push(`${row.symbol}: memory SKIP — ${memory.reason}`);
          continue;
        }
        // Existing exposure matched on CANONICAL symbol (crypto-safe) so sizing
        // subtracts what we already hold before allowing more.
        const existing = positions ? findPosition(positions, row.symbol) : undefined;
        const sizing = sizePosition({
          price,
          equity: account?.equity ?? 0,
          buyingPower: account?.buyingPower ?? 0,
          existingSymbolExposure: Math.abs(existing?.marketValue ?? 0),
          assetType: entry.assetType,
          fractionable: deps.fractionable ? deps.fractionable(row.symbol) : entry.assetType === "crypto",
          limits: deps.sizingLimits,
        });
        if (sizing.qty <= 0) {
          actions.push(`${row.symbol}: not sized — ${sizing.reason}`);
          continue;
        }
        qty = sizing.qty;
      } else {
        // SELL = long-only CLOSE. Cap to the actual closeable long; if there is
        // nothing to close, record a clear rejection and NEVER submit a short.
        const closeable = availableToClose(row.symbol, positions ?? [], openOrders ?? []);
        if (closeable.qty <= 0) {
          const rejected: RiskAssessment = {
            approved: false,
            checks: [{ name: "sell-closes-long", passed: false, detail: closeable.reason }],
            reason: `REJECTED by sell-closes-long: ${closeable.reason}`,
          };
          await deps.executor.execute(
            { symbol: row.symbol, side: "sell", qty: 0, intendedPrice: price, strategy: strategyName, reason: row.signalReason ?? "scan signal", signalTime },
            rejected,
            metadata
          );
          actions.push(`${row.symbol}: SELL not executed — ${closeable.reason}`);
          continue;
        }
        qty = closeable.qty;
      }

      const intent: TradeIntent = {
        symbol: row.symbol,
        side: row.signal === "BUY" ? "buy" : "sell",
        qty,
        intendedPrice: price,
        strategy: strategyName,
        reason: row.signalReason ?? "scan signal",
        signalTime,
      };

      const portfolioCtx: PortfolioContext = {
        account,
        positions,
        openOrders,
        assetType: entry.assetType,
        marketSession: row.marketSession,
        ordersThisCycle,
        limits: deps.portfolioLimits,
      };
      const assessment = assessPortfolioTrade(
        intent,
        { account, positions, dataValid: row.dataFresh, limits: deps.baseRiskLimits ?? loadRiskLimits() },
        portfolioCtx
      );

      const result = await deps.executor.execute(intent, assessment, metadata);
      actions.push(`${row.symbol}: ${result.message}`);
      // A submitted/dry-run order consumes the cycle's single-order budget; a
      // rejection does not, so the next candidate still gets a fair evaluation.
      if (result.status === "dry-run" || result.status === "submitted" || result.status === "filled") {
        ordersThisCycle++;
      }
    } catch (err) {
      actions.push(`${row.symbol}: skipped (fail-closed) — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (candidates.length === 0) actions.push("no eligible actionable signals this cycle");
  return { rows, executed: ordersThisCycle, actions };
}
