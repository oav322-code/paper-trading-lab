import type { TradeRecord } from "../ledger/tradeLedger.js";

/**
 * Compute descriptive metrics from local ledger records.
 */

export interface RoundTrip {
  strategy: string;
  symbol: string;
  entryTime: string;
  exitTime: string;
  qty: number;
  entryPrice: number;
  exitPrice: number;
  pnlUsd: number;
  returnPct: number;
}

export interface EvidenceMetrics {
  roundTrips: number;
  winRatePct: number;
  avgReturnPct: number;
  totalPnlUsd: number;
  profitFactor: number;
  /** Average $ result per round trip — the expectancy of the system as traded. */
  expectancyUsd: number;
  maxDrawdownUsd: number;
  /** Positive = fills cost money vs. the intended price. */
  avgSlippagePct: number;
  fills: number;
  dryRuns: number;
  rejected: number;
  errors: number;
}

/**
 * FIFO-pairs fills into round trips per strategy+symbol. A buy opens/extends a
 * long that the next sell closes (and vice versa for shorts).
 */
export function pairRoundTrips(records: TradeRecord[]): RoundTrip[] {
  const trips: RoundTrip[] = [];
  const open = new Map<string, TradeRecord[]>();

  for (const record of records) {
    if (record.status !== "filled" || record.fillPrice === null) continue;
    const key = `${record.strategy}|${record.symbol}`;
    const queue = open.get(key) ?? [];
    const first = queue[0];

    if (first && first.side !== record.side) {
      const entry = queue.shift()!;
      const qty = Math.min(entry.qty, record.qty);
      const direction = entry.side === "buy" ? 1 : -1;
      const pnlUsd = direction * (record.fillPrice - entry.fillPrice!) * qty;
      trips.push({
        strategy: record.strategy,
        symbol: record.symbol,
        entryTime: entry.time,
        exitTime: record.time,
        qty,
        entryPrice: entry.fillPrice!,
        exitPrice: record.fillPrice,
        pnlUsd,
        returnPct: (pnlUsd / (entry.fillPrice! * qty)) * 100,
      });
    } else {
      queue.push(record);
    }
    open.set(key, queue);
  }
  return trips;
}

export function slippagePct(record: TradeRecord): number | null {
  if (record.fillPrice === null || record.intendedPrice <= 0) return null;
  const raw = ((record.fillPrice - record.intendedPrice) / record.intendedPrice) * 100;
  return record.side === "buy" ? raw : -raw; // positive = worse than intended
}

export function computeMetrics(records: TradeRecord[]): EvidenceMetrics {
  const trips = pairRoundTrips(records);
  const wins = trips.filter((t) => t.pnlUsd > 0);
  const grossProfit = wins.reduce((a, t) => a + t.pnlUsd, 0);
  const grossLoss = trips.filter((t) => t.pnlUsd < 0).reduce((a, t) => a - t.pnlUsd, 0);

  let peak = 0;
  let cumulative = 0;
  let maxDrawdownUsd = 0;
  for (const t of trips) {
    cumulative += t.pnlUsd;
    peak = Math.max(peak, cumulative);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - cumulative);
  }

  const slippages = records.map(slippagePct).filter((s): s is number => s !== null);

  return {
    roundTrips: trips.length,
    winRatePct: trips.length === 0 ? 0 : (wins.length / trips.length) * 100,
    avgReturnPct: trips.length === 0 ? 0 : trips.reduce((a, t) => a + t.returnPct, 0) / trips.length,
    totalPnlUsd: cumulative,
    profitFactor: grossLoss === 0 ? (grossProfit > 0 ? Infinity : 0) : grossProfit / grossLoss,
    expectancyUsd: trips.length === 0 ? 0 : cumulative / trips.length,
    maxDrawdownUsd,
    avgSlippagePct: slippages.length === 0 ? 0 : slippages.reduce((a, b) => a + b, 0) / slippages.length,
    fills: records.filter((r) => r.status === "filled").length,
    dryRuns: records.filter((r) => r.status === "dry-run").length,
    rejected: records.filter((r) => r.status === "rejected").length,
    errors: records.filter((r) => r.status === "error").length,
  };
}

export function groupByStrategy(records: TradeRecord[]): Map<string, TradeRecord[]> {
  return groupBy(records, (r) => r.strategy);
}

export function groupBySymbol(records: TradeRecord[]): Map<string, TradeRecord[]> {
  return groupBy(records, (r) => r.symbol);
}

export function groupByAssetType(records: TradeRecord[]): Map<string, TradeRecord[]> {
  return groupBy(records, (r) => r.assetType ?? "unknown");
}

/** Generic grouping helper used by every breakdown. */
export function groupBy(records: TradeRecord[], keyOf: (r: TradeRecord) => string): Map<string, TradeRecord[]> {
  const groups = new Map<string, TradeRecord[]>();
  for (const record of records) {
    const key = keyOf(record);
    const group = groups.get(key) ?? [];
    group.push(record);
    groups.set(key, group);
  }
  return groups;
}
