import type { MarketDataProvider } from "./types.js";
import { binanceProvider } from "./binance.js";
import { isCryptoCanonical } from "../config/watchlist.js";

/**
 * Crypto market-data adapter: accepts CANONICAL symbols (BTC/USD) and
 * translates to the Binance venue spelling (BTCUSDT) internally. The
 * stablecoin-quote difference (USDT vs USD fills) is a documented, measured
 * part of slippage in the evidence report — see broker/symbols.ts.
 *
 * Legacy Binance-style symbols (BTCUSDT) are still accepted so existing
 * configs and commands keep working unchanged.
 */

export function toBinanceSymbol(canonical: string): string {
  if (!canonical.includes("/")) return canonical; // legacy spelling passes through
  const [base, quote] = canonical.split("/");
  return quote === "USD" ? `${base}USDT` : `${base}${quote}`;
}

export const cryptoProvider: MarketDataProvider = {
  name: "crypto-binance",
  async fetchCandles(symbol, interval, limit) {
    return binanceProvider.fetchCandles(toBinanceSymbol(symbol), interval, limit);
  },
};

export function isCryptoProviderSymbol(symbol: string): boolean {
  return isCryptoCanonical(symbol);
}
