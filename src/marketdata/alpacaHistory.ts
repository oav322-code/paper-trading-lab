import fs from "node:fs";
import path from "node:path";
import type { Candle } from "../core/types.js";
import { loadAlpacaCredentials, type AlpacaCredentials } from "../broker/alpacaPaper.js";
import { intervalToMs } from "./validate.js";
import { log } from "../core/log.js";

/**
 * Historical STOCK/ETF bars from Alpaca, for research backtests only.
 *
 * Safety posture (same as the live stock adapter):
 *  - Host pinned to data.alpaca.markets — GET-only bar endpoints, structurally
 *    incapable of touching orders/account.
 *  - Credentials from the environment, never logged.
 *  - Honesty rule: an empty response THROWS. Candles are never invented,
 *    back-filled, or fabricated — no synthetic history ever enters research.
 *  - Cached to data/history like the crypto loader so research is repeatable.
 */

const DATA_HOST = "data.alpaca.markets";
const HISTORY_DIR = path.resolve("data", "history");
const TIMEFRAMES: Record<string, string> = {
  "5m": "5Min", "15m": "15Min", "30m": "30Min", "1h": "1Hour", "4h": "4Hour", "1d": "1Day",
};

interface RawBar { t: string; o: number; h: number; l: number; c: number; v: number }
interface BarsResponse { bars: RawBar[] | null; symbol: string; next_page_token: string | null }

async function fetchAllBars(
  symbol: string, timeframe: string, startISO: string, feed: string,
  credentials: AlpacaCredentials, fetchImpl: typeof fetch
): Promise<RawBar[]> {
  const bars: RawBar[] = [];
  let pageToken: string | null = null;
  let pages = 0;
  do {
    const params = new URLSearchParams({ timeframe, start: startISO, limit: "10000", adjustment: "all", feed, sort: "asc" });
    if (pageToken) params.set("page_token", pageToken);
    const url = `https://${DATA_HOST}/v2/stocks/${encodeURIComponent(symbol)}/bars?${params}`;
    const res = await fetchImpl(url, {
      headers: { "APCA-API-KEY-ID": credentials.keyId, "APCA-API-SECRET-KEY": credentials.secretKey },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Alpaca stock history ${symbol} → HTTP ${res.status}: ${text.slice(0, 200)}`);
    const body = JSON.parse(text) as BarsResponse;
    if (body.bars) bars.push(...body.bars);
    pageToken = body.next_page_token;
    if (++pages % 5 === 0) log(`  …${bars.length} ${timeframe} bars for ${symbol} so far`);
  } while (pageToken);
  return bars;
}

/**
 * Download `years` of adjusted stock/ETF bars, cached on disk. Refreshes only if
 * the cache is missing or its newest bar is over a day stale. Never fabricates.
 */
export async function loadStockHistory(
  symbol: string, interval: string, years: number,
  credentials: AlpacaCredentials = loadAlpacaCredentials(),
  fetchImpl: typeof fetch = fetch
): Promise<Candle[]> {
  const timeframe = TIMEFRAMES[interval];
  if (!timeframe) throw new Error(`Unsupported stock timeframe "${interval}" — supported: ${Object.keys(TIMEFRAMES).join(", ")}`);
  const intervalMs = intervalToMs(interval);
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  const cachePath = path.join(HISTORY_DIR, `${symbol}-${interval}-${years}y.json`);

  if (fs.existsSync(cachePath)) {
    const cached = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Candle[];
    const lastClose = cached.length ? cached[cached.length - 1].closeTime : 0;
    if (Date.now() - lastClose < 86_400_000) {
      log(`History cache hit: ${cached.length} real ${interval} bars for ${symbol}`);
      return cached;
    }
    log(`History cache stale for ${symbol} ${interval} — refreshing`);
  }

  const startISO = new Date(Date.now() - years * 365.25 * 86_400_000).toISOString();
  log(`Downloading ~${years}y of ${interval} ${symbol} bars from ${DATA_HOST} (paginated)…`);
  const raw = await fetchAllBars(symbol, timeframe, startISO, process.env.ALPACA_DATA_FEED ?? "iex", credentials, fetchImpl);
  if (raw.length === 0) {
    throw new Error(`Alpaca returned no ${interval} bars for ${symbol} — refusing to invent candles (bad symbol or feed lacks coverage).`);
  }
  const seen = new Set<number>();
  const candles: Candle[] = [];
  for (const b of raw) {
    const openTime = Date.parse(b.t);
    if (seen.has(openTime)) continue;
    seen.add(openTime);
    candles.push({ openTime, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v, closeTime: openTime + intervalMs - 1 });
  }
  candles.sort((a, b) => a.openTime - b.openTime);
  fs.writeFileSync(cachePath, JSON.stringify(candles));
  log(`Downloaded ${candles.length} real ${interval} bars for ${symbol}: ${new Date(candles[0].openTime).toISOString().slice(0, 10)} → ${new Date(candles[candles.length - 1].openTime).toISOString().slice(0, 10)}`);
  return candles;
}
