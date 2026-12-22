import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../src/core/types.js";
import {
  toEt,
  simulateDay,
  groupByEtSession,
  runOrb,
  DEFAULT_ORB_PARAMS,
  type OrbParams,
} from "../src/strategies/esOpeningRange.js";
import { computeStats } from "../src/apps/orbBacktest.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────
// These are hand-built bars to exercise the engine's LOGIC — they are NOT real
// ES data and prove nothing about profitability. Real backtests use data/es/.

const INTERVAL = 5 * 60_000;

/** epoch ms for a given ET wall-clock during EDT (summer, UTC-4). */
function etMs(dateISO: string, minutesSinceMidnight: number): number {
  const [y, m, d] = dateISO.split("-").map(Number);
  const h = Math.floor(minutesSinceMidnight / 60);
  const min = minutesSinceMidnight % 60;
  return Date.UTC(y, m - 1, d, h + 4, min); // EDT = UTC-4
}

function bar(dateISO: string, minET: number, o: number, h: number, l: number, c: number): Candle {
  const t = etMs(dateISO, minET);
  return { openTime: t, open: o, high: h, low: l, close: c, volume: 100, closeTime: t + INTERVAL - 1 };
}

const params: OrbParams = { ...DEFAULT_ORB_PARAMS };

test("toEt maps a summer ET open to 570 minutes on the right calendar day", () => {
  const et = toEt(etMs("2026-07-06", 9 * 60 + 30));
  assert.equal(et.day, "2026-07-06");
  assert.equal(et.minutes, 570);
});

test("opening range = high/low of the first six 5-min bars only", () => {
  const day = "2026-07-06";
  const bars: Candle[] = [
    bar(day, 570, 5000, 5002, 5000, 5001),
    bar(day, 575, 5001, 5005, 5000, 5004), // ORH = 5005
    bar(day, 580, 5004, 5004, 5000, 5002), // ORL = 5000
    bar(day, 585, 5002, 5003, 5001, 5002),
    bar(day, 590, 5002, 5003, 5001, 5002),
    bar(day, 595, 5002, 5003, 5001, 5002),
    // a later bar with a wider high must NOT widen the range
    bar(day, 600, 5002, 5099, 5001, 5003),
  ];
  const res = simulateDay(day, bars, params);
  assert.equal(res.rangeHigh, 5005);
  assert.equal(res.rangeLow, 5000);
  assert.equal(res.rangePts, 5);
});

test("long breakout that reaches 1R target books +1R and correct ES dollars", () => {
  const day = "2026-07-06";
  const range = [
    bar(day, 570, 5000, 5005, 5000, 5002),
    bar(day, 575, 5002, 5005, 5000, 5003),
    bar(day, 580, 5003, 5005, 5000, 5003),
    bar(day, 585, 5003, 5005, 5000, 5003),
    bar(day, 590, 5003, 5005, 5000, 5003),
    bar(day, 595, 5003, 5005, 5000, 5003),
  ];
  const post = [
    bar(day, 600, 5004, 5007, 5003, 5006), // close 5006 > ORH 5005 → long
    bar(day, 605, 5006, 5013, 5006, 5010), // high 5013 >= target 5012.5 → target
  ];
  const res = simulateDay(day, [...range, ...post], { ...params, slippageTicks: 1, commissionPerRT: 4 });
  const t = res.trade!;
  assert.equal(res.status, "traded");
  assert.equal(t.direction, "long");
  assert.equal(t.entryPrice, 5006.25); // 5006 + 1 tick slippage
  assert.equal(t.stop, 5000);
  assert.equal(t.target, 5012.5); // entry + 1R (R = 6.25)
  assert.equal(t.exitReason, "target");
  assert.ok(Math.abs(t.r - 1.0) < 1e-9);
  // points 6.25 × $50 − $4 commission
  assert.ok(Math.abs(t.netUsd - (6.25 * 50 - 4)) < 1e-9);
});

