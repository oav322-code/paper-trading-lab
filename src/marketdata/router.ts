import type { MarketDataProvider } from "./types.js";
import { isCryptoCanonical } from "../config/watchlist.js";

/**
 * Routes a canonical symbol to the right venue adapter: crypto pairs
 * (BTC/USD, or legacy BTCUSDT spellings) to the crypto provider, everything
 * else to the stocks provider. Layers above see ONE MarketDataProvider and
 * never know which venue served the data.
 */
export function createDataRouter(
  stocks: MarketDataProvider,
  crypto: MarketDataProvider
): MarketDataProvider {
  return {
    name: "router",
    async fetchCandles(symbol, interval, limit) {
      const legacyCrypto = /^[A-Z0-9]{2,10}(USDT|USDC)$/.test(symbol);
      const provider = isCryptoCanonical(symbol) || legacyCrypto ? crypto : stocks;
      return provider.fetchCandles(symbol, interval, limit);
    },
  };
}
