import { isBulkMarket } from './bulk-history.js';
import { decimal, positive, textAmount } from './decimal.js';
import { orderKey } from './plan-link.js';
import { tr } from './i18n.js';
import { receiptMatches } from './bulk-receipt.js';

import { isOrderAsset } from './markets.js';
// Orders persisted through 0.20 have no asset field and were SOL-only.
const scope = (account, symbol) => ({ venue: 'bulk', account, subaccount: null, symbol: symbol + '-USD' });
const key = (account, id, symbol) => orderKey(scope(account, symbol), id);
const side = plan => plan.side === 'long' ? 'buy' : 'sell';

export function trackedPlan(plan) {
  return plan?.venue === 'bulk' && plan.mode === 'live' && plan.dataMode === 'live-order' &&
    isOrderAsset(plan.symbol) && plan.account && plan.subaccount == null && plan.inputUnit === plan.symbol &&
    ['long', 'short'].includes(plan.side) && ['open', 'increase'].includes(plan.capture?.purpose) &&
    Number.isSafeInteger(plan.time) && positive(plan.capture.rawQuantity) &&
    positive(plan.inputValue) && Number(plan.capture.rawQuantity) === plan.inputValue;
}

const later = (a, b) => a.time > b.time || (a.time === b.time && (a.subMs ?? '') > (b.subMs ?? ''));
const sameTime = (a, b) => a.time === b.time && (a.subMs ?? '') === (b.subMs ?? '');
const nearClick = (plan, order) => !later(order, { time: plan.time + 120_000 });

// A terminal timestamp is not a submission timestamp. Nearness can narrow a
// list for the user, never establish a link, even for a single exact match.
function compatible(plan, order) {
  if ((order.symbol ?? 'SOL') !== plan.symbol || order.side !== side(plan) || order.time < plan.time ||
      (plan.capture.orderType && plan.capture.orderType !== order.type) ||
      decimal(order.quantity) !== decimal(plan.capture.rawQuantity)) return false;
  const limit = plan.capture.limitPrice ?? (plan.quote?.priceKind === 'limit-field' ? plan.quote.price : plan.bulkReceipt?.limitPrice);
  if (order.type === 'limit' && positive(limit) && decimal(limit) !== decimal(order.price)) return false;
  return nearClick(plan, order) || (order.type === 'limit' && order.status !== 'open');
}

function sameSelection(link, order) {
  if (link.type && link.type !== order.type) return false;
  if (link.limitPrice != null && decimal(link.limitPrice) !== decimal(order.price)) return false;
  if (link.ended) {
    return sameTime(link.ended, order) && order.status === link.ended.status &&
      order.slot === link.ended.slot && order.sequence === link.ended.sequence && order.filled === link.filled;
  }
  if (link.filled != null && decimal(order.filled) < decimal(link.filled)) return false;
  if (!link.placed) return true;
  return order.status === 'open' ? sameTime(order, link.placed) : !later(link.placed, order);
}

function ambiguousReceipt(local, plan, order) {
  return local.some(other => other !== plan && (
    other.bulkReceipt?.orderId === order.orderId ||
    (!other.bulkReceipt && Math.abs(other.time - plan.time) <= 15_000 && compatible(other, order))
  ));
}

