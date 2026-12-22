import type {
  Broker,
  BrokerAccount,
  BrokerOrder,
  BrokerPosition,
  OrderRequest,
  OrderStatus,
} from "./types.js";
import { toAlpacaSymbol, isCryptoSymbol } from "./symbols.js";
import { log } from "../core/log.js";

/**
 * Alpaca PAPER trading adapter.
 *
 * Structural safety guarantees, in order of enforcement:
 *  1. The constructor throws unless the API host is exactly the paper endpoint —
 *     no env var, flag, or config can point this class at live Alpaca.
 *  2. verifyPaperAccount() must succeed (account number prefixed "PA") before
 *     submitOrder() accepts anything.
 *  3. Credentials come only from the environment and are never logged.
 *  4. Order submission is never retried automatically — a timeout or ambiguous
 *     failure surfaces to the caller, who can check by client_order_id.
 */

const PAPER_HOST = "paper-api.alpaca.markets";

export interface AlpacaCredentials {
  keyId: string;
  secretKey: string;
  baseUrl: string;
}

export function loadAlpacaCredentials(env: NodeJS.ProcessEnv = process.env): AlpacaCredentials {
  const keyId = env.ALPACA_KEY_ID ?? env.APCA_API_KEY_ID ?? "";
  const secretKey = env.ALPACA_SECRET_KEY ?? env.APCA_API_SECRET_KEY ?? "";
  const baseUrl = env.ALPACA_BASE_URL ?? `https://${PAPER_HOST}`;
  if (!keyId || !secretKey) {
    throw new Error(
      "Missing Alpaca credentials: set ALPACA_KEY_ID and ALPACA_SECRET_KEY in the environment " +
        "(see .env.example). They are never hardcoded and never logged."
    );
  }
  return { keyId, secretKey, baseUrl };
}

interface RawAccount {
  account_number: string;
  equity: string;
  last_equity: string;
  cash: string;
  buying_power: string;
  currency: string;
}

interface RawPosition {
  symbol: string;
  qty: string;
  side: "long" | "short";
  market_value: string;
  avg_entry_price: string;
  unrealized_pl: string;
}

interface RawOrder {
  id: string;
  client_order_id: string;
  symbol: string;
  side: "buy" | "sell";
  qty: string;
  filled_qty: string;
  filled_avg_price: string | null;
  status: string;
  submitted_at: string;
}

function mapStatus(raw: string): OrderStatus {
  switch (raw) {
    case "new":
    case "accepted":
    case "partially_filled":
    case "filled":
    case "canceled":
    case "expired":
    case "rejected":
      return raw;
    case "pending_new":
    case "accepted_for_bidding":
    case "pending_cancel":
    case "pending_replace":
      return "pending";
    default:
      return "pending";
  }
}

function mapOrder(raw: RawOrder): BrokerOrder {
  return {
    id: raw.id,
    clientOrderId: raw.client_order_id,
    symbol: raw.symbol,
    side: raw.side,
    qty: Number(raw.qty),
    filledQty: Number(raw.filled_qty),
    filledAvgPrice: raw.filled_avg_price === null ? null : Number(raw.filled_avg_price),
    status: mapStatus(raw.status),
    submittedAt: raw.submitted_at,
  };
}

export class AlpacaPaperBroker implements Broker {
  readonly name = "alpaca-paper";
  private verified = false;
  private readonly credentials: AlpacaCredentials;
  private readonly fetchImpl: typeof fetch;

  constructor(credentials: AlpacaCredentials, fetchImpl: typeof fetch = fetch) {
    const host = new URL(credentials.baseUrl).host;
    if (host !== PAPER_HOST) {
      throw new Error(
        `Refusing to start: broker host "${host}" is not the Alpaca PAPER endpoint ` +
          `(${PAPER_HOST}). Live trading is not allowed in this bot.`
      );
    }
    this.credentials = credentials;
    this.fetchImpl = fetchImpl;
  }

  private async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    const url = `https://${PAPER_HOST}${path}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          "APCA-API-KEY-ID": this.credentials.keyId,
          "APCA-API-SECRET-KEY": this.credentials.secretKey,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      // Never auto-retry: for POST /v2/orders the request may have gone through.
      throw new Error(
        `Alpaca ${method} ${path} failed before a response arrived ` +
          `(${err instanceof Error ? err.message : String(err)}). Not retrying automatically — ` +
          `if this was an order, check its status by client_order_id before doing anything else.`
      );
    }
    const text = await response.text();
    if (!response.ok) {
      throw new AlpacaApiError(response.status, `Alpaca ${method} ${path} → HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Proves the account is paper: paper host (constructor) + "PA" account number. */
  async verifyPaperAccount(): Promise<BrokerAccount> {
    const account = await this.getAccount();
    if (!account.isPaper) {
      throw new Error(
        `Refusing to continue: account "${account.accountNumber}" does not look like an ` +
          `Alpaca paper account (expected a "PA" prefix). Execution stays disabled.`
      );
    }
    this.verified = true;
    log(`Broker verified: Alpaca PAPER account ${account.accountNumber} (equity $${account.equity.toFixed(2)})`);
    return account;
  }

  async getAccount(): Promise<BrokerAccount> {
    const raw = await this.request<RawAccount>("GET", "/v2/account");
    return {
      accountNumber: raw.account_number,
      equity: Number(raw.equity),
      lastEquity: Number(raw.last_equity),
      cash: Number(raw.cash),
      buyingPower: Number(raw.buying_power),
      currency: raw.currency,
      isPaper: raw.account_number.startsWith("PA"),
      fetchedAt: Date.now(),
    };
  }

  async getPositions(): Promise<BrokerPosition[]> {
    const raw = await this.request<RawPosition[]>("GET", "/v2/positions");
    return raw.map((p) => ({
      symbol: p.symbol,
      qty: Math.abs(Number(p.qty)),
      side: p.side,
      marketValue: Number(p.market_value),
      avgEntryPrice: Number(p.avg_entry_price),
      unrealizedPnl: Number(p.unrealized_pl),
    }));
  }

  async getOpenOrders(symbol?: string): Promise<BrokerOrder[]> {
    const query = symbol ? `&symbols=${encodeURIComponent(toAlpacaSymbol(symbol))}` : "";
    const raw = await this.request<RawOrder[]>("GET", `/v2/orders?status=open&limit=100${query}`);
    return raw.map(mapOrder);
  }

  async getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null> {
    try {
      const raw = await this.request<RawOrder>(
        "GET",
        `/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`
      );
      return mapOrder(raw);
    } catch (err) {
      if (err instanceof AlpacaApiError && err.status === 404) return null;
      throw err;
    }
  }

  async submitOrder(request: OrderRequest): Promise<BrokerOrder> {
    if (!this.verified) {
      throw new Error(
        "Order refused: verifyPaperAccount() has not succeeded in this session, so the " +
          "account cannot be confirmed as paper. Execution stays disabled."
      );
    }
    const alpacaSymbol = toAlpacaSymbol(request.symbol);
    const raw = await this.request<RawOrder>("POST", "/v2/orders", {
      symbol: alpacaSymbol,
      side: request.side,
      qty: String(request.qty),
      type: request.type,
      ...(request.type === "limit" ? { limit_price: String(request.limitPrice) } : {}),
      time_in_force: isCryptoSymbol(request.symbol) ? "gtc" : "day",
      client_order_id: request.clientOrderId,
    });
    return mapOrder(raw);
  }

  async cancelOrder(orderId: string): Promise<void> {
    await this.request<void>("DELETE", `/v2/orders/${orderId}`);
  }
}

export class AlpacaApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "AlpacaApiError";
  }
}
