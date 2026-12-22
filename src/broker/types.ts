/**
 * Broker adapter interface. Everything above this layer (strategies, risk,
 * execution) depends only on these types — swapping Alpaca for another broker
 * means writing one new adapter, not rewriting the bot.
 */

export type OrderSide = "buy" | "sell";
export type OrderType = "market" | "limit";

export type OrderStatus =
  | "new"
  | "accepted"
  | "pending"
  | "partially_filled"
  | "filled"
  | "canceled"
  | "expired"
  | "rejected";

export interface BrokerAccount {
  accountNumber: string;
  equity: number;
  lastEquity: number;
  cash: number;
  buyingPower: number;
  currency: string;
  /** True only when the adapter has positively verified a paper/test account. */
  isPaper: boolean;
  /** Epoch ms when this snapshot was fetched — the risk layer checks freshness. */
  fetchedAt: number;
}

export interface BrokerPosition {
  symbol: string;
  qty: number;
  side: "long" | "short";
  marketValue: number;
  avgEntryPrice: number;
  unrealizedPnl: number;
}

export interface OrderRequest {
  /** Bot-native symbol (e.g. BTCUSDT); the adapter maps to its own format. */
  symbol: string;
  side: OrderSide;
  qty: number;
  type: OrderType;
  limitPrice?: number;
  /** Idempotency key — brokers reject a repeat, which is our duplicate guard. */
  clientOrderId: string;
}

export interface BrokerOrder {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: OrderSide;
  qty: number;
  filledQty: number;
  filledAvgPrice: number | null;
  status: OrderStatus;
  submittedAt: string;
}

export interface Broker {
  readonly name: string;
  /**
   * Must throw unless the connected account is provably a paper/test account.
   * Adapters must require this to have succeeded before any order is accepted.
   */
  verifyPaperAccount(): Promise<BrokerAccount>;
  getAccount(): Promise<BrokerAccount>;
  getPositions(): Promise<BrokerPosition[]>;
  getOpenOrders(symbol?: string): Promise<BrokerOrder[]>;
  getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null>;
  submitOrder(request: OrderRequest): Promise<BrokerOrder>;
  cancelOrder(orderId: string): Promise<void>;
}
