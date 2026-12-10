import { bulkSubaccount, publicKey, request } from './account.js';
import { bulkMasterState } from './bulk-history.js';
import { decimal, textAmount } from './decimal.js';
import { tr } from './i18n.js';
import { distinctPageRows, pageBounds } from './history-pages.js';
import { canonicalAmount, historyTimestamp } from './review.js';

const endpoint = 'https://mainnet-api1.bulk.trade/api/v1/account';
const rawFields = new Set(['originalSize', 'size', 'filledSize', 'executedSize', 'price', 'vwap']);
// A partially executed order can still be working. BULK's "partiallyFilled"
// status specifically means that the remainder is no longer live.
const live = new Set(['pending', 'placed', 'resting', 'working', 'modified']);
const terminal = new Set(['filled', 'partiallyFilled', 'cancelled', 'cancelledRiskLimit',
  'cancelledSelfCrossing', 'cancelledReduceOnly', 'cancelledIoc', 'rejectedInvalid',
  'rejectedRiskLimit', 'rejectedCrossing', 'rejectedDuplicate']);
const amount = (row, field) => decimal(canonicalAmount(row[field], field));

function invalid() {
  throw Error(tr('BULKの注文履歴・注文中の明細を照合できません。再取得してください。',
    'Could not verify BULK order history and open orders. Reload the orders.'));
}

function u64(value) {
  if (!['string', 'number'].includes(typeof value) || !/^\d{1,20}$/.test(value) ||
      (typeof value === 'number' && !Number.isSafeInteger(value))) invalid();
  const n = BigInt(value);
  if (n > 0xffffffffffffffffn) invalid();
  return n;
}

// The live feed signs size and remaining size. Terminal rows carry a separate
// side and a cumulative executed size. Their timestamps mark completion, not placement.
function readOrder(row, open, owner, seen, asOf) {
  if (!globalThis.PerpAtlasOrderDecision.validPublicKey(row?.orderId) || seen.has(row.orderId) ||
      typeof row.symbol !== 'string' || !row.symbol.trim()) invalid();
  seen.add(row.orderId);
  const lane = bulkSubaccount(row, owner, { requireFlag: true });
  if (row.owner != null && row.owner !== owner && row.owner !== lane) invalid();
  const nano = u64(row.timestamp);
  const { time } = historyTimestamp(Number(nano / 1_000_000n));
  const subMs = String(nano % 1_000_000n).padStart(6, '0').replace(/0+$/, '');
  if (nano > BigInt(asOf) * 1_000_000n) invalid();
  if (lane || !/^(SOL|BTC|ETH)-USD$/.test(row.symbol) || row.reduceOnly === true || row.trigger != null ||
      ['stop', 'stopLimit', 'takeProfit', 'range', 'trigger', 'trailing'].includes(row.orderType)) return null;
  if (!['market', 'limit'].includes(row.orderType) || row.reduceOnly !== false ||
      !(open ? live : terminal).has(row.status)) invalid();

  const original = amount(row, 'originalSize');
  const quantity = original < 0n ? -original : original;
  const side = open ? (original < 0n ? 'sell' : 'buy') : row.side;
  const filled = amount(row, open ? 'filledSize' : 'executedSize');
  const price = amount(row, 'price'), vwap = amount(row, 'vwap');
  if (!['buy', 'sell'].includes(side) || (original < 0n && side !== 'sell') ||
      (open && row.side != null && row.side !== side) ||
      !quantity || filled < 0n || filled > quantity || price < 0n || (!price && row.orderType === 'limit') ||
      (filled ? vwap <= 0n : vwap !== 0n) || (filled === quantity) !== (row.status === 'filled') ||
      (row.status === 'partiallyFilled' && !filled) || (row.status.startsWith('rejected') && filled)) invalid();
  if (open && amount(row, 'size') !== (side === 'sell' ? filled - quantity : quantity - filled)) invalid();
  if (filled && row.orderType === 'limit' &&
      (side === 'sell' ? price - vwap : vwap - price) > decimal('0.000001')) invalid();
  return { orderId: row.orderId, ...(row.symbol !== 'SOL-USD' && { symbol:row.symbol.slice(0, -4) }), side, type: row.orderType, status: row.status, time,
    ...(open && { tif: row.tif, maker: row.maker }),
    ...(subMs && { subMs }), quantity: textAmount(quantity), filled: textAmount(filled),
    price: textAmount(price), vwap: textAmount(vwap) };
}

