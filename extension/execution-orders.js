// Replay order-specific, executable liquidity. Repeated book snapshots cannot
// establish queue priority or the quantity left when an order expired.
import { decimal, textAmount, UNIT } from './decimal.js';
import { isOrderAsset } from './markets.js';
import { tr } from './i18n.js';

const BAR = 300_000;
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 - BAR;
const amount = value => typeof value === 'string' && /^-?\d{1,32}(?:\.\d{1,30})?$/.test(value)
  ? decimal(value, {exact:true}) : null;

function requireValue(ok) {
  if (!ok) throw Error(tr('注文再生資料の項目、時刻、価格・数量の刻みを確認してください。',
    'Check the order replay fields, timestamps, price ticks and quantity increments.'));
}
function fields(value, keys) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function positive(value) {
  const result = amount(value);
  requireValue(result != null && result > 0n);
  return result;
}
function grid(value, step, allowZero = false) {
  const result = amount(value);
  requireValue(result != null && (allowZero ? result >= 0n : result > 0n) && result % step === 0n);
  return result;
}

function events(rows, from, until, terms, buy, quote, counter) {
  requireValue(Array.isArray(rows));
  let lastTime = -1, lastSequence = -1;
  return rows.map(row => {
    fields(row, ['at','sequence','triggerReference','quoteUsd','levels']);
    requireValue(timestamp(row.at) && from <= row.at && row.at < until && timestamp(row.sequence) &&
      row.at >= lastTime && row.sequence > lastSequence && Array.isArray(row.levels));
    lastTime = row.at;
    lastSequence = row.sequence;
    let reference = null;
    if (row.triggerReference !== null) {
      fields(row.triggerReference,['basis','price']);
      requireValue(['trade','mark','oracle'].includes(row.triggerReference.basis));
      reference = {basis:row.triggerReference.basis,price:positive(row.triggerReference.price)};
    }
    const quoteUsd = row.quoteUsd == null ? null : positive(row.quoteUsd);
    requireValue(quote !== 'USD' || quoteUsd === UNIT);
    counter.count += row.levels.length + 1;
    requireValue(counter.count <= 250_000);
    const seen = new Set();
    const levels = row.levels.map(level => {
      requireValue(Array.isArray(level) && level.length === 2);
      const price = grid(level[0], terms.tick);
      requireValue(!seen.has(price));
      seen.add(price);
      return [price, grid(level[1], terms.lot)];
    }).sort(([a],[b]) => (a < b ? -1 : 1) * (buy ? 1 : -1));
    return {at:row.at, reference, quoteUsd, levels};
  });
}

function readOrder(raw, start, exit, buy, quote, counter) {
  fields(raw, ['notionalUsd','sizingPriceUsd','type','tick','lot','limit','trigger','deadline',
    'entries','terminal','exits','feeCashUsd','knownAt']);
  const notional = positive(raw.notionalUsd), sizingPrice = positive(raw.sizingPriceUsd);
  const tick = positive(raw.tick), lot = positive(raw.lot);
  const quantity = (notional * UNIT / sizingPrice / lot) * lot;
  requireValue(quantity > 0n && ['market','limit','stopMarket'].includes(raw.type) &&
    timestamp(raw.deadline) && start < raw.deadline && raw.deadline <= exit && timestamp(raw.knownAt));
  const limit = raw.type === 'limit' ? grid(raw.limit, tick) : null;
  requireValue(limit != null || raw.limit === null);
  let trigger = null;
  if (raw.type === 'stopMarket') {
    fields(raw.trigger, ['basis','direction','price']);
    requireValue(['mark','trade','oracle'].includes(raw.trigger.basis) && ['above','below'].includes(raw.trigger.direction));
    trigger = { ...raw.trigger, price:grid(raw.trigger.price,tick) };
  } else requireValue(raw.trigger === null);
  const terms = {tick,lot};
  const entries = events(raw.entries,start,raw.deadline,terms,buy,quote,counter);
  const exits = events(raw.exits,exit,exit+BAR,terms,!buy,quote,counter);
  let terminal = null;
  if (raw.terminal !== null) {
    fields(raw.terminal, ['at','filledQuantity']);
    requireValue(timestamp(raw.terminal.at) && raw.terminal.at >= start && raw.terminal.at <= raw.deadline &&
      entries.every(event => event.at <= raw.terminal.at));
    terminal = grid(raw.terminal.filledQuantity,lot,true);
    requireValue(terminal <= quantity);
  }
  const feeCash = raw.feeCashUsd === null ? null : amount(raw.feeCashUsd);
  requireValue((raw.feeCashUsd === null || feeCash != null) &&
    raw.knownAt >= Math.max(raw.terminal?.at ?? start, entries.at(-1)?.at ?? start, exits.at(-1)?.at ?? start));
  return {notional, quantity, limit, trigger, deadline:raw.deadline, type:raw.type, entries, exits,
    terminal, terminalAt:raw.terminal?.at, feeCash, knownAt:raw.knownAt, tick, lot, sizingPrice};
}

