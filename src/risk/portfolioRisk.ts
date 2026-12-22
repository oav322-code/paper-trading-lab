import type { BrokerAccount, BrokerOrder, BrokerPosition } from "../broker/types.js";
import type { AssetType } from "../config/watchlist.js";
import type { MarketSession } from "../marketdata/marketHours.js";
import { findPosition, openSellQty } from "../broker/symbols.js";
import {
  assessTrade,
  type RiskAssessment,
  type RiskCheck,
  type RiskContext,
  type TradeIntent,
} from "./riskManager.js";

/**
 * Portfolio-level risk checks, layered ON TOP of the existing 8-check
 * default-deny risk manager — never replacing it. A trade is approved only
 * when the base assessment AND every portfolio check pass; missing data or an
 * internal error rejects, exactly like the base layer.
 *
 * Entry vs. reduction: checks that cap NEW exposure (position count, symbol
 * allocation, total exposure, duplicate entry) apply to trades that INCREASE
 * absolute exposure. A trade that reduces or closes a position skips those
 * caps (blocking an exit would itself be a risk) but still passes every
 * session/data/account check.
 */

export interface PortfolioLimits {
  maxOpenPositions: number;
  maxSymbolAllocPct: number;
  maxTotalExposurePct: number;
  maxOrdersPerCycle: number;
  /** Optional %-of-last-equity daily stop on top of the base USD check. */
  maxDailyLossPct: number | null;
}

export interface PortfolioContext {
  account: BrokerAccount | null;
  positions: BrokerPosition[] | null;
  openOrders: BrokerOrder[] | null;
  assetType: AssetType;
  marketSession: MarketSession;
  /** Orders already submitted (or that would have been, in dry-run) this scan cycle. */
  ordersThisCycle: number;
  limits: PortfolioLimits;
}

export function loadPortfolioLimits(env: NodeJS.ProcessEnv = process.env): PortfolioLimits {
  const num = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw new Error(`Env var ${name}="${raw}" is not a number`);
    return parsed;
  };
  const dailyPct = env.MAX_DAILY_LOSS_PCT;
  return {
    maxOpenPositions: num("MAX_OPEN_POSITIONS", 5),
    maxSymbolAllocPct: num("MAX_SYMBOL_ALLOC_PCT", 5),
    maxTotalExposurePct: num("MAX_TOTAL_EXPOSURE_PCT", 25),
    maxOrdersPerCycle: num("MAX_ORDERS_PER_CYCLE", 1),
    maxDailyLossPct: dailyPct === undefined || dailyPct === "" ? null : num("MAX_DAILY_LOSS_PCT", 0),
  };
}

function signedQty(position: BrokerPosition | undefined): number {
  if (!position) return 0;
  return position.side === "long" ? position.qty : -position.qty;
}

export function isEntry(intent: TradeIntent, positions: BrokerPosition[]): boolean {
  // Match on CANONICAL symbol so crypto ("BTCUSD" broker vs "BTC/USD" intent) is seen.
  const current = signedQty(findPosition(positions, intent.symbol));
  const after = current + (intent.side === "buy" ? intent.qty : -intent.qty);
  return Math.abs(after) > Math.abs(current);
}

/**
 * Max quantity that may be safely SOLD to close/reduce a long, for a long-only
 * strategy: the current long minus any quantity already reserved by open sell
 * orders. Returns 0 (with a reason) when there is nothing to close — a SELL is
 * NEVER allowed to open a short. Matches on canonical symbol; throws (→ default
 * deny) on an unknown symbol.
 */
export function availableToClose(
  symbol: string,
  positions: BrokerPosition[],
  openOrders: BrokerOrder[]
): { qty: number; reason: string } {
  const longPos = findPosition(positions, symbol);
  const longQty = longPos && longPos.side === "long" ? longPos.qty : 0;
  if (longQty <= 0) return { qty: 0, reason: `no long ${symbol} position to close (long-only; shorting is disabled)` };
  const reserved = openSellQty(openOrders, symbol);
  const available = longQty - reserved;
  if (available <= 0) return { qty: 0, reason: `long ${longQty} ${symbol} already fully covered by open sell order(s) (${reserved})` };
  return { qty: available, reason: `close up to ${available} of long ${longQty} ${symbol}` };
}

