import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionFor, type MarketClock } from "../src/marketdata/marketHours.js";

const freshClock = (isOpen: boolean, now = Date.now()): MarketClock => ({
  isOpen,
  nextOpen: "",
  nextClose: "",
  fetchedAt: now,
});

test("crypto is always open regardless of the clock", () => {
  assert.equal(sessionFor("crypto", null), "open");
  assert.equal(sessionFor("crypto", freshClock(false)), "open");
});

test("equities/ETFs reflect the clock when the snapshot is fresh", () => {
  assert.equal(sessionFor("stock", freshClock(true)), "open");
  assert.equal(sessionFor("etf", freshClock(true)), "open");
  assert.equal(sessionFor("stock", freshClock(false)), "closed");
});

test("default deny: no clock ⇒ unknown session for equities", () => {
  assert.equal(sessionFor("stock", null), "unknown");
  assert.equal(sessionFor("etf", null), "unknown");
});

test("default deny: unknown asset type ⇒ unknown session", () => {
  assert.equal(sessionFor("unknown", freshClock(true)), "unknown");
});

test("default deny: a stale clock snapshot proves nothing", () => {
  const now = 1_000_000_000_000;
  const stale = { ...freshClock(true, now - 10 * 60_000), fetchedAt: now - 10 * 60_000 };
  assert.equal(sessionFor("stock", stale, now), "unknown");
});
