import type { BotConfig } from "../core/types.js";
import { loadWatchlist } from "../config/watchlist.js";
import { loadAlpacaCredentials, AlpacaPaperBroker } from "../broker/alpacaPaper.js";
import { AlpacaStocksData } from "../marketdata/alpacaStocks.js";
import { cryptoProvider } from "../marketdata/crypto.js";
import { createDataRouter } from "../marketdata/router.js";
import { createClockSupplier } from "../marketdata/marketHours.js";
import { loadPortfolioLimits } from "../risk/portfolioRisk.js";
import { loadSizingLimits } from "../execution/sizing.js";
import { Executor } from "../execution/executor.js";
import { intervalToMs } from "../marketdata/validate.js";
import { log } from "../core/log.js";
import {
  runScanCycle,
  scanAllSymbols,
  type CycleDeps,
  type ScannerDeps,
} from "./scanner.js";

/**
 * Wires the real adapters into scanner dependencies. Read-only data adapters
 * plus the pinned paper broker; the executor is DRY-RUN by default (only
 * DRY_RUN=false, a deliberate opt-in, allows paper submission).
 */
export function buildScannerDeps(cfg: BotConfig): { scan: ScannerDeps; cycle: CycleDeps; dryRun: boolean } {
  const { entries, problems } = loadWatchlist();
  for (const p of problems) log(`Watchlist: skipping ${p}`);
  if (entries.length === 0) throw new Error("Watchlist is empty after validation — set WATCHLIST to valid symbols.");

  const credentials = loadAlpacaCredentials();
  const feed = process.env.ALPACA_DATA_FEED ?? "iex";
  const stocks = new AlpacaStocksData(credentials, feed);
  const data = createDataRouter(stocks, cryptoProvider);
  const clockSupplier = createClockSupplier(credentials);
  const broker = new AlpacaPaperBroker(credentials);
  const dryRun = (process.env.DRY_RUN ?? "true").toLowerCase() !== "false";
  const concurrency = Math.max(1, Number(process.env.SCAN_CONCURRENCY ?? 3));
  const equityFractionable = (process.env.EQUITY_FRACTIONABLE ?? "true").toLowerCase() !== "false";

  const scan: ScannerDeps = { entries, data, clockSupplier, cfg, concurrency };
  const cycle: CycleDeps = {
    ...scan,
    broker,
    executor: new Executor(broker, { dryRun }),
    portfolioLimits: loadPortfolioLimits(),
    sizingLimits: loadSizingLimits(),
    fractionable: (symbol) => (symbol.includes("/") ? true : equityFractionable),
  };
  return { scan, cycle, dryRun };
}

/** One-shot scan of the whole watchlist with no order attempt (npm run market:scan). */
export async function marketScan(cfg: BotConfig): Promise<void> {
  const { scan } = buildScannerDeps(cfg);
  log(`market:scan — ${scan.entries.length} symbols on ${cfg.interval}, concurrency ${scan.concurrency}`);
  const rows = await scanAllSymbols(scan);
  for (const r of rows) {
    const ma = r.fastMA !== null && r.slowMA !== null ? `9MA ${r.fastMA.toFixed(2)} / 21MA ${r.slowMA.toFixed(2)}` : "MA n/a";
    const price = r.latestPrice !== null ? `$${r.latestPrice.toFixed(2)}` : "price n/a";
    log(
      `${r.symbol.padEnd(8)} [${r.assetType}] ${price} ${ma} → ${r.signal ?? "—"} ` +
        `(${r.marketSession}, ${r.executable ? "executable" : "not executable"}) ${r.error ? `ERROR: ${r.error}` : ""}`
    );
  }
}

/**
 * Continuous multi-symbol scan loop (npm run market:watch). Runs one full
 * cycle shortly after each candle close. DRY-RUN by default; at most one order
 * per cycle; a failed cycle is logged and the loop continues.
 */
export async function marketWatch(cfg: BotConfig): Promise<void> {
  const { cycle, dryRun } = buildScannerDeps(cfg);
  const intervalMs = intervalToMs(cfg.interval);
  const pollMs = Math.max(30_000, Math.min(intervalMs / 4, 120_000));
  log(
    `market:watch — ${cycle.entries.length} symbols on ${cfg.interval}, mode ${dryRun ? "DRY-RUN (no orders)" : "PAPER (paper orders possible)"}, ` +
      `poll ${(pollMs / 1000).toFixed(0)}s. Ctrl+C to stop.`
  );

  let lastCycleCandle = 0;
  const tick = async () => {
    const currentCandle = Math.floor(Date.now() / intervalMs);
    if (currentCandle === lastCycleCandle) return;
    lastCycleCandle = currentCandle;
    try {
      const result = await runScanCycle(cycle);
      for (const a of result.actions) log(`  ${a}`);
      log(`Cycle complete: ${result.executed} order(s) this cycle across ${result.rows.length} symbols.`);
    } catch (err) {
      log(`Scan cycle failed (loop continues, nothing retried): ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  await tick();
  setInterval(tick, pollMs);
}
