import type { RiskDecision, Signal } from "../core/types.js";

export function checkRisk(signal: Signal, quantity: number, maxPosition: number): RiskDecision {
  if (signal.action === "HOLD") {
    return {
      approved: false,
      finalAction: "HOLD",
      quantity: 0,
      reason: "No trade signal, so there is nothing for risk to approve",
    };
  }
  if (quantity <= 0) {
    return {
      approved: false,
      finalAction: "SKIP",
      quantity,
      reason: `Configured quantity ${quantity} is not a positive size, so the trade is skipped`,
    };
  }
  if (quantity > maxPosition) {
    return {
      approved: false,
      finalAction: "SKIP",
      quantity,
      reason: `Quantity ${quantity} exceeds max position ${maxPosition}, so the trade is skipped`,
    };
  }
  return {
    approved: true,
    finalAction: signal.action,
    quantity,
    reason: `Quantity ${quantity} is within max position ${maxPosition}, so the ${signal.action} is approved`,
  };
}
