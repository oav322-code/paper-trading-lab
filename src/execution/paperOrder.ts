import type { PaperOrder } from "../core/types.js";
import { log } from "../core/log.js";

/**
 * Paper execution only. This module is the ONLY place an "order" exists, and it
 * refuses anything that is not paper mode. There is no live endpoint, no API key,
 * and no code path that could reach a real broker — this guardrail is structural.
 */
export function executePaperOrder(
  symbol: string,
  side: "BUY" | "SELL",
  price: number,
  quantity: number,
  reason: string,
  mode: string = "paper"
): PaperOrder {
  if (mode !== "paper") {
    throw new Error(
      `Execution blocked: mode "${mode}" is not "paper". Live trading does not exist in this bot.`
    );
  }
  const order: PaperOrder = {
    timestamp: new Date().toISOString(),
    symbol,
    side,
    price,
    quantity,
    mode: "paper",
    reason,
  };
  log(`PAPER ORDER (simulated, no real trade): ${side} ${quantity} ${symbol} @ ${price} — ${reason}`);
  return order;
}
