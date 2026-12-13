import { publicKey, request } from './account.js';
import { textAmount } from './decimal.js';
import { isOrderAsset, jupiterMints } from './markets.js';

// jup-ag/cli d8d7386, PerpsClient.getPositions/getLimitOrders and
// PerpsCommand's position display. Exposure, entry price and limit sizes are
// micro-USD. Each leg is keyed by its PDA, including its collateral custody.
const source = 'Jupiter Perps v2 positions and limit orders';
const api = 'https://perps-api.jup.ag/v2/';
const check = (ok, reason) => { if (!ok) throw Error(reason); };
const positiveMicros = value => {
  check(typeof value === 'string' && /^\d{1,32}$/.test(value) && BigInt(value) > 0n, 'unknown_usd_size');
  return textAmount(BigInt(value), 6);
};
const validAddress = value => typeof value === 'string' && publicKey(value) === value;
const assets = new Map(Object.entries(jupiterMints).map(([symbol, mint]) => [mint, symbol]));

function fullPage(body) {
  check(Array.isArray(body?.dataList) && Number.isSafeInteger(body.count) && body.count === body.dataList.length &&
    body.next_cursor == null && body.nextCursor == null && body.has_more !== true && body.hasMore !== true,
  'incomplete_page');
  return body.dataList;
}

function snapshot(positionPage, orderPage, { account, symbol, marketId, now }) {
  const positions = [], orders = [], seenPositions = new Set(), seenOrders = new Set();
  const checkOwner = row => check(row && (row.owner == null || row.owner === account) &&
    (row.walletAddress == null || row.walletAddress === account) && (row.subaccount == null || row.subaccount === 0),
  'account_mismatch');
  const addOrder = (id, fields) => {
    check(validAddress(id) && !seenOrders.has(id), 'ambiguous_order');
    seenOrders.add(id);
    // The order feed exposes creation time but no monotonic update sequence.
    // Its freshness is established by matching both reads, not by relabeling
    // the creation time as an exchange update.
    orders.push({ id, unit: 'USD', sequence: null, updatedAt: null, ...fields });
  };
  for (const p of fullPage(positionPage)) {
    checkOwner(p);
    check(assets.has(p.assetMint) && assets.get(p.assetMint) === p.asset, 'unknown_market');
    if (p.assetMint !== marketId) continue;
    check(p.asset === symbol && validAddress(p.positionPubkey) && !seenPositions.has(p.positionPubkey) &&
      ['long', 'short'].includes(p.side) && Number.isSafeInteger(p.createdTime) &&
      Number.isSafeInteger(p.updatedTime) && p.createdTime > 0 && p.createdTime <= p.updatedTime &&
      p.updatedTime * 1000 <= now && Array.isArray(p.tpslRequests), 'unverified_position');
    seenPositions.add(p.positionPubkey);
    const quantity = positiveMicros(p.sizeUsd);
    positions.push({ id: p.positionPubkey, side: p.side, quantity, unit: 'USD',
      basis: positiveMicros(p.entryPriceUsd), basisQuote: 'USD', sequence: String(p.updatedTime), updatedAt: p.updatedTime * 1000 });
    for (const t of p.tpslRequests) {
      checkOwner(t);
      check(['tp', 'sl'].includes(t.requestType) && typeof t.entirePosition === 'boolean' &&
        (t.positionPubkey == null || t.positionPubkey === p.positionPubkey), 'unverified_trigger');
      // A fractional close can be expressed as a dynamic percentage. An
      // unsized percentage cannot supply an exact outstanding USD amount.
      const remaining = t.entirePosition ? quantity : positiveMicros(t.sizeUsd);
      check(t.entirePosition || (BigInt(t.sizeUsd) <= BigInt(p.sizeUsd) && /^0(?:\.0+)?$/.test(t.sizePercentage)), 'variable_trigger_size');
      addOrder(t.positionRequestPubkey, { side: p.side === 'long' ? 'sell' : 'buy', remaining,
        reduceOnly: true, targetPositionId: p.positionPubkey });
    }
  }
  for (const o of fullPage(orderPage)) {
    checkOwner(o);
    check(assets.has(o.marketMint), 'unknown_market');
    if (o.marketMint !== marketId) continue;
    check(typeof o.executed === 'boolean' && ['long', 'short'].includes(o.side) &&
      validAddress(o.positionPubkey), 'unverified_order');
    if (o.executed) continue;
    const leg = positions.find(p => p.id === o.positionPubkey);
    check(!leg || leg.side === o.side, 'order_position_mismatch');
    addOrder(o.positionRequestPubkey, { side: o.side === 'long' ? 'buy' : 'sell', remaining: positiveMicros(o.sizeUsdDelta),
      reduceOnly: false, targetPositionId: o.positionPubkey });
  }
  // The endpoints do not promise a common sort order.
  positions.sort((a, b) => a.id.localeCompare(b.id));
  orders.sort((a, b) => a.id.localeCompare(b.id));
  return { positions, orders };
}

export async function loadSnapshot({ account, subaccount, pdaIndex, symbol, marketId = jupiterMints[symbol],
  fetcher = fetch, signal, now = Date.now() }) {
  try {
    check(validAddress(account) && subaccount === 0 && pdaIndex === 0 && isOrderAsset(symbol) &&
      Object.hasOwn(jupiterMints, symbol) && marketId === jupiterMints[symbol] && Number.isSafeInteger(now), 'unsupported_account_scope');
    const scope = { account, symbol, marketId, now };
    const get = path => {
      const url = new URL(path, api);
      url.searchParams.set('walletAddress', account);
      return request(async (target, init) => {
        const response = await fetcher(target, init);
        check(response.status !== 206 && !response.headers?.has('Content-Range'), 'partial_response');
        return response;
      }, url, signal ? { signal } : {});
    };
    const read = async () => {
      const [p, o] = await Promise.all([get('positions'), get('orders/limit')]);
      return snapshot(p, o, scope);
    };
    const before = await read(), after = await read();
    check(JSON.stringify(before) === JSON.stringify(after), 'snapshot_changed');
    return { ...after, mode: 'hedge', complete: true, source };
  } catch (error) {
    return { positions: [], orders: [], mode: 'hedge', complete: false, reason: error.message, source };
  }
}
