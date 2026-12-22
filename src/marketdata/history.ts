import fs from "node:fs";
import path from "node:path";
import type { Candle } from "../core/types.js";
import { log } from "../core/log.js";

const HISTORY_DIR = path.resolve("data", "history");

// Same endpoint order as market.ts; api.binance.com is geo-blocked in some regions.
const ENDPOINTS = [
  "https://api.binance.com",
  "https://api1.binance.com",
  "https://api2.binance.com",
  "https://api.binance.us",
];

type RawKline = [number, string, string, string, string, string, number, ...unknown[]];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(base: string, symbol: string, interval: string, startTime: number): Promise<Candle[]> {
  const url = `${base}/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${startTime}&limit=1000`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  const body = await res.json();
  if (!res.ok || !Array.isArray(body)) {
    throw new Error(`${base}: ${JSON.stringify(body).slice(0, 120)}`);
  }
  return (body as RawKline[]).map((k) => ({
    openTime: k[0],
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
    closeTime: k[6],
  }));
}

/**
 * Download `years` of real candles, paginated 1000 at a time, cached on disk so
 * the tournament doesn't re-download. Cache is refreshed if it's missing or stale
 * by more than one day. Never generates or fills gaps with synthetic candles.
 */
export async function loadHistory(symbol: string, interval: string, years: number): Promise<Candle[]> {
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  const cachePath = path.join(HISTORY_DIR, `${symbol}-${interval}-${years}y.json`);
  const startTime = Date.now() - years * 365.25 * 86_400_000;

  if (fs.existsSync(cachePath)) {
    const cached = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Candle[];
    const lastClose = cached.length ? cached[cached.length - 1].closeTime : 0;
    if (Date.now() - lastClose < 86_400_000) {
      log(`History cache hit: ${cached.length} real ${interval} candles for ${symbol} (${cachePath})`);
      return cached;
    }
    log(`History cache stale for ${symbol} ${interval} — refreshing`);
  }

  // Find a working endpoint once, then page through it.
  let base: string | null = null;
  let lastError = "";
  for (const candidate of ENDPOINTS) {
    try {
      await fetchPage(candidate, symbol, interval, Date.now() - 3_600_000);
      base = candidate;
      break;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  if (!base) {
    throw new Error(`No market data endpoint reachable (${lastError}). Refusing to invent candles.`);
  }

  log(`Downloading ~${years}y of ${interval} ${symbol} candles from ${base} (1000 per request)…`);
  const candles: Candle[] = [];
  let cursor = Math.floor(startTime);
  let pages = 0;
  while (true) {
    const page = await fetchPage(base, symbol, interval, cursor);
    if (page.length === 0) break;
    // Drop the still-open final candle if present.
    const closed = page.filter((c) => c.closeTime <= Date.now());
    candles.push(...closed);
    pages++;
    if (pages % 25 === 0) {
      log(`  …${candles.length} candles so far (through ${new Date(candles[candles.length - 1].closeTime).toISOString().slice(0, 10)})`);
    }
    if (page.length < 1000 || closed.length < page.length) break;
    cursor = page[page.length - 1].closeTime + 1;
    await sleep(120); // stay far under the public rate limit
  }

  // De-duplicate on openTime in case of page overlap.
  const seen = new Set<number>();
  const unique = candles.filter((c) => (seen.has(c.openTime) ? false : (seen.add(c.openTime), true)));
  unique.sort((a, b) => a.openTime - b.openTime);

  if (unique.length === 0) throw new Error(`No historical data returned for ${symbol} ${interval}`);
  fs.writeFileSync(cachePath, JSON.stringify(unique));
  log(
    `Downloaded ${unique.length} real candles: ${new Date(unique[0].openTime).toISOString().slice(0, 10)} → ` +
      `${new Date(unique[unique.length - 1].closeTime).toISOString().slice(0, 10)} (cached at ${cachePath})`
  );
  return unique;
}
