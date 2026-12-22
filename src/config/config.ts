import type { BotConfig } from "../core/types.js";
import type { RiskLimits } from "../risk/riskManager.js";

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`Env var ${name}="${raw}" is not a number`);
  return parsed;
}

/** All knobs in one place. Override via env vars or a .env-style export. */
export function loadConfig(): BotConfig {
  return {
    symbol: process.env.SYMBOL ?? "BTCUSDT",
    interval: process.env.INTERVAL ?? "5m",
    fastMA: num("FAST_MA", 9),
    slowMA: num("SLOW_MA", 21),
    quantity: num("QUANTITY", 0.001),
    maxPosition: num("MAX_POSITION", 0.01),
    lookback: num("LOOKBACK", 500),
    forwardCandles: num("FORWARD_CANDLES", 12),
    roundTripCostPct: num("ROUND_TRIP_COST_PCT", 0.1),
  };
}

/** Hard limits for the risk manager. Conservative defaults; env-overridable. */
export function loadRiskLimits(): RiskLimits {
  return {
    maxPositionQty: num("MAX_POSITION", 0.01),
    maxTradeNotionalUsd: num("MAX_TRADE_NOTIONAL_USD", 200),
    maxDailyLossUsd: num("MAX_DAILY_LOSS_USD", 500),
    maxAccountAgeMs: num("MAX_ACCOUNT_AGE_MS", 60_000),
  };
}
