import { readLedger, readLearnings } from "./memory.js";
import { log } from "../core/log.js";

export interface MemoryVerdict {
  block: boolean;
  hasAnyMemory: boolean;
  reason: string;
}

/**
 * Before any BUY or SELL, ask the three memory questions:
 *  1. Has this symbol lost on a similar setup (same direction) before?
 *  2. Does learnings.md warn about this setup?
 *  3. Is this signal repeating a known bad trade?
 * Blocks ONLY when real prior losses exist — never on seeded or invented data.
 */
export function consultMemory(symbol: string, direction: "BUY" | "SELL"): MemoryVerdict {
  const ledger = readLedger();
  const learnings = readLearnings();
  log(`Loaded data/ledger.csv (${ledger.length} rows)`);
  log(`Loaded data/learnings.md (${learnings.trim().split("\n").length} lines)`);

  const trades = ledger.filter((r) => r.symbol === symbol && (r.action === "BUY" || r.action === "SELL"));
  const sameSetup = trades.filter((r) => r.action === direction);
  const losses = sameSetup.filter((r) => r.outcome === "loss");
  const wins = sameSetup.filter((r) => r.outcome === "win");

  if (losses.length === 0) {
    log(`No prior ${symbol} ${direction} crossover loss exists in the ledger yet`);
    return {
      block: false,
      hasAnyMemory: trades.length > 0,
      reason:
        trades.length === 0
          ? "Memory is empty for this symbol — run replay:raw first to build real history"
          : `Ledger has ${sameSetup.length} prior ${direction} setups with no losses, so memory does not block`,
    };
  }

  log(`Found ${losses.length} prior ${symbol} ${direction} crossover loss(es) in the ledger`);
  const lessonTag = `${symbol} ${direction === "BUY" ? "bullish" : "bearish"}`;
  const lessonWarns = learnings.includes(lessonTag);
  log(
    lessonWarns
      ? `Found matching lesson in learnings.md warning about ${lessonTag} crossovers`
      : `No matching lesson in learnings.md for ${lessonTag} crossovers yet`
  );

  if (losses.length > wins.length) {
    return {
      block: true,
      hasAnyMemory: true,
      reason:
        `This signal repeats a known bad trade: ${symbol} ${direction} crossover has ` +
        `${losses.length} real prior loss(es) vs ${wins.length} win(s) in the ledger` +
        (lessonWarns ? ", and learnings.md warns about this setup" : ""),
    };
  }
  return {
    block: false,
    hasAnyMemory: true,
    reason: `Prior losses exist (${losses.length}) but wins (${wins.length}) match or exceed them, so memory does not block`,
  };
}
