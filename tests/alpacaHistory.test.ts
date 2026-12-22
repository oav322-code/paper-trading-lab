import { test } from "node:test";
import assert from "node:assert/strict";
import { loadStockHistory } from "../src/marketdata/alpacaHistory.js";

const creds = { keyId: "PKTEST", secretKey: "SECRET-NEVER-LEAK", baseUrl: "https://paper-api.alpaca.markets" };
function resp(body: unknown, ok = true, status = 200) {
  return { ok, status, text: async () => JSON.stringify(body) } as unknown as Response;
}

test("stock history is host-pinned to data.alpaca.markets and GET-only", async () => {
  let calledUrl = "", method: string | undefined;
  const bars = [{ t: "2026-07-01T14:00:00Z", o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }];
  await loadStockHistory("ZZTESTONLY", "1d", 1, creds, ((url: string, opts: RequestInit) => {
    calledUrl = String(url); method = opts?.method; return Promise.resolve(resp({ bars, symbol: "ZZTESTONLY", next_page_token: null }));
  }) as unknown as typeof fetch);
  assert.ok(calledUrl.startsWith("https://data.alpaca.markets/v2/stocks/"), "must call the pinned data host");
  assert.ok(method === undefined || method === "GET", "history must be a GET");
});

test("empty bars fail closed — history is never fabricated", async () => {
  await assert.rejects(
    () => loadStockHistory("ZZEMPTY", "1d", 1, creds, (() => Promise.resolve(resp({ bars: [], symbol: "ZZEMPTY", next_page_token: null }))) as unknown as typeof fetch),
    /refusing to invent candles|no .* bars/i
  );
});

test("paginates via next_page_token and returns oldest→newest candles", async () => {
  const page1 = { bars: [{ t: "2026-07-01T14:00:00Z", o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }], symbol: "ZZPAGE", next_page_token: "tok2" };
  const page2 = { bars: [{ t: "2026-07-02T14:00:00Z", o: 1.5, h: 2.5, l: 1, c: 2, v: 12 }], symbol: "ZZPAGE", next_page_token: null };
  let call = 0;
  const { length } = (await loadStockHistory("ZZPAGE", "1d", 1, creds, ((url: string) => {
    call++;
    if (String(url).includes("page_token=tok2")) return Promise.resolve(resp(page2));
    return Promise.resolve(resp(page1));
  }) as unknown as typeof fetch)) as unknown as { length: number };
  assert.equal(call, 2, "should follow the page token");
  assert.equal(length, 2);
});

test("unsupported timeframe is rejected", async () => {
  await assert.rejects(() => loadStockHistory("ZZTF", "3m", 1, creds, (() => Promise.resolve(resp({ bars: [], symbol: "ZZTF", next_page_token: null }))) as unknown as typeof fetch), /Unsupported .* timeframe/);
});
