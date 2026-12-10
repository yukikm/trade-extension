import { publicKey, bulkSubaccount } from './account.js';
import { parseBulkMasterState } from './bulk-history.js';
import { textAmount } from './decimal.js';
import { isOrderAsset } from './markets.js';
import { amount, check, completePage, readJson, snapshotFailure } from './account-snapshot-read.js';

const source = 'BULK /api/v1/account fullAccount';
const fields = new Set(['size', 'originalSize', 'filledSize', 'price', 'timestamp', 'fees', 'funding', 'realizedPnl']);
const working = new Set(['pending', 'placed', 'resting', 'working', 'modified']);

// Bulk-trade/bulk-client 6f4ae725, msgs/account.rs and messages/account.py.
// fullAccount atomically includes master positions and resting orders. Its
// position records have a signed base size and entry price, but no update clock.
export async function loadSnapshot({ account, subaccount, symbol, marketId, fetcher = fetch, signal, now }) {
  try {
    check(subaccount === 0 && isOrderAsset(symbol) && marketId === symbol + '-USD' && publicKey(account) === account, 'unsupported_account_scope');
    const payload = await readJson(fetcher, 'https://mainnet-api1.bulk.trade/api/v1/account', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'fullAccount', user: account }), ...(signal && { signal }),
    }, fields);
    const full = payload?.[0]?.fullAccount;
    check(full && completePage(full) && full.page == null && completePage(payload[0]) && payload[0].page == null, 'incomplete_response');
    check(payload[0].owner == null || payload[0].owner === account);
    const state = parseBulkMasterState(payload, account);
    check(state && Array.isArray(state.openOrders));
    const exactMarket = name => {
      check(typeof name === 'string' && name && name.trim() === name);
      check(name === marketId || ![marketId, symbol].includes(name.toUpperCase()), 'ambiguous_market');
      return name === marketId;
    };
    for (const row of full.positions) {
      if (bulkSubaccount(row, account) !== null || !exactMarket(row.symbol)) continue;
      check(amount(row.size) !== 0n && amount(row.price) > 0n);
    }
    const pos = state.positions.get(marketId);
    const id = JSON.stringify([account, 0, marketId]);
    const positions = pos ? [{ id, side: pos.size > 0n ? 'long' : 'short', quantity: textAmount(pos.size < 0n ? -pos.size : pos.size),
      unit: symbol, basis: textAmount(pos.price), basisQuote: 'USD', sequence: null, updatedAt: null }] : [];
    const orders = [], seen = new Set();
    for (const row of state.openOrders) {
      check(row);
      const lane = bulkSubaccount(row, account);
      check(row.owner == null || row.owner === account || (lane !== null && row.owner === lane));
      if (lane !== null || !exactMarket(row.symbol)) continue;
      check(publicKey(row.orderId) === row.orderId && !seen.has(row.orderId));
      seen.add(row.orderId);
      check(working.has(row.status) && typeof row.reduceOnly === 'boolean' && ['limit', 'market'].includes(row.orderType) &&
        row.trigger == null, 'unsupported_order');
      const original = amount(row.originalSize), remainder = amount(row.size), filled = amount(row.filledSize);
      const sign = original < 0n ? -1n : 1n, side = sign === 1n ? 'buy' : 'sell';
      check(remainder * sign > 0n && filled >= 0n && (original - remainder) * sign === filled &&
        (row.side == null || row.side === side));
      check(/^\d{1,20}$/.test(String(row.timestamp)));
      const ns = BigInt(row.timestamp), placedAt = Number(ns / 1000000n);
      check(ns <= 0xffffffffffffffffn && placedAt > 0 && Number.isSafeInteger(now) && placedAt <= now);
      orders.push({ id: row.orderId, side, remaining: textAmount(remainder * sign), unit: symbol,
        sequence: null, updatedAt: null, placedAt, reduceOnly: row.reduceOnly, ...(row.reduceOnly && pos && { targetPositionId: id }) });
    }
    return { positions, orders, mode: 'net', complete: true, source };
  } catch (error) { return snapshotFailure(source, error, signal); }
}
