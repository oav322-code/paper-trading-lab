import { readTradeRecords, type TradeRecord } from "../ledger/tradeLedger.js";
import {
  computeMetrics,
  groupByStrategy,
  groupBySymbol,
  groupByAssetType,
  type EvidenceMetrics,
} from "../research/evidence.js";
import { log } from "../core/log.js";

function fmt(m: EvidenceMetrics): string[] {
  const pf = m.profitFactor === Infinity ? "inf" : m.profitFactor.toFixed(2);
  return [
    `  round trips : ${m.roundTrips} (fills ${m.fills}, dry-runs ${m.dryRuns}, rejected ${m.rejected}, errors ${m.errors})`,
    `  win rate    : ${m.winRatePct.toFixed(1)}%`,
    `  avg return  : ${m.avgReturnPct.toFixed(3)}% per round trip`,
    `  total P/L   : $${m.totalPnlUsd.toFixed(2)} | expectancy $${m.expectancyUsd.toFixed(2)}/trade`,
    `  profit factor: ${pf} | max drawdown $${m.maxDrawdownUsd.toFixed(2)}`,
    `  avg slippage: ${m.avgSlippagePct.toFixed(4)}% (positive = fills worse than intended)`,
  ];
}

/** Evidence report (npm run evidence) — research mode, read-only. */
export function evidenceReport(): void {
  console.log("\n=== EVIDENCE REPORT — research phase, not profit-seeking ===");
  console.log(
    "This report summarizes local ledger entries. Historical results do not predict future returns."
  );

  const records = readTradeRecords();
  if (records.length === 0) {
    log("Trade ledger is empty — no evidence yet. Run trade:once (dry-run by default) to start collecting.");
    return;
  }

  console.log("— All strategies combined —");
  for (const line of fmt(computeMetrics(records))) console.log(line);

  const section = (title: string, groups: Map<string, TradeRecord[]>): void => {
    console.log(`\n=== ${title} ===`);
    for (const [key, group] of groups) {
      console.log(`\n— ${key} —`);
      for (const line of fmt(computeMetrics(group))) console.log(line);
    }
  };

  section("By strategy", groupByStrategy(records));
  section("By symbol", groupBySymbol(records));
  section("By asset type (stocks vs ETFs vs crypto)", groupByAssetType(records));

  const overall = computeMetrics(records);
  if (overall.roundTrips < 30) {
    console.log(
      `\nNOTE: ${overall.roundTrips} round trip(s) is far too small a sample to conclude anything. ` +
        "Keep collecting; do not treat any of the numbers above as an edge."
    );
  }
  console.log("");
}
