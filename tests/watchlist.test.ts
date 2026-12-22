import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseWatchlist,
  normalizeSymbol,
  classifyAssetType,
  loadWatchlist,
  DEFAULT_WATCHLIST,
} from "../src/config/watchlist.js";

test("normalizeSymbol: equities, ETFs, and crypto pairs to canonical form", () => {
  assert.equal(normalizeSymbol("aapl"), "AAPL");
  assert.equal(normalizeSymbol(" SPY "), "SPY");
  assert.equal(normalizeSymbol("BRK.B"), "BRK.B");
  assert.equal(normalizeSymbol("BTC/USD"), "BTC/USD");
  assert.equal(normalizeSymbol("BTC/USDT"), "BTC/USD"); // stablecoin quote normalizes to USD
  assert.equal(normalizeSymbol("BTCUSDT"), "BTC/USD"); // legacy Binance spelling
});

test("normalizeSymbol: rejects garbage", () => {
  assert.equal(normalizeSymbol(""), null);
  assert.equal(normalizeSymbol("TOOLONGSYM"), null);
  assert.equal(normalizeSymbol("A B C"), null);
  assert.equal(normalizeSymbol("123!@#"), null);
});

test("classifyAssetType distinguishes ETF, stock, and crypto", () => {
  assert.equal(classifyAssetType("SPY"), "etf");
  assert.equal(classifyAssetType("XLF"), "etf");
  assert.equal(classifyAssetType("AAPL"), "stock");
  assert.equal(classifyAssetType("BTC/USD"), "crypto");
  assert.equal(classifyAssetType("ZZZZ"), "unknown"); // unknown ticker ⇒ default-deny type
});

test("parseWatchlist: default research watchlist parses fully with correct types", () => {
  const { entries, problems } = parseWatchlist(DEFAULT_WATCHLIST);
  assert.equal(problems.length, 0);
  assert.equal(entries.length, 14);
  const spy = entries.find((e) => e.symbol === "SPY");
  const aapl = entries.find((e) => e.symbol === "AAPL");
  assert.equal(spy?.assetType, "etf");
  assert.equal(aapl?.assetType, "stock");
});

test("parseWatchlist: invalid symbols are reported and skipped, valid ones kept", () => {
  const { entries, problems } = parseWatchlist("AAPL,TOOLONGSYM,,SPY,123");
  assert.deepEqual(entries.map((e) => e.symbol), ["AAPL", "SPY"]);
  assert.equal(problems.length, 2); // TOOLONGSYM and 123
  assert.ok(problems.some((p) => p.includes("TOOLONGSYM")));
});

test("parseWatchlist: de-duplicates after normalization", () => {
  const { entries } = parseWatchlist("BTC/USD,BTCUSDT,btc/usdt");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].symbol, "BTC/USD");
});

test("parseWatchlist: :type override and its validation", () => {
  const { entries, problems } = parseWatchlist("FOO:stock,BAR:etf,BTC/USD:stock");
  assert.equal(entries.find((e) => e.symbol === "FOO")?.assetType, "stock");
  assert.equal(entries.find((e) => e.symbol === "BAR")?.assetType, "etf");
  // crypto pair declared as stock is rejected
  assert.ok(problems.some((p) => p.includes("BTC/USD") || p.includes("BTC/USD:stock")));
});

test("loadWatchlist falls back to the default when WATCHLIST is unset", () => {
  const { entries } = loadWatchlist({} as NodeJS.ProcessEnv);
  assert.equal(entries.length, 14);
});