test("stop is the opposite range edge; a long stop-out books a loss", () => {
  const day = "2026-07-07";
  const range = [
    bar(day, 570, 5000, 5005, 5000, 5002),
    bar(day, 575, 5002, 5005, 5000, 5003),
    bar(day, 580, 5003, 5005, 5000, 5003),
    bar(day, 585, 5003, 5005, 5000, 5003),
    bar(day, 590, 5003, 5005, 5000, 5003),
    bar(day, 595, 5003, 5005, 5000, 5003),
  ];
  const post = [
    bar(day, 600, 5004, 5007, 5003, 5006), // long entry @ 5006.25, stop 5000
    bar(day, 605, 5006, 5006, 4999, 5001), // low 4999 <= stop 5000 → stop
  ];
  const res = simulateDay(day, [...range, ...post], { ...params, slippageTicks: 1, commissionPerRT: 4 });
  const t = res.trade!;
  assert.equal(t.exitReason, "stop");
  assert.ok(t.netUsd < 0, "stop-out must be a loss");
  assert.ok(t.r < 0);
});

test("no bar closes beyond the range ⇒ no-breakout, no trade", () => {
  const day = "2026-07-08";
  const bars = [
    bar(day, 570, 5000, 5005, 5000, 5002),
    bar(day, 575, 5002, 5005, 5000, 5003),
    bar(day, 580, 5003, 5005, 5000, 5003),
    bar(day, 585, 5003, 5005, 5000, 5003),
    bar(day, 590, 5003, 5005, 5000, 5003),
    bar(day, 595, 5003, 5005, 5000, 5003),
    bar(day, 600, 5003, 5004, 5001, 5003), // stays inside
    bar(day, 605, 5003, 5004, 5001, 5002),
  ];
  const res = simulateDay(day, bars, params);
  assert.equal(res.status, "no-breakout");
  assert.equal(res.trade, null);
});

test("range-width filters skip too-wide and too-tight days", () => {
  const day = "2026-07-09";
  const wide = [
    bar(day, 570, 5000, 5100, 5000, 5050), // 100-pt range
    bar(day, 575, 5050, 5100, 5000, 5050),
    bar(day, 580, 5050, 5100, 5000, 5050),
    bar(day, 585, 5050, 5100, 5000, 5050),
    bar(day, 590, 5050, 5100, 5000, 5050),
    bar(day, 595, 5050, 5100, 5000, 5050),
    bar(day, 600, 5050, 5200, 5050, 5150),
  ];
  assert.equal(simulateDay(day, wide, params).status, "range-too-wide");

  const tight = [
    bar(day, 570, 5000, 5000.5, 5000, 5000.25),
    bar(day, 575, 5000, 5000.5, 5000, 5000.25),
    bar(day, 580, 5000, 5000.5, 5000, 5000.25),
    bar(day, 585, 5000, 5000.5, 5000, 5000.25),
    bar(day, 590, 5000, 5000.5, 5000, 5000.25),
    bar(day, 595, 5000, 5000.5, 5000, 5000.25),
    bar(day, 600, 5000, 5010, 5000, 5008),
  ];
  assert.equal(simulateDay(day, tight, params).status, "range-too-tight");
});

test("bars outside 09:30–16:00 ET are excluded from the session", () => {
  const day = "2026-07-10";
  const bars = [
    bar(day, 540, 4990, 4995, 4985, 4990), // 09:00 ET pre-open — excluded
    bar(day, 570, 5000, 5005, 5000, 5002),
    bar(day, 960, 5010, 5015, 5008, 5012), // 16:00 ET — excluded (>= close)
  ];
  const grouped = groupByEtSession(bars);
  assert.equal(grouped.get(day)!.length, 1, "only the 09:30 bar is in-session");
});

test("computeStats aggregates a multi-day run coherently", () => {
  const mkDayLong = (day: string, targetHit: boolean): Candle[] => {
    const range = [570, 575, 580, 585, 590, 595].map((m) => bar(day, m, 5000, 5005, 5000, 5003));
    const entry = bar(day, 600, 5004, 5007, 5003, 5006);
    const resolve = targetHit
      ? bar(day, 605, 5006, 5013, 5006, 5010) // target
      : bar(day, 605, 5006, 5006, 4999, 5001); // stop
    return [...range, entry, resolve];
  };
  const bars = [...mkDayLong("2026-07-06", true), ...mkDayLong("2026-07-07", false)];
  const results = runOrb(bars, params);
  const stats = computeStats(results);
  assert.equal(stats.daysTraded, 2);
  assert.equal(stats.wins, 1);
  assert.equal(stats.losses, 1);
  assert.equal(stats.winRatePct, 50);
});
