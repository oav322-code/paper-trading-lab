import type { Broker, BrokerOrder } from "../broker/types.js";
import type { RiskAssessment, TradeIntent } from "../risk/riskManager.js";
import {
  appendTradeRecord,
  readTradeRecords,
  DEFAULT_TRADE_LEDGER_PATH,
  type TradeRecord,
} from "../ledger/tradeLedger.js";
import { log } from "../core/log.js";

/**
 * Execution layer. Hard rules:
 *  - An order is submitted ONLY with an approved RiskAssessment for it.
 *  - DRY-RUN (the default) logs and ledgers the trade but calls no broker.
 *  - Duplicate prevention: a deterministic client order id per
 *    (strategy, symbol, side, signal candle), checked against the local ledger
 *    AND the broker before submission; the broker's own idempotency rejection
 *    is the final backstop.
 *  - A failed submission is NEVER retried automatically — the error and the
 *    client order id are surfaced so the state can be checked first.
 */

export interface ExecutorOptions {
  dryRun: boolean;
  ledgerPath?: string;
}

/** Optional v3 metadata stamped onto every ledger record for a trade. */
export interface TradeMetadata {
  assetType?: string;
  marketSession?: string;
  timeframe?: string;
  signalAction?: string;
}

export interface ExecutionResult {
  submitted: boolean;
  status: TradeRecord["status"];
  order: BrokerOrder | null;
  message: string;
}

export function clientOrderIdFor(intent: TradeIntent): string {
  return `bot-${intent.strategy}-${intent.symbol}-${intent.side}-${intent.signalTime}`
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 96);
}

export class Executor {
  private readonly broker: Broker;
  private readonly dryRun: boolean;
  private readonly ledgerPath: string;

  constructor(broker: Broker, options: ExecutorOptions) {
    this.broker = broker;
    this.dryRun = options.dryRun;
    this.ledgerPath = options.ledgerPath ?? DEFAULT_TRADE_LEDGER_PATH;
  }

  async execute(intent: TradeIntent, assessment: RiskAssessment, metadata: TradeMetadata = {}): Promise<ExecutionResult> {
    const clientOrderId = clientOrderIdFor(intent);
    const base: Omit<TradeRecord, "status" | "mode"> = {
      time: new Date().toISOString(),
      symbol: intent.symbol,
      side: intent.side,
      qty: intent.qty,
      intendedPrice: intent.intendedPrice,
      fillPrice: null,
      strategy: intent.strategy,
      reason: intent.reason,
      riskApproved: assessment.approved,
      riskResult: assessment.reason,
      orderId: null,
      clientOrderId,
      pnl: null,
      ...(metadata.assetType !== undefined ? { assetType: metadata.assetType } : {}),
      ...(metadata.marketSession !== undefined ? { marketSession: metadata.marketSession } : {}),
      ...(metadata.timeframe !== undefined ? { timeframe: metadata.timeframe } : {}),
      ...(metadata.signalAction !== undefined ? { signalAction: metadata.signalAction } : {}),
    };
    const mode = this.dryRun ? "dry-run" : "paper";

    // 1. No approval, no order — ever.
    if (!assessment.approved) {
      appendTradeRecord({ ...base, status: "rejected", mode }, this.ledgerPath);
      const message = `Trade NOT executed — ${assessment.reason}`;
      log(message);
      return { submitted: false, status: "rejected", order: null, message };
    }

    // 2. Duplicate prevention, local ledger first (works even in dry-run).
    const priorAttempt = readTradeRecords(this.ledgerPath).find(
      (r) => r.clientOrderId === clientOrderId && r.status !== "rejected" && r.status !== "error"
    );
    if (priorAttempt) {
      const message = `Duplicate blocked: ${clientOrderId} already recorded on ${priorAttempt.time} (status ${priorAttempt.status})`;
      log(message);
      return { submitted: false, status: "rejected", order: null, message };
    }

    // 3. Dry-run: log it, ledger it, submit nothing.
    if (this.dryRun) {
      appendTradeRecord({ ...base, status: "dry-run", mode }, this.ledgerPath);
      const message = `DRY-RUN: would submit ${intent.side} ${intent.qty} ${intent.symbol} @ ~$${intent.intendedPrice} (${clientOrderId}) — no order sent`;
      log(message);
      return { submitted: false, status: "dry-run", order: null, message };
    }

    // 4. Broker-side duplicate check before submitting.
    const existing = await this.broker.getOrderByClientId(clientOrderId);
    if (existing) {
      const message = `Duplicate blocked: broker already has ${clientOrderId} (order ${existing.id}, status ${existing.status})`;
      log(message);
      return { submitted: false, status: "rejected", order: existing, message };
    }

    // 5. Submit exactly once; never auto-retry.
    try {
      const order = await this.broker.submitOrder({
        symbol: intent.symbol,
        side: intent.side,
        qty: intent.qty,
        type: "market",
        clientOrderId,
      });
      const status: TradeRecord["status"] = order.status === "filled" ? "filled" : "submitted";
      appendTradeRecord({ ...base, status, mode, orderId: order.id, fillPrice: order.filledAvgPrice }, this.ledgerPath);
      const message = `PAPER order ${order.status}: ${intent.side} ${intent.qty} ${intent.symbol} (order ${order.id})`;
      log(message);
      return { submitted: true, status, order, message };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      appendTradeRecord({ ...base, status: "error", mode, reason: `${intent.reason} | submit failed: ${detail}` }, this.ledgerPath);
      const message =
        `Order submission FAILED and was not retried: ${detail} — check ${clientOrderId} on the broker before acting again.`;
      log(message);
      return { submitted: false, status: "error", order: null, message };
    }
  }
}
