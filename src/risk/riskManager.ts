import type { BrokerAccount, BrokerPosition, OrderSide } from "../broker/types.js";
import { findPosition } from "../broker/symbols.js";

/**
 * Risk gate for every proposed trade. DEFAULT DENY: a trade is approved only
 * when every named check explicitly passes; missing data, stale data, or an
 * unexpected error all end in rejection. This module is pure (no I/O) so every
 * rule is unit-testable.
 */

export interface RiskLimits {
  /** Max resulting position size in asset units (e.g. BTC). */
  maxPositionQty: number;
  /** Max notional value (qty × price, USD) of a single trade. */
  maxTradeNotionalUsd: number;
  /** Trading stops for the day once equity is down this many USD from last close. */
  maxDailyLossUsd: number;
  /** Account snapshot older than this (ms) counts as unavailable. */
  maxAccountAgeMs: number;
}

export interface TradeIntent {
  symbol: string;
  side: OrderSide;
  qty: number;
  intendedPrice: number;
  strategy: string;
  reason: string;
  /** Close time (epoch ms) of the signal candle — keys duplicate prevention. */
  signalTime: number;
}

export interface RiskContext {
  /** null/undefined = account data unavailable → automatic rejection. */
  account: BrokerAccount | null;
  /** null/undefined = positions unknown → automatic rejection. */
  positions: BrokerPosition[] | null;
  /** Result of market-data validation; false → automatic rejection. */
  dataValid: boolean;
  limits: RiskLimits;
  /** Injectable clock for tests. */
  now?: number;
}

export interface RiskCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface RiskAssessment {
  approved: boolean;
  checks: RiskCheck[];
  /** Plain-English verdict: the first failure, or the approval summary. */
  reason: string;
}

export function assessTrade(intent: TradeIntent, context: RiskContext): RiskAssessment {
  const checks: RiskCheck[] = [];
  try {
    runChecks(intent, context, checks);
  } catch (err) {
    // Default deny: an unexpected error is itself a failed check, never an approval.
    checks.push({
      name: "no-internal-error",
      passed: false,
      detail: `risk evaluation failed unexpectedly (${err instanceof Error ? err.message : String(err)}) — rejecting by default`,
    });
  }
  const firstFailure = checks.find((c) => !c.passed);
  return {
    approved: !firstFailure && checks.length > 0,
    checks,
    reason: firstFailure
      ? `REJECTED by ${firstFailure.name}: ${firstFailure.detail}`
      : `approved: ${checks.length} risk checks passed`,
  };
}

function runChecks(intent: TradeIntent, context: RiskContext, checks: RiskCheck[]): void {
  const now = context.now ?? Date.now();
  const { limits } = context;

  // 1. Account data must exist and be fresh.
  const account = context.account;
  if (!account) {
    checks.push({ name: "account-available", passed: false, detail: "no account data — cannot size or approve any trade" });
    return;
  }
  const age = now - account.fetchedAt;
  if (age > limits.maxAccountAgeMs) {
    checks.push({
      name: "account-available",
      passed: false,
      detail: `account snapshot is ${(age / 1000).toFixed(0)}s old (max ${(limits.maxAccountAgeMs / 1000).toFixed(0)}s) — refresh before trading`,
    });
    return;
  }
  checks.push({ name: "account-available", passed: true, detail: `account data is ${(age / 1000).toFixed(1)}s old` });

  // 2. Paper trading only.
  checks.push(
    account.isPaper
      ? { name: "paper-only", passed: true, detail: `account ${account.accountNumber} is confirmed paper` }
      : { name: "paper-only", passed: false, detail: `account ${account.accountNumber} is NOT confirmed paper — live trading is forbidden` }
  );
  if (!account.isPaper) return;

  // 3. Market data must have passed validation.
  checks.push(
    context.dataValid
      ? { name: "data-valid", passed: true, detail: "market data passed validation" }
      : { name: "data-valid", passed: false, detail: "market data failed validation — never trade on missing, delayed, or broken data" }
  );
  if (!context.dataValid) return;

  // 4. The intent itself must be well-formed.
  const intentOk =
    Number.isFinite(intent.qty) && intent.qty > 0 && Number.isFinite(intent.intendedPrice) && intent.intendedPrice > 0;
  checks.push(
    intentOk
      ? { name: "intent-well-formed", passed: true, detail: `qty ${intent.qty} @ ~$${intent.intendedPrice}` }
      : { name: "intent-well-formed", passed: false, detail: `qty ${intent.qty} / price ${intent.intendedPrice} is not a positive finite trade` }
  );
  if (!intentOk) return;

  // 5. Positions must be known to compute resulting exposure.
  if (!context.positions) {
    checks.push({ name: "positions-available", passed: false, detail: "positions unknown — cannot compute resulting exposure" });
    return;
  }
  checks.push({ name: "positions-available", passed: true, detail: `${context.positions.length} open position(s)` });

  // 6. Resulting position size cap. Match on CANONICAL symbol (crypto-safe).
  const current = findPosition(context.positions, intent.symbol);
  const signedCurrent = current ? (current.side === "long" ? current.qty : -current.qty) : 0;
  const signedAfter = signedCurrent + (intent.side === "buy" ? intent.qty : -intent.qty);
  const resulting = Math.abs(signedAfter);
  checks.push(
    resulting <= limits.maxPositionQty
      ? { name: "max-position", passed: true, detail: `resulting position ${resulting} ≤ max ${limits.maxPositionQty}` }
      : { name: "max-position", passed: false, detail: `resulting position ${resulting} exceeds max ${limits.maxPositionQty}` }
  );

  // 7. Per-trade notional cap.
  const notional = intent.qty * intent.intendedPrice;
  checks.push(
    notional <= limits.maxTradeNotionalUsd
      ? { name: "max-trade-risk", passed: true, detail: `trade notional $${notional.toFixed(2)} ≤ max $${limits.maxTradeNotionalUsd}` }
      : { name: "max-trade-risk", passed: false, detail: `trade notional $${notional.toFixed(2)} exceeds max $${limits.maxTradeNotionalUsd}` }
  );

  // 8. Daily loss circuit breaker (vs. last session close equity).
  const dailyLoss = account.lastEquity - account.equity;
  checks.push(
    dailyLoss < limits.maxDailyLossUsd
      ? { name: "max-daily-loss", passed: true, detail: `down $${Math.max(dailyLoss, 0).toFixed(2)} today, limit $${limits.maxDailyLossUsd}` }
      : { name: "max-daily-loss", passed: false, detail: `down $${dailyLoss.toFixed(2)} today ≥ limit $${limits.maxDailyLossUsd} — trading halted for the day` }
  );
}
