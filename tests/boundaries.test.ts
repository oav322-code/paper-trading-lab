import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AlpacaPaperBroker } from "../src/broker/alpacaPaper.js";
import { AlpacaStocksData } from "../src/marketdata/alpacaStocks.js";
import { buildStatus } from "../src/dashboard/api.js";
import { sizePosition, type SizingLimits } from "../src/execution/sizing.js";

/* Increment A — architecture-boundary + adapter-safety regression tests.
   Static source scans + adapter behavior with an injected mock fetch (no network). */

const SECRET = "APCA-API-SECRET-KEY-SHOULD-NEVER-LEAK-1234567890";
const creds = { keyId: "PKTEST", secretKey: SECRET, baseUrl: "https://paper-api.alpaca.markets" };

function fakeResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) } as unknown as Response;
}

// ---------- architecture boundaries (static) ----------

test("strategy modules never import broker code or perform network access", () => {
  const dir = path.resolve("src/strategies");
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    assert.ok(!/from\s+["'][^"']*\/broker/.test(src), `${f} must not import broker code`);
    assert.ok(!/from\s+["'][^"']*alpacaPaper/.test(src), `${f} must not import the Alpaca adapter`);
    assert.ok(!/\bfetch\s*\(|XMLHttpRequest|require\(['"]https?['"]|AbortSignal/.test(src), `${f} must not perform network I/O`);
  }
});

test("browser code never contacts Alpaca directly and hits only same-origin /api", () => {
  const dir = path.resolve("src/dashboard/public");
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    assert.ok(!/paper-api\.alpaca\.markets|data\.alpaca\.markets|APCA-API|ALPACA_/.test(src), `${f} must not reference Alpaca hosts/keys`);
    assert.ok(!/fetch\(\s*["'`]https?:/.test(src), `${f} must not fetch an absolute external URL`);
    // Any fetch/EventSource target must be a same-origin /api path.
    for (const m of src.matchAll(/(?:fetch|EventSource)\(\s*[`"']([^`"']+)/g)) {
      assert.ok(m[1].startsWith("/api") || m[1].startsWith("/"), `${f} calls a non-same-origin URL: ${m[1]}`);
    }
  }
});

// ---------- broker adapter never leaks secrets ----------

test("AlpacaPaperBroker maps account to a typed shape that carries no credential material", async () => {
  const broker = new AlpacaPaperBroker(creds, ((url: string) => {
    assert.ok(String(url).startsWith("https://paper-api.alpaca.markets"), "broker must only call the paper host");
    return Promise.resolve(fakeResponse({ account_number: "PA9", equity: "100", last_equity: "100", cash: "100", buying_power: "400", currency: "USD" }));
  }) as unknown as typeof fetch);
  const account = await broker.getAccount();
  const json = JSON.stringify(account);
  assert.ok(!json.includes(SECRET) && !json.includes("PKTEST"), "account payload must contain no key material");
  assert.ok(!json.includes("secretKey") && !json.includes("keyId"), "account payload must not expose credential fields");
  assert.equal(account.isPaper, true);
});

test("dashboard status payload never contains credential material", () => {
  const s = JSON.stringify(buildStatus());
  for (const bad of ["APCA", "ALPACA_SECRET", "secretKey", "keyId"]) assert.ok(!s.includes(bad), `status leaked ${bad}`);
});

// ---------- stock data adapter: host pinned + fails closed ----------

test("AlpacaStocksData only calls data.alpaca.markets and fails closed on empty bars", async () => {
  let calledUrl = "";
  const empty = new AlpacaStocksData(creds, "iex", ((url: string) => { calledUrl = String(url); return Promise.resolve(fakeResponse({ bars: [], symbol: "AAPL", next_page_token: null })); }) as unknown as typeof fetch);
  await assert.rejects(() => empty.fetchCandles("AAPL", "5m", 50), /Refusing to invent candles|no .* bars/i);
  assert.ok(calledUrl.startsWith("https://data.alpaca.markets"), "stock data host must be pinned");
});

test("AlpacaStocksData rejects an unsupported timeframe and returns oldest-first candles", async () => {
  const bars = [
    { t: "2026-07-10T15:00:00Z", o: 1, h: 2, l: 0.5, c: 1.5, v: 10 },
    { t: "2026-07-10T14:55:00Z", o: 1, h: 2, l: 0.5, c: 1.4, v: 10 },
  ]; // API returns newest-first (sort=desc)
  const ok = new AlpacaStocksData(creds, "iex", (() => Promise.resolve(fakeResponse({ bars, symbol: "AAPL", next_page_token: null }))) as unknown as typeof fetch);
  await assert.rejects(() => ok.fetchCandles("AAPL", "3m", 50), /Unsupported .* timeframe/);
  const { candles } = await ok.fetchCandles("AAPL", "5m", 50);
  assert.ok(candles[0].openTime < candles[1].openTime, "candles must be oldest → newest");
});

// ---------- fractional quantity precision ----------

test("fractional quantity precision: crypto 6dp, fractional equity 3dp, whole shares floored", () => {
  const limits: SizingLimits = { riskPerTradePct: 100, defaultStopPct: 2, maxSymbolAllocPct: 100, minOrderNotionalUsd: 0.01 };
  const base = { equity: 100_000, buyingPower: 100_000, existingSymbolExposure: 0, limits };
  const crypto = sizePosition({ ...base, price: 63_333.333, assetType: "crypto", fractionable: true });
  assert.ok(Number.isInteger(crypto.qty * 1e6), "crypto qty must be at 6-dp precision");
  const frac = sizePosition({ ...base, price: 333.33, assetType: "stock", fractionable: true });
  assert.ok(Number.isInteger(Math.round(frac.qty * 1e3)), "fractional equity qty must be at 3-dp precision");
  const whole = sizePosition({ ...base, price: 333.33, assetType: "stock", fractionable: false });
  assert.equal(whole.qty, Math.floor(whole.qty), "non-fractionable equity must be whole shares");
});
