export interface Candle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

export type Action = "BUY" | "SELL" | "HOLD" | "SKIP";

export interface Signal {
  action: "BUY" | "SELL" | "HOLD";
  reason: string;
  price: number;
  time: number;
}

export interface RiskDecision {
  approved: boolean;
  finalAction: Action;
  quantity: number;
  reason: string;
}

export interface PaperOrder {
  timestamp: string;
  symbol: string;
  side: "BUY" | "SELL";
  price: number;
  quantity: number;
  mode: "paper";
  reason: string;
}

export interface LedgerRow {
  timestamp: string;
  symbol: string;
  action: Action;
  price: number;
  quantity: number;
  reason: string;
  mode: string;
  outcome: "win" | "loss" | "flat" | "skipped" | "open";
  pnl: number;
}

export interface ReplaySetup {
  index: number;
  time: number;
  direction: "BUY" | "SELL";
  entryPrice: number;
  exitPrice: number;
  pnlPct: number;
  outcome: "win" | "loss" | "flat";
}

export interface BotConfig {
  symbol: string;
  interval: string;
  fastMA: number;
  slowMA: number;
  quantity: number;
  maxPosition: number;
  lookback: number;
  forwardCandles: number;
  roundTripCostPct: number;
}
