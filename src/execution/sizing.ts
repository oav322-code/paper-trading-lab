import type { AssetType } from "../config/watchlist.js";

/**
 * Risk-based position sizing. Pure and unit-tested — no I/O, no broker calls.
 *
 * The quantity is the SMALLEST that satisfies every constraint:
 *   1. Risk budget: equity × RISK_PER_TRADE_PCT, divided by the stop distance
 *      (explicit stop when given, else DEFAULT_STOP_PCT of price).
 *   2. Per-symbol allocation cap (% of equity), minus what's already held.
 *   3. Available buying power.
 * Then it is rounded to the venue's lot rules (whole shares unless the asset is
 * fractionable; crypto is fractional) and must clear the minimum notional.
 *
 * Returns qty 0 with a reason when no valid size survives — the caller ledgers
 * that as a rejection and submits nothing.
 */

export interface SizingLimits {
  riskPerTradePct: number;
  defaultStopPct: number;
  maxSymbolAllocPct: number;
  minOrderNotionalUsd: number;
}

export interface SizingContext {
  price: number;
  equity: number;
  buyingPower: number;
  /** Absolute USD value already held in this symbol (0 if none). */
  existingSymbolExposure: number;
  assetType: AssetType;
  fractionable: boolean;
  /** Explicit stop price when the strategy provides one; else undefined. */
  stopPrice?: number;
  limits: SizingLimits;
}

export interface SizingResult {
  qty: number;
  notional: number;
  reason: string;
}

export function loadSizingLimits(env: NodeJS.ProcessEnv = process.env): SizingLimits {
  const num = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw new Error(`Env var ${name}="${raw}" is not a number`);
    return parsed;
  };
  return {
    riskPerTradePct: num("RISK_PER_TRADE_PCT", 0.5),
    defaultStopPct: num("DEFAULT_STOP_PCT", 2),
    maxSymbolAllocPct: num("MAX_SYMBOL_ALLOC_PCT", 5),
    minOrderNotionalUsd: num("MIN_ORDER_NOTIONAL_USD", 1),
  };
}

function roundQty(qty: number, assetType: AssetType, fractionable: boolean): number {
  if (assetType === "crypto") return Math.floor(qty * 1e6) / 1e6; // 6dp crypto precision
  if (fractionable) return Math.floor(qty * 1e3) / 1e3; // 3dp fractional shares
  return Math.floor(qty); // whole shares only
}

export function sizePosition(ctx: SizingContext): SizingResult {
  const { price, equity, buyingPower, limits } = ctx;
  if (!(price > 0) || !(equity > 0)) {
    return { qty: 0, notional: 0, reason: "no valid price or equity to size against" };
  }

  // 1. Risk budget ÷ stop distance.
  const stopDistance =
    ctx.stopPrice !== undefined && ctx.stopPrice > 0
      ? Math.abs(price - ctx.stopPrice)
      : (price * limits.defaultStopPct) / 100;
  if (!(stopDistance > 0)) {
    return { qty: 0, notional: 0, reason: "stop distance is zero — cannot size by risk" };
  }
  const riskBudget = (equity * limits.riskPerTradePct) / 100;
  const qtyByRisk = riskBudget / stopDistance;

  // 2. Per-symbol allocation headroom.
  const symbolCap = (equity * limits.maxSymbolAllocPct) / 100;
  const allocHeadroom = Math.max(symbolCap - ctx.existingSymbolExposure, 0);
  const qtyByAlloc = allocHeadroom / price;

  // 3. Buying power.
  const qtyByBuyingPower = Math.max(buyingPower, 0) / price;

  const rawQty = Math.min(qtyByRisk, qtyByAlloc, qtyByBuyingPower);
  const qty = roundQty(rawQty, ctx.assetType, ctx.fractionable);

  if (qty <= 0) {
    const binding =
      allocHeadroom <= 0
        ? "per-symbol allocation cap already reached"
        : qtyByBuyingPower < 1 && ctx.assetType !== "crypto" && !ctx.fractionable
          ? "buying power is below one whole share"
          : "risk/allocation/buying-power caps leave no room for a valid lot";
    return { qty: 0, notional: 0, reason: `sized to 0 — ${binding}` };
  }

  const notional = qty * price;
  if (notional < limits.minOrderNotionalUsd) {
    return { qty: 0, notional, reason: `order notional $${notional.toFixed(2)} below minimum $${limits.minOrderNotionalUsd}` };
  }

  return {
    qty,
    notional,
    reason: `sized ${qty} @ $${price.toFixed(2)} = $${notional.toFixed(2)} (risk ${limits.riskPerTradePct}%, stop $${stopDistance.toFixed(2)})`,
  };
}
