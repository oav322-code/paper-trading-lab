import fs from "node:fs";
import path from "node:path";
import type { Candle } from "../core/types.js";

/**
 * ES bar loader for the ORB engine. Reads bars saved locally — it NEVER invents
 * or gap-fills candles (same discipline as history.ts). Two on-disk formats are
 * accepted, whichever exists (JSON preferred):
 *
 *   data/es/ES-5m.json  — either Candle[] (openTime/…/closeTime, epoch ms) OR a
 *                         generic array of { time|timestamp, open, high, low,
 *                         close, volume } where time is epoch ms, epoch s, or an
 *                         ISO string. This is what `orb:pull` writes.
 *   data/es/ES-5m.csv   — header row with time/timestamp, open, high, low,
 *                         close[, volume]; one bar per line.
 *
 * The 5-minute cadence is used to synthesize closeTime when only an open time is
 * present. Bars are de-duplicated on openTime and returned in time order.
 */

const ES_DIR = path.resolve("data", "es");
const DEFAULT_INTERVAL_MS = 5 * 60_000;

export function esDataDir(): string {
  return ES_DIR;
}

function normalizeTime(v: unknown): number {
  if (typeof v === "number") {
    // Heuristic: seconds vs milliseconds since epoch.
    return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === "string") {
    const asNum = Number(v);
    if (Number.isFinite(asNum) && v.trim() !== "") return normalizeTime(asNum);
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new Error(`Unparseable timestamp: ${JSON.stringify(v)}`);
}

function toCandle(row: Record<string, unknown>, intervalMs: number): Candle {
  const t = normalizeTime(row.openTime ?? row.time ?? row.timestamp ?? row.date);
  const num = (x: unknown): number => {
    const n = typeof x === "number" ? x : Number(x);
    if (!Number.isFinite(n)) throw new Error(`Non-numeric OHLC value: ${JSON.stringify(x)}`);
    return n;
  };
  return {
    openTime: t,
    open: num(row.open),
    high: num(row.high),
    low: num(row.low),
    close: num(row.close),
    volume: row.volume === undefined ? 0 : num(row.volume),
    closeTime: row.closeTime ? normalizeTime(row.closeTime) : t + intervalMs - 1,
  };
}

function parseCsv(text: string, intervalMs: number): Candle[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) throw new Error("CSV has no data rows");
  const header = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const idx = (names: string[]): number => header.findIndex((h) => names.includes(h));
  const ti = idx(["time", "timestamp", "date", "opentime"]);
  const oi = idx(["open"]);
  const hi = idx(["high"]);
  const li = idx(["low"]);
  const ci = idx(["close"]);
  const vi = idx(["volume", "vol"]);
  if ([ti, oi, hi, li, ci].some((i) => i === -1)) {
    throw new Error(`CSV header must include time,open,high,low,close — got: ${header.join(",")}`);
  }
  return lines.slice(1).map((line) => {
    const c = line.split(",");
    return toCandle(
      {
        time: c[ti],
        open: c[oi],
        high: c[hi],
        low: c[li],
        close: c[ci],
        volume: vi === -1 ? 0 : c[vi],
      },
      intervalMs
    );
  });
}

function dedupeSort(bars: Candle[]): Candle[] {
  const seen = new Set<number>();
  const unique = bars.filter((b) => (seen.has(b.openTime) ? false : (seen.add(b.openTime), true)));
  unique.sort((a, b) => a.openTime - b.openTime);
  return unique;
}

/** Persist bars as canonical Candle[] JSON at data/es/<name>.json. */
export function saveEsBars(bars: Candle[], name = "ES-5m"): string {
  fs.mkdirSync(ES_DIR, { recursive: true });
  const file = path.join(ES_DIR, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(dedupeSort(bars)));
  return file;
}

/**
 * Load ES bars from data/es/. Throws a clear, actionable error when nothing is
 * present — the engine must never run on fabricated data.
 */
export function loadEsBars(name = "ES-5m", intervalMs = DEFAULT_INTERVAL_MS): Candle[] {
  const jsonPath = path.join(ES_DIR, `${name}.json`);
  const csvPath = path.join(ES_DIR, `${name}.csv`);

  let raw: Candle[];
  if (fs.existsSync(jsonPath)) {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error(`${jsonPath} is empty or not an array`);
    raw = (parsed as Record<string, unknown>[]).map((r) => toCandle(r, intervalMs));
  } else if (fs.existsSync(csvPath)) {
    raw = parseCsv(fs.readFileSync(csvPath, "utf8"), intervalMs);
  } else {
    throw new Error(
      `No ES data found. Expected ${jsonPath} or ${csvPath}.\n` +
        `Fix: drop a CSV (header: time,open,high,low,close,volume) at ${csvPath}, ` +
        `or have Claude pull ES 5-min bars via the TradingView MCP into ${jsonPath}.`
    );
  }
  return dedupeSort(raw);
}
