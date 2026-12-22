import type { Candle } from "../core/types.js";

/**
 * Market-data adapter interface. Strategies and apps depend on this, never on a
 * concrete venue, so the data source can be swapped without touching them.
 */
export interface MarketDataProvider {
  readonly name: string;
  fetchCandles(
    symbol: string,
    interval: string,
    limit: number
  ): Promise<{ candles: Candle[]; source: string }>;
}
