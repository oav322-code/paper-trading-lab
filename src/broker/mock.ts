import type {
  Broker,
  BrokerAccount,
  BrokerOrder,
  BrokerPosition,
  OrderRequest,
} from "./types.js";

/**
 * Deterministic in-memory broker for tests and offline runs. Behaves like the
 * real adapter where it matters: paper verification gates orders, duplicate
 * client_order_ids are rejected, and failures can be injected.
 */
export class MockBroker implements Broker {
  readonly name = "mock";

  account: BrokerAccount;
  positions: BrokerPosition[] = [];
  orders: BrokerOrder[] = [];

  /** Failure injection for tests. */
  accountUnavailable = false;
  failNextSubmit: Error | null = null;
  /** Price at which market orders fill instantly. */
  fillPrice = 100;

  private verified = false;
  private orderSeq = 0;

  constructor(accountOverrides: Partial<BrokerAccount> = {}) {
    this.account = {
      accountNumber: "PAMOCK000001",
      equity: 100_000,
      lastEquity: 100_000,
      cash: 100_000,
      buyingPower: 100_000,
      currency: "USD",
      isPaper: true,
      fetchedAt: Date.now(),
      ...accountOverrides,
    };
  }

  async verifyPaperAccount(): Promise<BrokerAccount> {
    const account = await this.getAccount();
    if (!account.isPaper) {
      throw new Error(
        `Refusing to continue: account "${account.accountNumber}" is not a paper account. ` +
          "Execution stays disabled."
      );
    }
    this.verified = true;
    return account;
  }

  async getAccount(): Promise<BrokerAccount> {
    if (this.accountUnavailable) {
      throw new Error("Mock broker: account data unavailable");
    }
    return { ...this.account, fetchedAt: Date.now() };
  }

  async getPositions(): Promise<BrokerPosition[]> {
    return this.positions.map((p) => ({ ...p }));
  }

  async getOpenOrders(symbol?: string): Promise<BrokerOrder[]> {
    return this.orders.filter(
      (o) =>
        (o.status === "new" || o.status === "accepted" || o.status === "partially_filled") &&
        (!symbol || o.symbol === symbol)
    );
  }

  async getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null> {
    return this.orders.find((o) => o.clientOrderId === clientOrderId) ?? null;
  }

  async submitOrder(request: OrderRequest): Promise<BrokerOrder> {
    if (!this.verified) {
      throw new Error(
        "Order refused: verifyPaperAccount() has not succeeded, so the account cannot be " +
          "confirmed as paper. Execution stays disabled."
      );
    }
    if (this.failNextSubmit) {
      const err = this.failNextSubmit;
      this.failNextSubmit = null;
      throw err;
    }
    if (this.orders.some((o) => o.clientOrderId === request.clientOrderId)) {
      throw new Error(`client_order_id "${request.clientOrderId}" already used — duplicate order rejected`);
    }
    const order: BrokerOrder = {
      id: `mock-${++this.orderSeq}`,
      clientOrderId: request.clientOrderId,
      symbol: request.symbol,
      side: request.side,
      qty: request.qty,
      filledQty: request.qty,
      filledAvgPrice: request.type === "limit" ? (request.limitPrice ?? this.fillPrice) : this.fillPrice,
      status: "filled",
      submittedAt: new Date().toISOString(),
    };
    this.orders.push(order);
    return order;
  }

  async cancelOrder(orderId: string): Promise<void> {
    const order = this.orders.find((o) => o.id === orderId);
    if (!order) throw new Error(`Mock broker: no order with id ${orderId}`);
    order.status = "canceled";
  }
}
