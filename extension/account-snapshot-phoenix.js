import { publicKey, request } from './account.js';
import { decimal, textAmount } from './decimal.js';
import { isOrderAsset } from './markets.js';

// Ellipsis-Labs/rise-public bf267875: ts/src/api/traders/{traderState,twap}.ts.
// The state endpoint reports one net position per subaccount/market. A parent
// TWAP can still have unissued children when the displayed order book is empty.
const source = 'Phoenix trader state, exchange markets and TWAP accounts';
const api = 'https://perp-api.phoenix.trade/v1/';
const uint = n => Number.isSafeInteger(n) && n >= 0;
const digits = s => typeof s === 'string' && /^\d{1,20}$/.test(s);
const price = s => typeof s === 'string' && /^\d{1,32}(?:\.\d{1,18})?$/.test(s) && decimal(s) > 0n;
const check = (ok, reason) => { if (!ok) throw Error(reason); };
const triggerKinds = ['takeProfitTriggers', 'stopLossTriggers', 'conditionalTakeProfitTriggers', 'conditionalStopLossTriggers'];

function marketRows(rows, symbol) {
  check(Array.isArray(rows) && rows.every(row => typeof row?.symbol === 'string' && row.symbol.trim() === row.symbol &&
    row.symbol.length && (row.symbol.toUpperCase() !== symbol || row.symbol === symbol)), 'ambiguous_market');
  return rows.filter(row => row.symbol === symbol);
}

function snapshot(body, account, pdaIndex, subaccount) {
  check(body?.authority === account && body.traderPdaIndex === pdaIndex && uint(body.slot) && body.slot > 0 &&
    uint(body.slotIndex) && body.snapshot?.version === 1 && body.snapshot.capabilities?.state === 'active' &&
    Array.isArray(body.snapshot.subaccounts), 'unverified_account');
  const matches = body.snapshot.subaccounts.filter(row => row?.subaccountIndex === subaccount);
  const [row] = matches;
  check(matches.length === 1 && uint(row.sequence) && (row.traderPdaIndex == null || row.traderPdaIndex === pdaIndex) &&
    (row.capabilities == null || row.capabilities.state === 'active'), 'unverified_subaccount');
  return row;
}

function normalized(state, market, scope) {
  const { symbol, account, pdaIndex, subaccount } = scope;
  const sequence = String(state.sequence);
  const quantity = (lots, units) => {
    check(typeof lots === 'string' && /^-?\d{1,20}$/.test(lots), 'unknown_lot_size');
    const scaled = decimal(lots) / 10n ** BigInt(market.baseLotsDecimals);
    check(units == null || (typeof units === 'string' && /^-?\d{1,30}(?:\.\d{1,18})?$/.test(units) &&
      decimal(units) === scaled), 'lot_unit_mismatch');
    return scaled;
  };
  check(!marketRows(state.splines, symbol).length && !marketRows(state.triggers, symbol).some(row =>
    !triggerKinds.every(kind => Array.isArray(row[kind]) && !row[kind].length)), 'unsupported_spline_or_trigger');
  const legs = marketRows(state.positions, symbol);
  check(legs.length <= 1, 'ambiguous_position');
  const positions = [], orders = [];
  for (const p of legs) {
    check((p.traderPdaIndex == null || p.traderPdaIndex === pdaIndex) &&
      (p.subaccountIndex == null || p.subaccountIndex === subaccount) &&
      triggerKinds.every(k => Array.isArray(p[k]) && p[k].length === 0), 'unverified_position_or_trigger');
    const value = quantity(p.basePositionLots, p.basePositionUnits);
    if (!value) continue;
    check(digits(p.positionSequenceNumber) && price(p.entryPriceUsd), 'missing_position_basis');
    const id = JSON.stringify([account, pdaIndex, subaccount, symbol, p.positionSequenceNumber]);
    positions.push({ id, side: value > 0n ? 'long' : 'short', quantity: textAmount(value > 0n ? value : -value),
      unit: symbol, basis: p.entryPriceUsd, basisQuote: 'USD', sequence, updatedAt: null });
  }
  const books = marketRows(state.orders, symbol), seen = new Set();
  check(books.length <= 1, 'ambiguous_order_book');
  for (const book of books) {
    check(Array.isArray(book.orders), 'incomplete_orders');
    for (const o of book.orders) {
      check(o && digits(o.orderSequenceNumber) && !seen.has(o.orderSequenceNumber) &&
        ['bid', 'ask'].includes(o.side) && o.orderType === 'limit' && o.status === 'active' &&
        (o.change == null || o.change === 'updated') && !o.conditionalKind && !o.isStopLoss && !o.isConditionalOrder &&
        typeof o.reduceOnly === 'boolean' && digits(o.initialSizeLots) && digits(o.sizeRemainingLots) &&
        BigInt(o.sizeRemainingLots) <= BigInt(o.initialSizeLots), 'unverified_order');
      seen.add(o.orderSequenceNumber);
      const value = quantity(o.sizeRemainingLots, o.sizeRemainingUnits);
      check(value > 0n, 'unverified_remaining_size');
      orders.push({ id: o.orderSequenceNumber, side: o.side === 'bid' ? 'buy' : 'sell', remaining: textAmount(value),
        unit: symbol, sequence, updatedAt: null, reduceOnly: o.reduceOnly,
        ...(o.reduceOnly && positions.length && { targetPositionId: positions[0].id }) });
    }
  }
  return { positions, orders, sequence };
}

export async function loadSnapshot({ account, subaccount, pdaIndex, symbol, marketId = symbol, fetcher = fetch, signal }) {
  try {
    check(publicKey(account) === account && uint(pdaIndex) && uint(subaccount) && isOrderAsset(symbol) &&
      marketId === symbol, 'unsupported_account_scope');
    const read = path => request(async (url, init) => {
      const response = await fetcher(url, init);
      check(response.status !== 206 && !response.headers?.has('Content-Range'), 'partial_response');
      return response;
    }, api + path, signal ? { signal } : {});
    const statePath = 'trader/state/' + account + '?traderPdaIndex=' + pdaIndex;
    const [before, markets] = await Promise.all([read(statePath), read('view/exchange/markets')]);
    const selected = snapshot(before, account, pdaIndex, subaccount);
    const matches = marketRows(markets, symbol), [market] = matches;
    check(matches.length === 1 && market.marketStatus === 'active' && uint(market.baseLotsDecimals) &&
      market.baseLotsDecimals <= 18, 'unknown_lot_size');
    const scope = { account, pdaIndex, subaccount, symbol };
    const observed = normalized(selected, market, scope);
    const twap = await read('trader/' + account + '/twap?traderPdaIndex=' + pdaIndex + '&traderSubaccountIndex=' + subaccount);
    check(twap?.authority === account && twap.traderPdaIndex === pdaIndex && uint(twap.slot) && twap.slot >= before.slot &&
      Array.isArray(twap.accounts) && twap.accounts.every(a => a?.traderSubaccountIndex === subaccount && !a.order),
    'unverified_twap_orders');
    const after = await read(statePath);
    const final = normalized(snapshot(after, account, pdaIndex, subaccount), market, scope);
    check(after.slot >= twap.slot && (after.slot > before.slot || after.slotIndex >= before.slotIndex) &&
      JSON.stringify(observed) === JSON.stringify(final), 'snapshot_changed');
    return { ...final, mode: 'net', complete: true, source };
  } catch (error) {
    return { positions: [], orders: [], mode: 'net', complete: false, reason: error.message, source };
  }
}
