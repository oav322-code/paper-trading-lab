import type { Candle } from "../core/types.js";
import type { MarketDataProvider } from "./types.js";
import { log } from "../core/log.js";

// Public klines endpoints, tried in order. api.binance.com is geo-blocked in some
// regions (returns code 0 "restricted location"); api.binance.us carries the same
// public market data for BTCUSDT.
const ENDPOINTS = [
  "https://api.binance.com",
  "https://api1.binance.com",
  "https://api2.binance.com",
  "https://api.binance.us",
];

type RawKline = [number, string, string, string, string, string, number, ...unknown[]];

export async function fetchCandles(
  symbol: string,
  interval: string,
  limit: number
): Promise<{ candles: Candle[]; source: string }> {
  let lastError = "no endpoint attempted";
  for (const base of ENDPOINTS) {
    const url = `${base}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      const body = await res.json();
      if (!res.ok || !Array.isArray(body)) {
        lastError = `${base}: ${JSON.stringify(body).slice(0, 120)}`;
        continue;
      }
      const candles = (body as RawKline[]).map((k) => ({
        openTime: k[0],
        open: parseFloat(k[1]),
        high: parseFloat(k[2]),
        low: parseFloat(k[3]),
        close: parseFloat(k[4]),
        volume: parseFloat(k[5]),
        closeTime: k[6],
      }));
      if (candles.length === 0) {
        lastError = `${base}: empty kline response`;
        continue;
      }
      log(`Market data: ${candles.length} real ${interval} candles for ${symbol} from ${base}`);
      return { candles, source: base };
    } catch (err) {
      lastError = `${base}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  // Honesty rule: never fall back to generated or fixture candles.
  throw new Error(
    `Real market data unavailable from all endpoints (last error: ${lastError}). ` +
      `Refusing to invent candles — fix connectivity and retry.`
  );
}

/** Binance public klines behind the MarketDataProvider interface. */
export const binanceProvider: MarketDataProvider = {
  name: "binance",
  fetchCandles,
};
