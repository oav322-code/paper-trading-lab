/**
 * Conservative memory decision engine — PURE (no I/O, no broker, no network, no
 * ledger writes). It looks at prior COMPLETED, verified, non-contaminated
 * outcomes and returns exactly one of ALLOW / WARN / SKIP / INSUFFICIENT_EVIDENCE.
 *
 * Hard limits (structural): this module returns a *decision only*. It can never
 * create a BUY/SELL, change quantity, alter risk, enable a strategy, or submit
 * an order. It runs BEFORE risk; risk remains authoritative afterward. Memory
 * can only make the system MORE conservative (block/warn), never less.
 */

export type MemoryDecisionKind = "ALLOW" | "WARN" | "SKIP" | "INSUFFICIENT_EVIDENCE";
export type EvidenceStrength = "none" | "weak" | "moderate" | "strong";
export type Direction = "BUY" | "SELL";

export interface MemoryOutcome {
  id: string;
  source: "paper" | "replay";
  strategyId: string;
  strategyVersion: string;
  symbol: string;
  assetType: string;
  timeframe: string;
  regime: string | null;
  action: Direction;
  outcome: "win" | "loss" | "flat";
  pnl: number;
  time: string;
}

export interface MemoryQuery {
  strategyId: string;
  strategyVersion: string;
  symbol: string;
  assetType: string;
  timeframe: string;
  regime?: string | null;
  action: Direction;
}

export interface MemoryThresholds {
  minSample: number;        // ≥ this comparable sample allows a SKIP verdict
  skipMinLosses: number;
  skipMinLossRate: number;  // 0..1
  skipMaxExpectancy: number;// expectancy must be < this (e.g. 0) to SKIP
  warnMinSample: number;    // below this ⇒ INSUFFICIENT_EVIDENCE
  warnMinLossRate: number;  // 0..1
  groupBy: "symbol" | "assetType";
}

export interface MemoryDecision {
  decision: MemoryDecisionKind;
  reason: string;
  strategyId: string;
  strategyVersion: string;
  group: string;
  timeframe: string;
  regime: string | null;
  action: Direction;
  comparableSample: number;
  wins: number;
  losses: number;
  lossRatePct: number;
  expectancyPct: number;
  evidenceStrength: EvidenceStrength;
  supportingIds: string[];
  ruleId: string | null;
  timestamp: string;
}

export function defaultThresholds(env: NodeJS.ProcessEnv = process.env): MemoryThresholds {
  const n = (k: string, d: number) => (env[k] !== undefined && env[k] !== "" ? Number(env[k]) : d);
  return {
    minSample: n("MEMORY_MIN_SAMPLE", 25),
    skipMinLosses: n("MEMORY_SKIP_MIN_LOSSES", 10),
    skipMinLossRate: n("MEMORY_SKIP_MIN_LOSS_RATE", 0.6),
    skipMaxExpectancy: n("MEMORY_SKIP_MAX_EXPECTANCY", 0),
    warnMinSample: n("MEMORY_WARN_MIN_SAMPLE", 15),
    warnMinLossRate: n("MEMORY_WARN_MIN_LOSS_RATE", 0.55),
    groupBy: (env.MEMORY_GROUP_BY as "symbol" | "assetType") ?? "symbol",
  };
}

export function ruleIdFor(q: MemoryQuery, groupBy: "symbol" | "assetType"): string {
  const group = groupBy === "assetType" ? q.assetType : q.symbol;
  return `${q.strategyId}@${q.strategyVersion}:${group}:${q.timeframe}:${q.action}:${q.regime ?? "any"}`;
}

/**
 * Evaluate memory for a proposed BUY/SELL against prior completed outcomes.
 * Comparable = SAME strategy id AND version AND timeframe AND action AND
 * symbol|asset-class group, and matching regime when both sides know it.
 * INSUFFICIENT_EVIDENCE is the default when there aren't enough examples — a
 * single loss can never produce a SKIP.
 */
export function evaluateMemory(query: MemoryQuery, outcomes: MemoryOutcome[], t: MemoryThresholds): MemoryDecision {
  const group = t.groupBy === "assetType" ? query.assetType : query.symbol;
  const comparable = outcomes.filter((o) =>
    o.strategyId === query.strategyId &&
    o.strategyVersion === query.strategyVersion &&
    o.timeframe === query.timeframe &&
    o.action === query.action &&
    (t.groupBy === "assetType" ? o.assetType === query.assetType : o.symbol === query.symbol) &&
    (query.regime == null || o.regime == null || o.regime === query.regime)
  );
  const n = comparable.length;
  const losses = comparable.filter((o) => o.outcome === "loss");
  const wins = comparable.filter((o) => o.outcome === "win");
  const lossRate = n ? losses.length / n : 0;
  const expectancy = n ? comparable.reduce((a, o) => a + o.pnl, 0) / n : 0;
  const strength: EvidenceStrength = n >= t.minSample * 2 ? "strong" : n >= t.minSample ? "moderate" : n >= t.warnMinSample ? "weak" : "none";

  const base = {
    strategyId: query.strategyId, strategyVersion: query.strategyVersion, group, timeframe: query.timeframe,
    regime: query.regime ?? null, action: query.action, comparableSample: n, wins: wins.length, losses: losses.length,
    lossRatePct: lossRate * 100, expectancyPct: expectancy, evidenceStrength: strength,
    supportingIds: comparable.map((o) => o.id), timestamp: new Date().toISOString(),
  };

  if (n < t.warnMinSample) {
    return { ...base, decision: "INSUFFICIENT_EVIDENCE", reason: `only ${n} comparable completed example(s) — need ≥ ${t.warnMinSample} before memory has an opinion`, ruleId: null };
  }
  if (n >= t.minSample && losses.length >= t.skipMinLosses && lossRate >= t.skipMinLossRate && expectancy < t.skipMaxExpectancy) {
    return { ...base, decision: "SKIP", reason: `${losses.length}/${n} losses (${(lossRate * 100).toFixed(0)}%), expectancy ${expectancy.toFixed(3)}% — repeated verified underperformance`, ruleId: ruleIdFor(query, t.groupBy) };
  }
  if (lossRate >= t.warnMinLossRate) {
    return { ...base, decision: "WARN", reason: `${losses.length}/${n} losses (${(lossRate * 100).toFixed(0)}%) — elevated but below the block threshold`, ruleId: ruleIdFor(query, t.groupBy) };
  }
  return { ...base, decision: "ALLOW", reason: `no verified negative memory (${losses.length}/${n} losses, expectancy ${expectancy.toFixed(3)}%)`, ruleId: null };
}