function runPortfolioChecks(intent: TradeIntent, ctx: PortfolioContext, checks: RiskCheck[]): void {
  const { limits } = ctx;

  // 1. Asset type must be positively confirmed.
  checks.push(
    ctx.assetType !== "unknown"
      ? { name: "asset-type-confirmed", passed: true, detail: `${intent.symbol} is a confirmed ${ctx.assetType}` }
      : { name: "asset-type-confirmed", passed: false, detail: `${intent.symbol} has no confirmed asset type — default deny` }
  );
  if (ctx.assetType === "unknown") return;

  // 2. Market session must be confirmed, and equities must be in regular hours.
  if (ctx.marketSession === "unknown") {
    checks.push({ name: "market-session", passed: false, detail: "market session could not be confirmed — default deny" });
    return;
  }
  const sessionOk = ctx.assetType === "crypto" || ctx.marketSession === "open";
  checks.push(
    sessionOk
      ? { name: "market-session", passed: true, detail: ctx.assetType === "crypto" ? "crypto trades 24/7" : "US market is open (regular hours)" }
      : { name: "market-session", passed: false, detail: "US market is closed — equity orders are only executable in regular hours" }
  );
  if (!sessionOk) return;

  // 3. Account, positions, and open orders must all be known.
  if (!ctx.account || !ctx.positions || !ctx.openOrders) {
    checks.push({
      name: "portfolio-data-available",
      passed: false,
      detail: "account/positions/open-orders unavailable — cannot evaluate portfolio limits",
    });
    return;
  }
  checks.push({
    name: "portfolio-data-available",
    passed: true,
    detail: `${ctx.positions.length} position(s), ${ctx.openOrders.length} open order(s)`,
  });

  // 3b. A SELL is a long-only CLOSE: it may only reduce an existing long, never
  //     open or extend a short. Quantity is capped to the available long minus
  //     anything already reserved by open sell orders. Default deny otherwise.
  if (intent.side === "sell") {
    const longPos = findPosition(ctx.positions, intent.symbol);
    const longQty = longPos && longPos.side === "long" ? longPos.qty : 0;
    const reserved = openSellQty(ctx.openOrders, intent.symbol);
    const available = longQty - reserved;
    if (available <= 0) {
      checks.push({
        name: "sell-closes-long",
        passed: false,
        detail: longQty <= 0
          ? `no long ${intent.symbol} position to close — a SELL is never a short (shorting disabled)`
          : `long ${longQty} ${intent.symbol} already fully covered by open sell order(s) (${reserved}) — nothing left to close`,
      });
      return;
    }
    if (intent.qty > available + 1e-9) {
      checks.push({
        name: "sell-closes-long",
        passed: false,
        detail: `sell qty ${intent.qty} exceeds closeable long ${available} ${intent.symbol} — would open a short; rejecting`,
      });
      return;
    }
    checks.push({ name: "sell-closes-long", passed: true, detail: `closing ${intent.qty} of long ${longQty} ${intent.symbol} (reserved by open sells: ${reserved})` });
  }

  // 4. Buying power must cover the trade (entries only — closing needs none).
  const notional = intent.qty * intent.intendedPrice;
  const entry = isEntry(intent, ctx.positions);
  if (entry) {
    checks.push(
      ctx.account.buyingPower >= notional
        ? { name: "buying-power", passed: true, detail: `$${notional.toFixed(2)} needed ≤ $${ctx.account.buyingPower.toFixed(2)} available` }
        : { name: "buying-power", passed: false, detail: `$${notional.toFixed(2)} needed > $${ctx.account.buyingPower.toFixed(2)} available` }
    );
  }

  // 5. One order per scan cycle.
  checks.push(
    ctx.ordersThisCycle < limits.maxOrdersPerCycle
      ? { name: "orders-per-cycle", passed: true, detail: `${ctx.ordersThisCycle} of ${limits.maxOrdersPerCycle} order(s) used this cycle` }
      : { name: "orders-per-cycle", passed: false, detail: `cycle order budget exhausted (${ctx.ordersThisCycle}/${limits.maxOrdersPerCycle})` }
  );

  // 6. Optional daily portfolio loss stop in percent.
  if (limits.maxDailyLossPct !== null && ctx.account.lastEquity > 0) {
    const lossPct = ((ctx.account.lastEquity - ctx.account.equity) / ctx.account.lastEquity) * 100;
    checks.push(
      lossPct < limits.maxDailyLossPct
        ? { name: "max-daily-loss-pct", passed: true, detail: `down ${Math.max(lossPct, 0).toFixed(2)}% today, limit ${limits.maxDailyLossPct}%` }
        : { name: "max-daily-loss-pct", passed: false, detail: `down ${lossPct.toFixed(2)}% today ≥ limit ${limits.maxDailyLossPct}% — halted` }
    );
  }

  // Entry-only caps: never block a reduction/close.
  if (!entry) {
    checks.push({ name: "entry-caps", passed: true, detail: "trade reduces an existing position — entry caps not applicable" });
    return;
  }

  // 7. No duplicate position entry (adding to an existing same-direction position).
  //    Matched on CANONICAL symbol so a crypto long is actually seen.
  const existing = findPosition(ctx.positions, intent.symbol);
  const duplicate =
    existing !== undefined &&
    ((intent.side === "buy" && existing.side === "long") || (intent.side === "sell" && existing.side === "short"));
  checks.push(
    !duplicate
      ? { name: "no-duplicate-position", passed: true, detail: existing ? "existing position is opposite-side" : "no existing position" }
      : { name: "no-duplicate-position", passed: false, detail: `already ${existing!.side} ${existing!.qty} ${intent.symbol} — no adding to positions` }
  );
  if (duplicate) return;

  // 8. Max open positions (counts only NEW symbols).
  const isNewSymbol = existing === undefined;
  if (isNewSymbol) {
    checks.push(
      ctx.positions.length < limits.maxOpenPositions
        ? { name: "max-open-positions", passed: true, detail: `${ctx.positions.length} of ${limits.maxOpenPositions} position slots used` }
        : { name: "max-open-positions", passed: false, detail: `${ctx.positions.length} open positions ≥ max ${limits.maxOpenPositions}` }
    );
  }

  // 9. Per-symbol allocation cap (% of equity).
  const equity = ctx.account.equity;
  const symbolExposure = Math.abs(existing?.marketValue ?? 0) + notional;
  const symbolCap = (equity * limits.maxSymbolAllocPct) / 100;
  checks.push(
    symbolExposure <= symbolCap
      ? { name: "max-symbol-allocation", passed: true, detail: `${intent.symbol} exposure $${symbolExposure.toFixed(2)} ≤ ${limits.maxSymbolAllocPct}% cap ($${symbolCap.toFixed(2)})` }
      : { name: "max-symbol-allocation", passed: false, detail: `${intent.symbol} exposure $${symbolExposure.toFixed(2)} exceeds ${limits.maxSymbolAllocPct}% cap ($${symbolCap.toFixed(2)})` }
  );

  // 10. Total portfolio exposure cap (% of equity).
  const totalExposure = ctx.positions.reduce((a, p) => a + Math.abs(p.marketValue), 0) + notional;
  const totalCap = (equity * limits.maxTotalExposurePct) / 100;
  checks.push(
    totalExposure <= totalCap
      ? { name: "max-total-exposure", passed: true, detail: `total exposure $${totalExposure.toFixed(2)} ≤ ${limits.maxTotalExposurePct}% cap ($${totalCap.toFixed(2)})` }
      : { name: "max-total-exposure", passed: false, detail: `total exposure $${totalExposure.toFixed(2)} exceeds ${limits.maxTotalExposurePct}% cap ($${totalCap.toFixed(2)})` }
  );
}

/**
 * Full assessment: the existing 8 base checks first, then the portfolio
 * checks. Any unexpected error is itself a failed check (default deny).
 */
export function assessPortfolioTrade(
  intent: TradeIntent,
  baseContext: RiskContext,
  portfolioContext: PortfolioContext
): RiskAssessment {
  const base = assessTrade(intent, baseContext);
  if (!base.approved) return base;

  const checks: RiskCheck[] = [...base.checks];
  try {
    runPortfolioChecks(intent, portfolioContext, checks);
  } catch (err) {
    checks.push({
      name: "no-internal-error",
      passed: false,
      detail: `portfolio risk evaluation failed unexpectedly (${err instanceof Error ? err.message : String(err)}) — rejecting by default`,
    });
  }
  const firstFailure = checks.find((c) => !c.passed);
  return {
    approved: !firstFailure && checks.length > base.checks.length,
    checks,
    reason: firstFailure
      ? `REJECTED by ${firstFailure.name}: ${firstFailure.detail}`
      : `approved: ${checks.length} risk checks passed (8 base + ${checks.length - base.checks.length} portfolio)`,
  };
}
