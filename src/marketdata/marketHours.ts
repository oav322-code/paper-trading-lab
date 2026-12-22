import type { AlpacaCredentials } from "../broker/alpacaPaper.js";
import type { AssetType } from "../config/watchlist.js";

/**
 * Market-session gate. DEFAULT DENY: if the session cannot be positively
 * confirmed (clock fetch failed, stale, or asset type unknown), the session is
 * "unknown" and the risk layer refuses to execute. Scanning is always allowed;
 * only executability is gated.
 *
 * Equity hours come from Alpaca's /v2/clock on the SAME pinned paper host as
 * the trading adapter (read-only endpoint). Crypto trades around the clock.
 */

export type MarketSession = "open" | "closed" | "unknown";

const PAPER_HOST = "paper-api.alpaca.markets";
const CLOCK_CACHE_MS = 60_000;

export interface MarketClock {
  isOpen: boolean;
  nextOpen: string;
  nextClose: string;
  fetchedAt: number;
}

interface RawClock { is_open: boolean; next_open: string; next_close: string }

export async function fetchMarketClock(
  credentials: AlpacaCredentials,
  fetchImpl: typeof fetch = fetch
): Promise<MarketClock> {
  const res = await fetchImpl(`https://${PAPER_HOST}/v2/clock`, {
    headers: {
      "APCA-API-KEY-ID": credentials.keyId,
      "APCA-API-SECRET-KEY": credentials.secretKey,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Alpaca clock → HTTP ${res.status}`);
  const raw = (await res.json()) as RawClock;
  return { isOpen: raw.is_open, nextOpen: raw.next_open, nextClose: raw.next_close, fetchedAt: Date.now() };
}

/**
 * Session for an asset type given a clock snapshot (or null when the clock is
 * unavailable). Pure — the scanner injects the clock; tests inject anything.
 */
export function sessionFor(assetType: AssetType, clock: MarketClock | null, now = Date.now()): MarketSession {
  if (assetType === "crypto") return "open";
  if (assetType === "unknown") return "unknown"; // unconfirmed asset ⇒ unconfirmed session
  if (!clock) return "unknown";
  if (now - clock.fetchedAt > CLOCK_CACHE_MS * 5) return "unknown"; // stale snapshot proves nothing
  return clock.isOpen ? "open" : "closed";
}

/** Cached clock supplier: at most one Alpaca call per CLOCK_CACHE_MS; failure ⇒ null (⇒ "unknown"). */
export function createClockSupplier(
  credentials: AlpacaCredentials,
  fetchImpl: typeof fetch = fetch
): () => Promise<MarketClock | null> {
  let cached: MarketClock | null = null;
  return async () => {
    if (cached && Date.now() - cached.fetchedAt < CLOCK_CACHE_MS) return cached;
    try {
      cached = await fetchMarketClock(credentials, fetchImpl);
    } catch {
      cached = null; // default deny — never guess the session
    }
    return cached;
  };
}