// Keep only orders relevant to a local click. A previous choice survives a
// coverage gap, but its old order state and execution evidence do not.
export function updateBulkOrders(books, account, snapshot, plans, imported, orderFills, manual = []) {
  if (!plans) return books.map(book => book.account === account ? { ...book, orders: [], asOf: null } : book);
  const others = books.filter(book => book.account !== account);
  const local = plans.filter(p => trackedPlan(p) && p.account === account);
  if (!local.length) return others;
  const links = (books.find(book => book.account === account)?.links ?? [])
    .filter(link => local.some(p => p.id === link.planId));
  const selected = new Set(links.map(link => link.orderId));
  const verified = new Map();
  for (const e of imported.events) {
    if (e.venue !== 'bulk' || e.account !== account || e.subaccount != null ||
        !isBulkMarket(e.symbol) || e.type !== 'fill') continue;
    if (!verified.has(e.orderId)) verified.set(e.orderId, []);
    verified.get(e.orderId).push(e);
  }
  const sameAccount = snapshot?.account === account;
  const orders = sameAccount ? snapshot.orders
    .filter(o => selected.has(o.orderId) || local.some(p => compatible(p, o)))
    .filter(o => positive(o.filled) || !orderFills?.has(o.orderId))
    .map(o => ({ ...o, imported: verified.has(o.orderId) && verified.get(o.orderId).every(e => e.symbol === (o.symbol ?? 'SOL') + '-USD') && orderFills?.get(o.orderId) === true })) : [];
  // Only a one-to-one response ID can establish the first link. A click,
  // matching sizes or terminal timestamps alone are never sufficient.
  for (const plan of local) {
    const orderId = plan.bulkReceipt?.orderId;
    if (!orderId || selected.has(orderId) || links.some(l => l.planId === plan.id) ||
        manual.some(l => l.planId === plan.id || orderKey(l, l.orderId) === key(account, orderId, plan.symbol)) ||
        imported.events.some(e => e.planId === plan.id) ||
        !Number.isSafeInteger(snapshot?.asOf) || snapshot.asOf < plan.time) continue;
    const rows = orders.filter(o => o.orderId === orderId);
    if (rows.length !== 1 || !compatible(plan, rows[0]) || ambiguousReceipt(local, plan, rows[0]) ||
        !receiptMatches(plan, rows[0], rows[0].imported ? verified.get(orderId) : [])) continue;
    links.push({ ...selection(plan, rows[0]), automatic: true });
    selected.add(orderId);
  }
  return [...others, { account, links, orders, asOf: sameAccount ? snapshot.asOf : null,
    coveredFrom: sameAccount ? snapshot.coveredFrom : null }];
}

const expectedAction = plan => plan.capture.purpose === 'open' ? '新規' : '増玉';

// The native ledger identifies fills by slot:sequence. Timestamps alone
// cannot order a fill and a cancellation recorded in the same nanosecond.
function endedBeforeFill(order, fill) {
  const digits = /^\d{1,20}$/;
  const parts = /^(\d{1,20}):(\d{1,20})$/.exec(fill.id);
  if (!parts || !digits.test(order.slot) || !digits.test(order.sequence)) return true;
  const slot = BigInt(parts[1]), end = BigInt(order.slot);
  return slot > end || (slot === end && BigInt(parts[2]) > BigInt(order.sequence));
}

function verifiedFills(plan, order, entry, asOf, placed) {
  if (!order.imported || !entry?.position || !positive(order.filled) ||
      entry.fills[0]?.action !== expectedAction(plan) || !Number.isSafeInteger(asOf)) return false;
  const limit = order.type === 'limit' ? decimal(order.price) : null;
  let size = 0n, value = 0n;
  for (const fill of entry.fills) {
    if (fill.side !== order.side || fill.time < plan.time || (placed && later(placed, fill)) ||
        later(fill, { time: asOf }) || fill.planId ||
        (order.status === 'open' ? later(order, fill) : later(fill, order) || endedBeforeFill(order, fill))) return false;
    const q = decimal(fill.quantity), price = decimal(fill.price);
    if (limit !== null && (order.side === 'buy' ? price > limit : price < limit)) return false;
    size += q;
    value += q * price;
  }
  // BULK publishes VWAP to limited precision. Keep all products exact.
  const error = value - size * decimal(order.vwap);
  return size === decimal(order.filled) && (error < 0n ? -error : error) <= size * decimal('0.000001');
}