async function history(query, owner, asOf, seen, scan) {
  const orders = [], cursors = new Set(), boundary = new Map();
  let range, cursor, previous, coveredFrom = null, count = 0;
  for (let i = 0; scan || i < 300; i++) {
    const mark = cursor;
    const load = () => query({ type: 'orderHistory', limit: 500, ...(cursor && { cursor }) });
    function accept(body) {
      const page = body?.page;
      if (!Array.isArray(body?.data) || page?.coverage !== 'complete' || (cursor && !body.data.length)) invalid();
      const start = u64(page.startSlot), end = u64(page.endSlot);
      const interval = [start, end].join('/');
      if (start > end || end !== u64(page.asOfSlot) || (range && range !== interval) ||
          (page.minAvailableSlot != null && u64(page.minAvailableSlot) > start)) invalid();
      range = interval;
      count += body.data.length;
      if (!scan && count > 30_000) invalid();
      const data = scan ? distinctPageRows(body.data, row => row.orderId, boundary) : body.data;
      for (const row of data) {
        const slot = u64(row?.slot), sequence = u64(row.sequence), nano = u64(row.timestamp);
        if (slot < start || slot > end || (previous &&
            (nano > previous.nano || slot > previous.slot || (slot === previous.slot && sequence >= previous.sequence)))) invalid();
        previous = { slot, sequence, nano };
        const order = readOrder(row, false, owner, seen, asOf);
        if (order) orders.push({ ...order, slot: String(slot), sequence: String(sequence) });
        // A slot boundary alone does not date a bounded history window.
        coveredFrom = Number((nano + 999_999n) / 1_000_000n);
      }
      cursor = page.nextCursor;
      if (page.hasMore === false && cursor === null) {
        if (!start) coveredFrom = 0;
      } else {
        if (page.hasMore !== true || !body.data.length || typeof cursor !== 'string' || !cursor || cursors.has(cursor)) invalid();
        cursors.add(cursor);
      }
      return { next: cursor, ...pageBounds(data, row => Number(u64(row.timestamp) / 1000000n)) };
    }
    if (scan) await scan.read('orders', mark, load, accept, { recheck: mark == null });
    else accept(await load());
    if (cursor === null) return { orders, coveredFrom };
  }
  invalid();
}

export async function loadBulkOrders(input, { fetcher = fetch, clock = Date.now, signal, scan } = {}) {
  const account = publicKey(input), asOf = clock();
  const deadline = AbortSignal.timeout(30_000);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let partial = false;
  async function read(url, init) {
    const response = await fetcher(url, { ...init, signal: AbortSignal.any([init.signal, active]) });
    partial ||= response.status === 206 || response.headers?.has('Content-Range') === true;
    return response;
  }
  function checkRead() {
    const elapsed = clock() - asOf;
    if (partial || active.aborted || !Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed >= 30_000) invalid();
  }
  if (!Number.isSafeInteger(asOf) || active.aborted || !await bulkMasterState(account, read)) invalid();
  checkRead();
  async function query(args) {
    const body = await request(read, endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: account, ...args }),
    }, undefined, rawFields);
    checkRead();
    return body;
  }
  async function snapshot(seen) {
    const rows = await query({ type: 'openOrders' });
    if (!Array.isArray(rows) || rows.length > 30_000) invalid();
    const orders = rows.map(item => readOrder(item?.openOrder, true, account, seen, asOf)).filter(Boolean);
    return orders.sort((a, b) => a.orderId < b.orderId ? -1 : 1);
  }
  // Do not combine changing live orders with an earlier terminal history page.
  const openIds = new Set();
  const before = await snapshot(openIds);
  const seen = new Set(openIds);
  const { orders, coveredFrom } = await history(query, account, asOf, seen, scan);
  for (const id of openIds) seen.delete(id);
  const after = await snapshot(seen);
  if (JSON.stringify(before) !== JSON.stringify(after)) invalid();
  checkRead();
  // Collapse live statuses only after comparing the two exchange snapshots.
  const open = before.map(({ tif, maker, ...order }) => ({ ...order, status: 'open' }));
  return { account, asOf, coveredFrom, orders: [...open, ...orders] };
}