// V2 contains no account/order identifiers or raw provider payloads. Import
// applies only to the named instrument, native quote, side and compared size.
export function parseOrderWindows(input, venue, symbol) {
  fields(input, ['version','venue','symbol','quote','source','side','windows']);
  const nativeQuote = venue === 'bulk' ? 'USD' : 'USDC';
  requireValue(input.version === 2 && ['bulk','pacifica','phoenix'].includes(venue) &&
    isOrderAsset(symbol) && input.venue === venue && input.symbol === symbol && input.quote === nativeQuote &&
    ['long','short'].includes(input.side) && typeof input.source === 'string' &&
    input.source.trim().length > 0 && input.source.length <= 100 &&
    !/[<>\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(input.source) &&
    Array.isArray(input.windows) && input.windows.length > 0 && input.windows.length <= 10000);
  const windows = new Map(), counter = {count:0};
  for (const window of input.windows) {
    fields(window, ['entryTime','exitTime','orders']);
    const {entryTime,exitTime} = window;
    requireValue(timestamp(entryTime) && timestamp(exitTime) && entryTime % BAR === 0 && exitTime % BAR === 0 &&
      exitTime > entryTime && exitTime-entryTime <= 86_400_000 && !windows.has(entryTime) &&
      Array.isArray(window.orders) && window.orders.length > 0 && window.orders.length <= 2);
    const orders = new Map();
    for (const raw of window.orders) {
      const order = readOrder(raw,entryTime,exitTime,input.side === 'long',nativeQuote,counter);
      requireValue(!orders.has(order.notional));
      orders.set(order.notional,order);
    }
    const [left,right] = orders.values();
    if (right) requireValue(left.type === right.type && left.limit === right.limit &&
      left.trigger?.basis === right.trigger?.basis && left.trigger?.direction === right.trigger?.direction &&
      left.trigger?.price === right.trigger?.price && left.lot === right.lot && left.tick === right.tick &&
      left.sizingPrice === right.sizingPrice && left.deadline === right.deadline);
    windows.set(entryTime,{exitTime,orders});
  }
  return {venue,symbol,side:input.side,source:input.source.trim(),quote:nativeQuote,windows};
}

// Each event supplies *new*, queue-adjusted liquidity available to this order.
// A terminal receipt independently confirms the remaining quantity; missing
// levels can therefore never establish an unfilled or partially filled order.
function walk(events, quantity, {trigger, limit, buy, onFill, phase}) {
  let active = !trigger, filled = 0n, native = 0n, usd = 0n, quantityTimesRate = 0n, converted = true, lastFillAt = null;
  for (const {at, reference, quoteUsd, levels} of events) {
    if (!active && reference?.basis === trigger.basis)
      active = trigger.direction === 'above' ? reference.price >= trigger.price : reference.price <= trigger.price;
    if (!active) continue;
    for (const [price, available] of levels) {
      if (limit != null && (buy ? price > limit : price < limit)) break;
      const take = available < quantity-filled ? available : quantity-filled;
      if (!take) break;
      onFill?.({phase, at, price, quantity:take, quoteUsd});
      const value = take * price;
      filled += take;
      lastFillAt = at;
      native += value;
      if (quoteUsd == null) converted = false;
      else {
        usd += value * quoteUsd;
        quantityTimesRate += take * quoteUsd;
      }
    }
    if (filled === quantity) break;
  }
  return {filled,native,lastFillAt,quantityTimesRate,usd:converted ? usd : null};
}

export function orderWindowOutcome(evidence, signal, size, buy, asOf, onFill) {
  const window = evidence.windows.get(signal.entryTime);
  const order = window?.orders.get(size);
  const unknown = reason => ({error:reason,detail:{state:'unknown',reason}});
  if (evidence.side !== (buy ? 'long' : 'short') || !order || window.exitTime !== signal.exitTime) return unknown('order_missing');
  if (order.knownAt > asOf) return unknown('order_pending');
  const entry = walk(order.entries,order.quantity,{trigger:order.trigger,limit:order.limit,buy,onFill,phase:'entry'});
  const {filled} = entry;
  if (order.terminal === null || filled !== order.terminal) return unknown('order_terminal');
  const detail = { state:filled === 0n ? 'unfilled' : filled === order.quantity ? 'full' : 'partial',
    type:order.type, requested:textAmount(order.quantity), filled:textAmount(filled),
    remaining:textAmount(order.quantity-filled), average:filled ? textAmount(entry.native/filled) : null,
    deadline:order.deadline, lot:textAmount(order.lot),tick:textAmount(order.tick),
    sizingPriceUsd:textAmount(order.sizingPrice),limit:order.limit == null ? null : textAmount(order.limit),
    trigger:order.trigger && {...order.trigger,price:textAmount(order.trigger.price)},
    feeCashUsd:order.feeCash == null ? null : textAmount(order.feeCash) };
  const hold = reason => ({error:reason,detail:{...detail,reason}});
  // Without a verified simulation exit, an independently confirmed zero fill
  // needs only its final fee. Do not infer an exit for any filled quantity.
  if (signal.unresolvedExit && filled) return hold('order_reference');
  const exit = walk(order.exits,filled,{buy:!buy,onFill,phase:'exit'});
  if (exit.filled !== filled) return hold('order_exit');
  const sign = buy ? 1n : -1n;
  detail.grossNative = textAmount(sign * (exit.native - entry.native) / UNIT);
  if (exit.usd == null) return hold('order_fx');
  // Each closing quantity realizes its share of the native weighted entry
  // cost at its own settlement FX rate. Keep the cost allocation rational
  // until summing all exits. Entry FX only checks the USD notional budget.
  const gross = filled ? sign * (exit.usd * filled - entry.native * exit.quantityTimesRate) /
    (filled * UNIT * UNIT) : 0n;
  detail.grossUsd = textAmount(gross);
  if (entry.usd == null) return hold('order_fx');
  if (entry.usd > size*UNIT*UNIT) return hold('order_budget');
  if (order.feeCash == null) return hold('order_fees');
  return {net:gross+order.feeCash, liquidation:false, settledAt:filled ? exit.lastFillAt : order.terminalAt,
    detail:{...detail,net:textAmount(gross+order.feeCash)}};
}
