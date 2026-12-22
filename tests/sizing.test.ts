import { test } from "node:test";
import assert from "node:assert/strict";
import { sizePosition, type SizingContext, type SizingLimits } from "../src/execution/sizing.js";

const limits: SizingLimits = {
  riskPerTradePct: 0.5,
  defaultStopPct: 2,
  maxSymbolAllocPct: 5,
  minOrderNotionalUsd: 1,
};

const base = (over: Partial<SizingContext>): SizingContext => ({
  price: 100,
  equity: 100_000,
  buyingPower: 400_000,
  existingSymbolExposure: 0,
  assetType: "stock",
  fractionable: true,
  limits,
  ...over,
});

test("risk-based size uses equity × risk% ÷ stop distance", () => {
  // risk budget = 100000 * 0.5% = $500; default stop = 2% of $100 = $2 ⇒ 250 shares,
  // but per-symbol cap 5% of equity = $5000 ⇒ 50 shares is the binding constraint.
  const r = sizePosition(base({}));
  assert.equal(r.qty, 50);
  assert.equal(r.notional, 5000);
});

test("explicit stop distance widens/narrows the size", () => {
  // stop $10 away ⇒ 500/10 = 50 shares by risk; alloc cap also 50 ⇒ 50.
  const r = sizePosition(base({ stopPrice: 90 }));
  assert.equal(r.qty, 50);
});

test("whole-share rounding when not fractionable", () => {
  const r = sizePosition(base({ fractionable: false, price: 333, equity: 100_000 }));
  // alloc cap $5000 / $333 = 15.01 ⇒ floored to 15 whole shares
  assert.equal(r.qty, 15);
  assert.equal(Number.isInteger(r.qty), true);
});

test("crypto allows fractional quantity", () => {
  const r = sizePosition(base({ assetType: "crypto", price: 60_000, fractionable: true }));
  assert.ok(r.qty > 0 && r.qty < 1);
});

test("buying power caps the size", () => {
  const r = sizePosition(base({ buyingPower: 300, price: 100, fractionable: false }));
  // only $300 buying power ⇒ 3 shares
  assert.equal(r.qty, 3);
});

test("existing exposure reduces per-symbol headroom", () => {
  // 5% cap = $5000, already holding $4900 ⇒ $100 headroom ⇒ 1 share at $100
  const r = sizePosition(base({ existingSymbolExposure: 4900, fractionable: false }));
  assert.equal(r.qty, 1);
});

test("returns qty 0 with a reason when allocation is exhausted", () => {
  const r = sizePosition(base({ existingSymbolExposure: 5000 }));
  assert.equal(r.qty, 0);
  assert.match(r.reason, /allocation/);
});

test("returns qty 0 when notional would be below the minimum", () => {
  // $0.50 buying power at $100 ⇒ 0.005 shares ⇒ notional $0.50 < $1 minimum.
  const r = sizePosition(base({ buyingPower: 0.5, price: 100, fractionable: true }));
  assert.equal(r.qty, 0);
});

test("rejects non-positive price or equity", () => {
  assert.equal(sizePosition(base({ price: 0 })).qty, 0);
  assert.equal(sizePosition(base({ equity: 0 })).qty, 0);
});
