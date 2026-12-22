import type { Candle } from "../core/types.js";
import type { MarketDataProvider } from "./types.js";
import type { AlpacaCredentials } from "../broker/alpacaPaper.js";
import { intervalToMs } from "./validate.js";
import { log } from "../core/log.js";

/**
 * Alpaca STOCK/ETF market-data adapter (bars only).
 *
 * Safety posture mirrors the trading adapter:
 *  - The host is pinned to data.alpaca.markets in the constructor — this
 *    class only ever GETs bar endpoints and is structurally incapable of
 *    touching orders or account state.
 *  - Credentials are read from the environment by the caller and never logged.
 *  - Honesty rule: an empty or failed response throws; candles are never
 *    invented or back-filled.
 *
 * Free-tier keys serve the IEX feed (ALPACA_DATA_FEED=iex, the default);
 * paid SIP feeds work with the same code.
 */

const DATA_HOST = "data.alpaca.markets";

const TIMEFRAMES: Record<string, string> = {
  "1m": "1Min", "5m": "5Min", "15m": "15Min", "30m": "30Min",
  "1h": "1Hour", "4h": "4Hour", "1d": "1Day",
};

interface RawBar { t: string; o: number; h: number; l: number; c: number; v: number }
interface BarsResponse { bars: RawBar[] | null; symbol: string; next_page_token: string | null }

export class AlpacaStocksData implements MarketDataProvider {
  readonly name = "alpaca-stocks";
  private readonly credentials: AlpacaCredentials;
  private readonly feed: string;
  private readonly fetchImpl: typeof fetch;

  constructor(credentials: AlpacaCredentials, feed = "iex", fetchImpl: typeof fetch = fetch) {
    this.credentials = credentials;
    this.feed = feed;
    this.fetchImpl = fetchImpl;
  }

  async fetchCandles(
    symbol: string,
    interval: string,
    limit: number
  ): Promise<{ candles: Candle[]; source: string }> {
    const timeframe = TIMEFRAMES[interval];
    if (!timeframe) {
      throw new Error(`Unsupported stock timeframe "${interval}" — supported: ${Object.keys(TIMEFRAMES).join(", ")}`);
    }
    const intervalMs = intervalToMs(interval);
    // Ask far enough back to cover the requested number of bars across
    // overnight/weekend gaps (~3 trading-day cushion minimum).
    const spanMs = Math.max(limit * intervalMs * 4, 3 * 86_400_000);
    const start = new Date(Date.now() - spanMs).toISOString();
    const params = new URLSearchParams({
      timeframe,
      start,
      limit: String(Math.min(limit, 1000)),
      adjustment: "raw",
      feed: this.feed,
      sort: "desc",
    });
    const url = `https://${DATA_HOST}/v2/stocks/${encodeURIComponent(symbol)}/bars?${params}`;
    const res = await this.fetchImpl(url, {
      headers: {
        "APCA-API-KEY-ID": this.credentials.keyId,
        "APCA-API-SECRET-KEY": this.credentials.secretKey,
      },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Alpaca stock bars ${symbol} → HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const body = JSON.parse(text) as BarsResponse;
    const bars = body.bars ?? [];
    if (bars.length === 0) {
      throw new Error(
        `Alpaca returned no ${interval} bars for ${symbol} (feed ${this.feed}). ` +
          `Refusing to invent candles — the symbol may be wrong or the feed may lack coverage.`
      );
    }
    // sort=desc returns newest first; the bot expects oldest→newest.
    const candles: Candle[] = bars
      .map((bar) => {
        const openTime = Date.parse(bar.t);
        return {
          openTime,
          open: bar.o,
          high: bar.h,
          low: bar.l,
          close: bar.c,
          volume: bar.v,
          closeTime: openTime + intervalMs - 1,
        };
      })
      .reverse();
    log(`Market data: ${candles.length} real ${interval} bars for ${symbol} from ${DATA_HOST} (${this.feed})`);
    return { candles, source: `https://${DATA_HOST}` };
  }
}
