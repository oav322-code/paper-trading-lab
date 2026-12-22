import type { StructuredSignal, StrategyAction } from "./framework.js";

/**
 * RESEARCH-ONLY arbitration. Given the structured signals several strategies
 * produced for the same symbol/candle, it de-duplicates, tallies agreement,
 * and flags conflicts. It NEVER converts the result into an order or a trade
 * intent — during this phase the output is recorded for research only.
 */

export interface ArbitrationResult {
  symbol: string;
  timeframe: string;
  timestamp: number;
  /** De-duplicated signals (one per strategy id). */
  signals: StructuredSignal[];
  tally: Record<StrategyAction, string[]>;
  /** Majority action, or "conflict" when BUY and SELL both appear, or "none". */
  consensus: StrategyAction | "conflict" | "none";
  /** Fraction of strategies backing the majority action (0..1). */
  agreement: number;
  conflicting: boolean;
  /** Strength-weighted lean for research context only. */
  weightedLean: number; // >0 net-bullish, <0 net-bearish
  note: string;
}

export function arbitrate(signals: StructuredSignal[]): ArbitrationResult {
  // De-duplicate by strategy id (a strategy contributes at most one signal).
  const byId = new Map<string, StructuredSignal>();
  for (const s of signals) byId.set(s.strategyId, s);
  const deduped = [...byId.values()];

  const tally: Record<StrategyAction, string[]> = { BUY: [], SELL: [], HOLD: [], SKIP: [] };
  let weightedLean = 0;
  for (const s of deduped) {
    tally[s.action].push(s.strategyId);
    if (s.action === "BUY") weightedLean += s.strength;
    else if (s.action === "SELL") weightedLean -= s.strength;
  }

  const conflicting = tally.BUY.length > 0 && tally.SELL.length > 0;
  const counts: [StrategyAction, number][] = [
    ["BUY", tally.BUY.length], ["SELL", tally.SELL.length], ["HOLD", tally.HOLD.length], ["SKIP", tally.SKIP.length],
  ];
  counts.sort((a, b) => b[1] - a[1]);
  const total = deduped.length || 1;
  const [topAction, topCount] = counts[0];

  let consensus: ArbitrationResult["consensus"];
  if (deduped.length === 0) consensus = "none";
  else if (conflicting) consensus = "conflict";
  else consensus = topAction;

  return {
    symbol: deduped[0]?.symbol ?? "",
    timeframe: deduped[0]?.timeframe ?? "",
    timestamp: deduped[0]?.timestamp ?? 0,
    signals: deduped,
    tally,
    consensus,
    agreement: topCount / total,
    conflicting,
    weightedLean,
    note: "RESEARCH ONLY — this arbitration is recorded for analysis and is never converted into an order during this phase.",
  };
}
