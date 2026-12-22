import fs from "node:fs";
import path from "node:path";
import { readTradeRecords, type TradeRecord } from "./tradeLedger.js";
import { pairRoundTrips } from "../research/evidence.js";
import { canonicalizeSymbol } from "../broker/symbols.js";
import { classifyAssetType } from "../config/watchlist.js";
import type { MemoryOutcome, Direction } from "./memoryEngine.js";

/**
 * Loads the COMPLETED, verified, non-contaminated outcomes memory is allowed to
 * learn from. Sources (all "completed real outcomes"):
 *   - PAPER: closed round trips reconciled from the canonical trade-ledger.jsonl
 *     (source of truth). Submitted-only / rejected / errored / dry-run records
 *     are NOT completed outcomes and are ignored. Incident/manual records are
 *     excluded by the contamination list and surfaced separately.
 *   - REPLAY: completed honest historical replay outcomes (data/ledger.csv).
 *
 * Memory NEVER learns from invented losses, fake candles, incomplete trades,
 * submitted-but-unfilled orders, frontend values, future data, a single loss,
 * or implementation-incident records.
 */

const EXCLUSIONS_PATH = path.resolve("data", "memory-exclusions.json");
const REPLAY_CSV_PATH = path.resolve("data", "ledger.csv");

export interface Exclusions {
  byStrategy: Set<string>;
  byClientOrderId: Map<string, string>; // id → reason
}
export interface ExcludedRecord { id: string; strategy: string; symbol: string; time: string; reason: string }

export function loadExclusions(file = EXCLUSIONS_PATH): Exclusions {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      byStrategy: new Set<string>(raw.byStrategy ?? []),
      byClientOrderId: new Map((raw.byClientOrderId ?? []).map((e: { clientOrderId: string; reason: string }) => [e.clientOrderId, e.reason])),
    };
  } catch {
    return { byStrategy: new Set(), byClientOrderId: new Map() };
  }
}

/** Contamination reason for a ledger record, or null if it is clean. */
export function contaminationReason(r: TradeRecord, ex: Exclusions): string | null {
  if (ex.byStrategy.has(r.strategy)) return `excluded strategy "${r.strategy}"`;
  const byId = ex.byClientOrderId.get(r.clientOrderId);
  if (byId) return byId;
  return null;
}

function toCanonical(symbol: string): string {
  try { return canonicalizeSymbol(symbol); } catch { return symbol; }
}

/** Completed PAPER round trips (reconciled fills), minus contaminated records. */
export function loadPaperOutcomes(): { outcomes: MemoryOutcome[]; excluded: ExcludedRecord[] } {
  const ex = loadExclusions();
  const all = readTradeRecords();
  const excluded: ExcludedRecord[] = [];
  const clean: TradeRecord[] = [];
  for (const r of all) {
    const reason = contaminationReason(r, ex);
    if (reason) {
      excluded.push({ id: r.clientOrderId, strategy: r.strategy, symbol: toCanonical(r.symbol), time: r.time, reason });
    } else {
      clean.push(r);
    }
  }
  // Only reconciled, completed round trips become learning outcomes.
  const trips = pairRoundTrips(clean);
  const outcomes: MemoryOutcome[] = trips.map((t, i) => ({
    id: `paper:${t.symbol}:${t.entryTime}:${i}`,
    source: "paper",
    strategyId: t.strategy,
    strategyVersion: "1.0.0",
    symbol: toCanonical(t.symbol),
    assetType: classifyAssetType(toCanonical(t.symbol)),
    timeframe: "unknown",
    regime: null,
    action: "BUY", // long-only: a completed round trip's entry is always a BUY
    outcome: t.pnlUsd > 0 ? "win" : t.pnlUsd < 0 ? "loss" : "flat",
    pnl: t.returnPct,
    time: t.entryTime,
  }));
  return { outcomes, excluded };
}

/** Completed honest historical REPLAY outcomes from data/ledger.csv. */
export function loadReplayOutcomes(): MemoryOutcome[] {
  if (!fs.existsSync(REPLAY_CSV_PATH)) return [];
  const lines = fs.readFileSync(REPLAY_CSV_PATH, "utf8").split("\n").filter((l) => l.trim());
  if (lines.length < 2) return [];
  const out: MemoryOutcome[] = [];
  for (let i = 1; i < lines.length; i++) {
    // timestamp,symbol,action,price,quantity,reason,mode,outcome,pnl  (reason may be quoted)
    const m = lines[i].match(/^([^,]+),([^,]+),([^,]+),([^,]+),([^,]+),("(?:[^"]|"")*"|[^,]*),([^,]+),([^,]+),([^,]*)$/);
    if (!m) continue;
    const [, time, symbol, action, , , , mode, outcome, pnl] = m;
    if (mode !== "replay") continue; // only completed replay outcomes
    if (action !== "BUY" && action !== "SELL") continue;
    const canonical = toCanonical(symbol);
    out.push({
      id: `replay:${symbol}:${time}`,
      source: "replay",
      strategyId: "sma-ema-cross", // the 9/21 SMA crossover this replay measures
      strategyVersion: "1.0.0",
      symbol: canonical,
      assetType: classifyAssetType(canonical),
      timeframe: "5m",
      regime: null,
      action: action as Direction,
      outcome: outcome === "win" ? "win" : outcome === "loss" ? "loss" : "flat",
      pnl: Number(pnl),
      time,
    });
  }
  return out;
}

export function loadAllOutcomes(): { outcomes: MemoryOutcome[]; excluded: ExcludedRecord[] } {
  const paper = loadPaperOutcomes();
  return { outcomes: [...paper.outcomes, ...loadReplayOutcomes()], excluded: paper.excluded };
}
