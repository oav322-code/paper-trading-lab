/**
 * Watchlist configuration — THE single place where symbols are parsed,
 * normalized, and classified. Nothing else in the app hard-codes symbols.
 *
 * Canonical internal symbol format:
 *   - US stocks / ETFs: plain ticker            AAPL, SPY, BRK.B
 *   - Crypto:           slash pair quoted USD   BTC/USD, ETH/USD
 * Venue-specific spellings (Binance BTCUSDT, etc.) are translated ONLY inside
 * market-data / broker adapters, never above them.
 *
 * Asset types are confirmed from a static table (or an explicit ":type"
 * override in WATCHLIST). A symbol whose type cannot be confirmed is kept for
 * scanning but marked "unknown" — the risk layer default-denies it, so it can
 * never produce an order.
 */

export type AssetType = "stock" | "etf" | "crypto" | "unknown";

export interface WatchlistEntry {
  /** Canonical symbol (AAPL, SPY, BTC/USD). */
  symbol: string;
  assetType: AssetType;
  /** The raw token this entry came from, for error reporting. */
  raw: string;
}

export interface ParsedWatchlist {
  entries: WatchlistEntry[];
  /** Human-readable reasons for every rejected token. */
  problems: string[];
}

export const DEFAULT_WATCHLIST =
  "SPY,QQQ,IWM,AAPL,MSFT,NVDA,AMZN,GOOGL,META,TSLA,AMD,JPM,XLF,XLK";

const KNOWN_ETFS = new Set([
  "SPY", "QQQ", "IWM", "DIA", "VTI", "VOO", "IVV",
  "XLF", "XLK", "XLE", "XLV", "XLI", "XLY", "XLP", "XLU", "XLB", "XLRE", "XLC",
  "GLD", "SLV", "TLT", "HYG", "LQD", "EEM", "EFA", "ARKK", "SMH", "SOXX",
]);

const KNOWN_STOCKS = new Set([
  "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "GOOG", "META", "TSLA", "AMD", "JPM",
  "V", "MA", "BRK.B", "UNH", "XOM", "JNJ", "WMT", "PG", "HD", "COST", "ORCL",
  "CRM", "NFLX", "INTC", "BAC", "KO", "PEP", "ABBV", "MRK", "AVGO", "ADBE",
  "CSCO", "QCOM", "TXN", "DIS", "PYPL", "UBER", "COIN", "GS", "MS", "C", "WFC",
]);

const EQUITY_RE = /^[A-Z]{1,5}(\.[A-Z])?$/;
const CRYPTO_PAIR_RE = /^([A-Z0-9]{2,10})\/(USD|USDT|USDC)$/;
const BINANCE_STYLE_RE = /^([A-Z0-9]{2,10})(USDT|USDC|USD)$/;

/**
 * Normalize one raw symbol to canonical form, or null if unrecognizable.
 * Order matters: a valid 1–5 letter ticker is an equity (so "GLD" never
 * becomes crypto); only non-ticker shapes are tried as crypto.
 */
export function normalizeSymbol(raw: string): string | null {
  const s = raw.trim().toUpperCase();
  if (s === "") return null;
  const pair = CRYPTO_PAIR_RE.exec(s);
  if (pair) return `${pair[1]}/USD`; // USDT/USDC quotes normalize to USD
  if (EQUITY_RE.test(s)) return s;
  const binance = BINANCE_STYLE_RE.exec(s);
  if (binance) return `${binance[1]}/USD`;
  return null;
}

export function isCryptoCanonical(symbol: string): boolean {
  return symbol.includes("/");
}

/** Classify a canonical symbol. "unknown" = scan-only, never executable. */
export function classifyAssetType(symbol: string): AssetType {
  if (isCryptoCanonical(symbol)) return "crypto";
  if (KNOWN_ETFS.has(symbol)) return "etf";
  if (KNOWN_STOCKS.has(symbol)) return "stock";
  return "unknown";
}

const TYPE_OVERRIDES: Record<string, AssetType> = {
  stock: "stock",
  etf: "etf",
  crypto: "crypto",
};

/**
 * Parse a comma-separated watchlist ("SPY,AAPL,BTC/USD" — optionally
 * "SYM:etf" to override classification). Invalid tokens are reported in
 * `problems` and skipped; duplicates (after normalization) are dropped.
 */
export function parseWatchlist(raw: string): ParsedWatchlist {
  const entries: WatchlistEntry[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();

  for (const token of raw.split(",")) {
    const trimmed = token.trim();
    if (trimmed === "") continue;

    const [symPart, typePart, ...extra] = trimmed.split(":");
    if (extra.length > 0) {
      problems.push(`"${trimmed}": too many ":" separators — expected SYMBOL or SYMBOL:type`);
      continue;
    }
    let override: AssetType | undefined;
    if (typePart !== undefined) {
      override = TYPE_OVERRIDES[typePart.trim().toLowerCase()];
      if (!override) {
        problems.push(`"${trimmed}": unknown asset type "${typePart}" — use stock, etf, or crypto`);
        continue;
      }
    }

    const symbol = normalizeSymbol(symPart);
    if (symbol === null) {
      problems.push(`"${trimmed}": not a recognizable ticker (A–Z, 1–5 chars) or crypto pair (BTC/USD)`);
      continue;
    }
    if (override === "crypto" && !isCryptoCanonical(symbol)) {
      problems.push(`"${trimmed}": declared crypto but "${symbol}" is not a crypto pair`);
      continue;
    }
    if (override && override !== "crypto" && isCryptoCanonical(symbol)) {
      problems.push(`"${trimmed}": declared ${override} but "${symbol}" is a crypto pair`);
      continue;
    }
    if (seen.has(symbol)) continue;
    seen.add(symbol);

    entries.push({ symbol, assetType: override ?? classifyAssetType(symbol), raw: trimmed });
  }

  return { entries, problems };
}

/** Watchlist from the WATCHLIST env var, falling back to the research default. */
export function loadWatchlist(env: NodeJS.ProcessEnv = process.env): ParsedWatchlist {
  const raw = env.WATCHLIST && env.WATCHLIST.trim() !== "" ? env.WATCHLIST : DEFAULT_WATCHLIST;
  return parseWatchlist(raw);
}