// Always apply to freshly reconstructed positions. Neither the source ledger
// nor the saved plans acquire a planId through this derived view.
export function reconcileBulkPlans(file, plans, index) {
  const results = new Map();
  const claimed = new Set(file.events.map(e => e.planId).filter(Boolean));
  const reserved = new Set();
  for (const link of file.orderLinks ?? []) {
    claimed.add(link.planId);
    reserved.add(orderKey(link, link.orderId));
  }
  for (const book of file.bulkOrders ?? []) {
    const { account, links, orders, asOf } = book;
    const local = plans.filter(p => trackedPlan(p) && p.account === account);
    const active = links.filter(link => local.some(p => p.id === link.planId));
    const selected = new Set(active.map(link => link.orderId));
    for (const plan of local) {
      const link = active.find(l => l.planId === plan.id);
      if (link) {
        const { orderId } = link, id = key(account, orderId, plan.symbol);
        const order = orders.find(o => o.orderId === orderId);
        const result = { orderId, asOf, ...(link.automatic && { automatic: true }) };
        results.set(plan.id, result);
        const entry = index.get(id);
        if (claimed.has(plan.id) || reserved.has(id) || entry?.fills.some(e => e.planId) ||
            active.some(l => l !== link && (l.planId === plan.id || l.orderId === orderId))) {
          result.conflict = true;
          continue;
        }
        if (!order || !compatible(plan, order) || !sameSelection(link, order) ||
            (link.automatic && (!receiptMatches(plan, order, order.imported ? entry?.fills : []) ||
              ambiguousReceipt(local, plan, order))) ||
            (!positive(order.filled) && entry)) continue;
        result.order = order;
        if (!verifiedFills(plan, order, entry, asOf, link.placed)) continue;
        for (const fill of entry.fills) {
          fill.planId = plan.id;
          fill.bulkOrder = order;
        }
        result.matched = true;
        result.fillCount = entry.fills.length;
      } else if (!claimed.has(plan.id)) {
        const candidates = orders.filter(order => {
          const id = key(account, order.orderId, plan.symbol), entry = index.get(id);
          if (reserved.has(id) || selected.has(order.orderId) || !compatible(plan, order)) return false;
          return !entry || (entry.position && entry.fills[0].time >= plan.time && entry.fills[0].action === expectedAction(plan) &&
            positive(order.filled) && entry.fills.every(e => !e.planId && e.side === order.side));
        }).sort((a, b) => a.time - b.time);
        results.set(plan.id, { asOf, candidates });
      }
    }
    // Two identical clicks can compete for one order. Neither gets a default.
    const counts = new Map();
    for (const p of local)
      for (const o of results.get(p.id)?.candidates ?? []) counts.set(o.orderId, (counts.get(o.orderId) ?? 0) + 1);
    for (const p of local) {
      const result = results.get(p.id);
      // A receipt that failed automatic verification must never preselect a
      // different ID (or the conflicting record itself) for confirmation.
      if (p.bulkReceipt || result?.candidates?.length !== 1) continue;
      const [candidate] = result.candidates;
      const entry = index.get(key(account, candidate.orderId, p.symbol));
      if (counts.get(candidate.orderId) === 1 && Number.isSafeInteger(book.coveredFrom) &&
          book.coveredFrom <= p.time && nearClick(p, candidate) &&
          (!positive(candidate.filled) || verifiedFills(p, candidate, entry, asOf)))
        result.suggestion = candidate.orderId;
    }
  }
  return results;
}

export function changeBulkLink(file, plan, orderId, remove, match) {
  const book = file.bulkOrders?.find(b => b.account === plan.account);
  const candidate = match?.candidates?.find(o => o.orderId === orderId);
  if (!book || !trackedPlan(plan) || !orderId || (remove ? match?.orderId !== orderId : !candidate))
    throw Error(tr('注文の候補が変わりました。再度確認してください。', 'Order candidates changed. Review them again.'));
  if (remove) book.links = book.links.filter(l => l.planId !== plan.id);
  else book.links.push(selection(plan, candidate));
  return file;
}

function selection(plan, order) {
  const { orderId, type, price, time, subMs, status, filled, slot, sequence } = order;
  // A live row dates placement, a terminal row dates completion.
  return { planId: plan.id, orderId, type, filled,
    ...(type === 'limit' && { limitPrice: price }),
    ...(status === 'open' ? { placed: { time, subMs } } : { ended: { time, subMs, status, slot, sequence } }) };
}

export function orderSummary(order) {
  const filled = decimal(order.filled), remaining = textAmount(decimal(order.quantity) - filled);
  const status = order.status === 'open'
    ? (filled ? tr('一部約定・注文中', 'Partially filled · open') : tr('未約定・注文中', 'Open · unfilled'))
    : order.status === 'filled' ? tr('全約定', 'Filled')
    : order.status === 'partiallyFilled' ? tr('一部約定で終了', 'Partially filled · ended')
    : order.status.startsWith('rejected') ? tr('受付拒否', 'Rejected')
    : filled ? tr('一部約定後に取消', 'Partially filled · remainder canceled') : tr('未約定で取消', 'Canceled without fills');
  const unit = ' ' + (order.symbol ?? 'SOL');
  return status + tr(' · 成立 ', ' · Filled ') + order.filled + ' / ' + order.quantity +
    unit + (remaining === '0' ? '' : tr(' · 未成立 ', ' · Unfilled ') + remaining + unit);
}
