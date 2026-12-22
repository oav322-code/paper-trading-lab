import type { Candle } from "../core/types.js";

export interface ValidationOptions {
  /** Minimum candles required for the caller's indicators to be meaningful. */
  minCandles: number;
  /** How many intervals old the newest candle may be before data counts as delayed. */
  maxStaleIntervals?: number;
  /** How many missing candles (gaps) are tolerated in the series. */
  maxGaps?: number;
  /** Injectable clock for tests. */
  now?: number;
}

export interface ValidationResult {
  valid: boolean;
  problems: string[];
}

const INTERVAL_RE = /^(\d+)([mhdw])$/;
const UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

export function intervalToMs(interval: string): number {
  const match = INTERVAL_RE.exec(interval);
  if (!match) throw new Error(`Unrecognized interval "${interval}" — expected e.g. 5m, 1h, 1d`);
  return Number(match[1]) * UNIT_MS[match[2]];
}

/**
 * Gatekeeper for every live trading decision: missing, delayed, gapped, or
 * numerically broken candles make the series INVALID, and callers must refuse
 * to trade on it. Errs on the side of rejection.
 */
export function validateCandles(
  candles: Candle[],
  interval: string,
  opts: ValidationOptions
): ValidationResult {
  const problems: string[] = [];
  const intervalMs = intervalToMs(interval);
  const now = opts.now ?? Date.now();
  const maxStaleIntervals = opts.maxStaleIntervals ?? 2;
  const maxGaps = opts.maxGaps ?? 0;

  if (candles.length === 0) {
    return { valid: false, problems: ["no candles returned"] };
  }
  if (candles.length < opts.minCandles) {
    problems.push(`only ${candles.length} candles, need at least ${opts.minCandles}`);
  }

  let gaps = 0;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const values = [c.open, c.high, c.low, c.close, c.volume];
    if (values.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
      problems.push(`candle ${i} has a missing or non-finite field`);
      break; // one broken candle invalidates the series; no need to list them all
    }
    if (c.open <= 0 || c.high <= 0 || c.low <= 0 || c.close <= 0) {
      problems.push(`candle ${i} has a non-positive price`);
      break;
    }
    if (c.high < c.low) {
      problems.push(`candle ${i} has high ${c.high} below low ${c.low}`);
      break;
    }
    if (i > 0) {
      const delta = c.openTime - candles[i - 1].openTime;
      if (delta <= 0) {
        problems.push(`candle ${i} is out of order (openTime went backwards or repeated)`);
        break;
      }
      if (delta !== intervalMs) gaps += Math.round(delta / intervalMs) - 1;
    }
  }
  if (gaps > maxGaps) {
    problems.push(`${gaps} missing candle(s) in the series (allowed: ${maxGaps})`);
  }

  // Staleness: the newest candle must be recent. A still-open candle (closeTime
  // in the future) is fresh by definition.
  const lastClose = candles[candles.length - 1].closeTime;
  if (lastClose <= now && now - lastClose > maxStaleIntervals * intervalMs) {
    const behindMin = ((now - lastClose) / 60_000).toFixed(1);
    problems.push(`data is delayed: newest candle closed ${behindMin} minutes ago (allowed: ${maxStaleIntervals} intervals)`);
  }

  return { valid: problems.length === 0, problems };
}

/** Throwing wrapper for callers that must not proceed on bad data. */
export function assertValidCandles(candles: Candle[], interval: string, opts: ValidationOptions): void {
  const result = validateCandles(candles, interval, opts);
  if (!result.valid) {
    throw new Error(`Market data invalid — refusing to trade on it: ${result.problems.join("; ")}`);
  }
}
