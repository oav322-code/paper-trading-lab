import { test } from "node:test";
import assert from "node:assert/strict";
import { AlpacaPaperBroker, loadAlpacaCredentials } from "../src/broker/alpacaPaper.js";
import { MockBroker } from "../src/broker/mock.js";
import { toAlpacaSymbol } from "../src/broker/symbols.js";

const FAKE_CREDS = { keyId: "test-key", secretKey: "test-secret" };
const paperCreds = { ...FAKE_CREDS, baseUrl: "https://paper-api.alpaca.markets" };

/** fetch stub that serves canned JSON per path and records every request URL. */
function fakeFetch(routes: Record<string, unknown>, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    for (const [pathPrefix, payload] of Object.entries(routes)) {
      if (url.includes(pathPrefix)) {
        return new Response(JSON.stringify(payload), { status: 200 });
      }
    }
    return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
  }) as typeof fetch;
}

const PAPER_ACCOUNT = {
  account_number: "PA3TEST00001",
  equity: "100000",
  last_equity: "100000",
  cash: "100000",
  buying_power: "100000",
  currency: "USD",
};

const RAW_ORDER = {
  id: "ord-1",
  client_order_id: "cid-1",
  symbol: "BTC/USD",
  side: "buy",
  qty: "0.001",
  filled_qty: "0",
  filled_avg_price: null,
  status: "new",
  submitted_at: "2026-07-12T00:00:00Z",
};

test("live trading is structurally blocked: live URL is rejected at construction", () => {
  assert.throws(
    () => new AlpacaPaperBroker({ ...FAKE_CREDS, baseUrl: "https://api.alpaca.markets" }),
    /not the Alpaca PAPER endpoint/
  );
  assert.throws(
    () => new AlpacaPaperBroker({ ...FAKE_CREDS, baseUrl: "https://broker-api.alpaca.markets" }),
    /not the Alpaca PAPER endpoint/
  );
  assert.doesNotThrow(() => new AlpacaPaperBroker(paperCreds));
});

test("a non-paper account number fails verification", async () => {
  const broker = new AlpacaPaperBroker(
    paperCreds,
    fakeFetch({ "/v2/account": { ...PAPER_ACCOUNT, account_number: "LV1234567" } })
  );
  await assert.rejects(broker.verifyPaperAccount(), /does not look like an Alpaca paper account/);
});

test("a PA-prefixed account verifies as paper", async () => {
  const broker = new AlpacaPaperBroker(paperCreds, fakeFetch({ "/v2/account": PAPER_ACCOUNT }));
  const account = await broker.verifyPaperAccount();
  assert.equal(account.isPaper, true);
  assert.equal(account.equity, 100000);
});

test("orders are refused until paper verification has succeeded", async () => {
  const broker = new AlpacaPaperBroker(paperCreds, fakeFetch({ "/v2/account": PAPER_ACCOUNT }));
  await assert.rejects(
    broker.submitOrder({ symbol: "BTCUSDT", side: "buy", qty: 0.001, type: "market", clientOrderId: "x" }),
    /cannot be confirmed as paper/
  );
});

test("after verification, orders go only to the paper host", async () => {
  const calls: string[] = [];
  const broker = new AlpacaPaperBroker(
    paperCreds,
    fakeFetch({ "/v2/orders": RAW_ORDER, "/v2/account": PAPER_ACCOUNT }, calls)
  );
  await broker.verifyPaperAccount();
  const order = await broker.submitOrder({
    symbol: "BTCUSDT",
    side: "buy",
    qty: 0.001,
    type: "market",
    clientOrderId: "cid-1",
  });
  assert.equal(order.id, "ord-1");
  assert.ok(calls.every((c) => c.includes("https://paper-api.alpaca.markets/")), `unexpected host in ${calls}`);
});

test("missing credentials fail fast with a clear message", () => {
  assert.throws(() => loadAlpacaCredentials({} as NodeJS.ProcessEnv), /Missing Alpaca credentials/);
});

test("mock broker enforces the same paper gate", async () => {
  const notPaper = new MockBroker({ isPaper: false, accountNumber: "LIVE001" });
  await assert.rejects(notPaper.verifyPaperAccount(), /not a paper account/);

  const paper = new MockBroker();
  await assert.rejects(
    paper.submitOrder({ symbol: "BTCUSDT", side: "buy", qty: 1, type: "market", clientOrderId: "a" }),
    /cannot be confirmed as paper/
  );
  await paper.verifyPaperAccount();
  const order = await paper.submitOrder({ symbol: "BTCUSDT", side: "buy", qty: 1, type: "market", clientOrderId: "a" });
  assert.equal(order.status, "filled");
});

test("mock broker rejects duplicate client order ids", async () => {
  const broker = new MockBroker();
  await broker.verifyPaperAccount();
  const request = { symbol: "BTCUSDT", side: "buy" as const, qty: 1, type: "market" as const, clientOrderId: "dup-1" };
  await broker.submitOrder(request);
  await assert.rejects(broker.submitOrder(request), /duplicate order rejected/);
});

test("symbol mapping: Binance-style crypto maps to Alpaca pairs, equities pass through", () => {
  assert.equal(toAlpacaSymbol("BTCUSDT"), "BTC/USD");
  assert.equal(toAlpacaSymbol("ETHUSD"), "ETH/USD");
  assert.equal(toAlpacaSymbol("BTC/USD"), "BTC/USD");
  assert.equal(toAlpacaSymbol("AAPL"), "AAPL");
});
