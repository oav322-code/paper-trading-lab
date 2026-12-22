import fs from "node:fs";
import path from "node:path";

/**
 * Trade ledger v2: one JSON object per line in data/trade-ledger.jsonl.
 * Every proposed trade lands here — approved, rejected, dry-run, submitted,
 * or errored — so the evidence report sees the whole picture, not just fills.
 * (The legacy data/ledger.csv remains for replay/memory decisions.)
 */

export interface TradeRecord {
  time: string;
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  intendedPrice: number;
  /** Actual average fill price from the broker; null until/unless filled. */
  fillPrice: number | null;
  strategy: string;
  reason: string;
  riskApproved: boolean;
  riskResult: string;
  orderId: string | null;
  clientOrderId: string;
  status: "rejected" | "dry-run" | "error" | "submitted" | "filled" | "partially_filled" | "canceled" | "expired";
  mode: "dry-run" | "paper";
  /** Realized profit/loss in USD, filled in when a round trip closes. */
  pnl: number | null;
  // --- v3 multi-asset fields (optional; older records omit them and still parse) ---
  /** stock | etf | crypto | unknown at decision time. */
  assetType?: string;
  /** open | closed | unknown market session when the signal was evaluated. */
  marketSession?: string;
  /** Candle timeframe, e.g. "5m", "1h". */
  timeframe?: string;
  /** The raw signal that led to this record: BUY | SELL | HOLD. */
  signalAction?: string;
}

export const DEFAULT_TRADE_LEDGER_PATH = path.resolve("data", "trade-ledger.jsonl");

export function appendTradeRecord(record: TradeRecord, filePath = DEFAULT_TRADE_LEDGER_PATH): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(record) + "\n");
}

export function readTradeRecords(filePath = DEFAULT_TRADE_LEDGER_PATH): TradeRecord[] {
  if (!fs.existsSync(filePath)) return [];
  const records: TradeRecord[] = [];
  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as TradeRecord);
    } catch {
      // A corrupt line must not take the whole ledger down; skip it loudly.
      console.error(`trade-ledger: skipping unparseable line: ${line.slice(0, 80)}`);
    }
  }
  return records;
}
