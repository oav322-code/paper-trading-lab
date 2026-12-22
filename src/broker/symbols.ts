/**
 * Symbol mapping between the bot's Binance-style names (BTCUSDT) and Alpaca's
 * crypto pair format (BTC/USD). Equity symbols (AAPL) pass through untouched.
 *
 * Note: USDT/USDC quotes map to Alpaca's USD pairs — the bot's market data is
 * priced in the stablecoin while Alpaca fills are in USD. The evidence report
 * treats this as part of measured slippage rather than hiding it.
 */

import { normalizeSymbol } from "../config/watchlist.js";

const STABLE_QUOTES = ["USDT", "USDC", "USD"];

/**
 * THE authoritative broker→canonical normalizer. Any symbol that arrives from
 * the broker (position or order, e.g. Alpaca "BTCUSD"/"AAPL") is mapped to the
 * internal canonical format ("BTC/USD"/"AAPL") before ANY comparison. This is
 * the single fix for the crypto symbol-format mismatch that previously defeated
 * duplicate-position, per-symbol allocation, and existing-exposure sizing.
 *
 * FAIL CLOSED: an unrecognizable symbol throws rather than silently comparing
 * unequal (which would let a same-symbol check pass incorrectly). Callers run
 * inside the risk layer's default-deny try/catch, so a throw becomes a rejection.
 */
export function canonicalizeSymbol(raw: string): string {
  const canonical = normalizeSymbol(raw);
  if (canonical === null) {
    throw new Error(`Cannot canonicalize symbol "${raw}" — refusing to guess a match (fail closed).`);
  }
  return canonical;
}

/** True iff two symbols are the same instrument once canonicalized. Throws (→ default deny) on an unknown symbol. */
export function sameSymbol(a: string, b: string): boolean {
  return canonicalizeSymbol(a) === canonicalizeSymbol(b);
}

/**
 * Find the broker position for a canonical symbol, comparing on canonical form.
 * Throws if any position symbol cannot be canonicalized — the fail-closed path,
 * which the risk layer converts into a rejection rather than a silent miss.
 */
export function findPosition<T extends { symbol: string }>(positions: T[], symbol: string): T | undefined {
  const target = canonicalizeSymbol(symbol);
  return positions.find((p) => canonicalizeSymbol(p.symbol) === target);
}

/** Sum of still-open SELL quantity (unfilled) for a symbol, matched on canonical form. */
export function openSellQty(orders: { symbol: string; side: string; qty: number; filledQty: number }[], symbol: string): number {
  const target = canonicalizeSymbol(symbol);
  return orders
    .filter((o) => o.side === "sell" && canonicalizeSymbol(o.symbol) === target)
    .reduce((sum, o) => sum + Math.max(o.qty - o.filledQty, 0), 0);
}

export function toAlpacaSymbol(symbol: string): string {
  if (symbol.includes("/")) return symbol; // already pair format
  for (const quote of STABLE_QUOTES) {
    if (symbol.endsWith(quote) && symbol.length > quote.length) {
      return `${symbol.slice(0, -quote.length)}/USD`;
    }
  }
  return symbol; // equity ticker
}

export function isCryptoSymbol(symbol: string): boolean {
  return toAlpacaSymbol(symbol).includes("/");
}
