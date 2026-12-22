import { AlpacaPaperBroker, loadAlpacaCredentials } from "../broker/alpacaPaper.js";
import { log } from "../core/log.js";

/**
 * Read-only broker verification (npm run broker:check). Confirms the paper
 * account, then prints balances, positions, and open orders. Never places,
 * changes, or cancels anything.
 */
export async function brokerCheck(): Promise<void> {
  log("Broker check: read-only — no orders will be placed, modified, or canceled.");
  const broker = new AlpacaPaperBroker(loadAlpacaCredentials());

  const account = await broker.verifyPaperAccount();
  log(`Account ${account.accountNumber} (${account.currency}) — PAPER confirmed`);
  log(`  equity: $${account.equity.toFixed(2)} | cash: $${account.cash.toFixed(2)} | buying power: $${account.buyingPower.toFixed(2)}`);

  const positions = await broker.getPositions();
  if (positions.length === 0) {
    log("  positions: none");
  } else {
    for (const p of positions) {
      log(
        `  position: ${p.side} ${p.qty} ${p.symbol} @ avg ${p.avgEntryPrice} ` +
          `(value $${p.marketValue.toFixed(2)}, unrealized P/L $${p.unrealizedPnl.toFixed(2)})`
      );
    }
  }

  const openOrders = await broker.getOpenOrders();
  if (openOrders.length === 0) {
    log("  open orders: none");
  } else {
    for (const o of openOrders) {
      log(`  open order: ${o.side} ${o.qty} ${o.symbol} — status ${o.status} (id ${o.id})`);
    }
  }
  log("Broker check complete.");
}
