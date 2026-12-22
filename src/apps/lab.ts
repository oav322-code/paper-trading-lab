import fs from "node:fs";
import path from "node:path";
import type { Candle } from "../core/types.js";
import { loadHistory } from "../marketdata/history.js";
import { loadStockHistory } from "../marketdata/alpacaHistory.js";
import { runStrategyLab, type StrategyLabReport } from "../research/strategyLab.js";
import { canonicalizeSymbol } from "../broker/symbols.js";
import { classifyAssetType, type AssetType } from "../config/watchlist.js";
import { log } from "../core/log.js";

/**
 * Strategy Lab research run (npm run lab:research). Executes the train/
 * validation/test backtest for every research-enabled strategy over cached real
 * candles and writes data/strategy-lab.json for the dashboard. Research only —
 * DRY_RUN and paper safety are untouched; nothing here can place an order.
 */

const HISTORY_DIR = path.resolve("data", "history");

/** Classify a lab symbol so the right historical source is used. */
function assetTypeOf(symbol: string): AssetType {
  try { return classifyAssetType(canonicalizeSymbol(symbol)); } catch { return "unknown"; }
}

/**
 * Read cached history directly (fast, offline); otherwise fetch from the right
 * REAL source by asset type — Binance for crypto, Alpaca for stocks/ETFs. Never
 * fabricates candles.
 */
async function cacheOrDownload(symbol: string, interval: string, years: number): Promise<Candle[]> {
  const p = path.join(HISTORY_DIR, `${symbol}-${interval}-${years}y.json`);
  if (fs.existsSync(p)) {
    const c = JSON.parse(fs.readFileSync(p, "utf8")) as Candle[];
    log(`Strategy Lab: using cached ${c.length} ${interval} candles for ${symbol}`);
    return c;
  }
  const type = assetTypeOf(symbol);
  return type === "crypto" ? loadHistory(symbol, interval, years) : loadStockHistory(symbol, interval, years);
}

export async function runLab(): Promise<StrategyLabReport> {
  // Configurable universe (real Binance-sourced crypto history). Broaden with
  // LAB_SYMBOLS / LAB_INTERVALS to increase observations — never to weaken rules.
  const symbols = (process.env.LAB_SYMBOLS ?? "BTCUSDT,ETHUSDT").split(",").map((s) => s.trim()).filter(Boolean);
  const intervals = (process.env.LAB_INTERVALS ?? "15m,1h").split(",").map((s) => s.trim()).filter(Boolean);
  const years = Number(process.env.LAB_YEARS ?? 5);
  // Asset type is classified per symbol (crypto → Binance history, stock/ETF → Alpaca history).
  const universe = symbols.flatMap((symbol) => intervals.map((interval) => ({ symbol, interval, assetType: assetTypeOf(symbol) })));
  const costPerSidePct = Number(process.env.COST_PER_SIDE_PCT ?? 0.12);
  const minSampleTrades = Number(process.env.MIN_SAMPLE_TRADES ?? 30);

  log(`Strategy Lab research — ${universe.length} market(s) (${symbols.length} symbols × ${intervals.length} timeframes), ${years}y, train/validation/test/holdout 55/15/15/15 + walk-forward + robustness, cost ${costPerSidePct}%/side.`);
  const report = await runStrategyLab({ universe, years, costPerSidePct, minSampleTrades, loadCandles: cacheOrDownload });

  fs.mkdirSync(path.resolve("data"), { recursive: true });
  const archiveDir = path.resolve("data", "research");
  fs.mkdirSync(archiveDir, { recursive: true });
  const latestPath = path.resolve("data", "strategy-lab.json");

  // Preserve any PREVIOUS latest (e.g. the historical 0-positive-OOS baseline) before overwriting.
  if (fs.existsSync(latestPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(latestPath, "utf8"));
      const stamp = (prev.generatedAt ?? new Date().toISOString()).replace(/[:.]/g, "-");
      const archived = path.join(archiveDir, `strategy-lab-${stamp}.json`);
      if (!fs.existsSync(archived)) fs.writeFileSync(archived, JSON.stringify(prev, null, 2));
    } catch { /* keep going — never lose the new run over a bad old file */ }
  }
  // Timestamped snapshot of THIS run (auditable) + the latest pointer the dashboard reads.
  const snap = path.join(archiveDir, `strategy-lab-${report.generatedAt.replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(snap, JSON.stringify(report, null, 2));
  fs.writeFileSync(latestPath, JSON.stringify(report, null, 2));

  const total = report.results.length;
  const sufficient = report.results.filter((r) => r.sufficientSample);
  const positiveOOS = sufficient.filter((r) => r.positiveOutOfSample);
  console.log(`\n=== STRATEGY LAB (schema v${report.schemaVersion}) — ${total} strategy×market combos (research/dry-run only) ===`);
  console.log(`${sufficient.length} had a meaningful out-of-sample sample; of those, ${positiveOOS.length} were positive out-of-sample after costs.`);
  for (const r of report.results.slice(0, 12)) {
    console.log(
      `  ${r.strategyId.padEnd(20)} ${r.symbol} ${r.interval}: OOS ${r.test.metrics.totalReturnPct >= 0 ? "+" : ""}${r.test.metrics.totalReturnPct.toFixed(1)}% ` +
        `Sharpe ${r.test.metrics.sharpe.toFixed(2)} | holdout ${r.holdout.metrics.totalReturnPct.toFixed(1)}% | WF+folds ${r.walkForward.positiveFoldPct.toFixed(0)}% | trades ${r.test.metrics.trades} — ${r.verdict}`
    );
  }
  console.log("\nNo strategy is labeled profitable. Positive out-of-sample only means it earns MORE paper research, not that it has an edge.");
  log(`Wrote ${latestPath} + snapshot ${snap}`);
  return report;
}
