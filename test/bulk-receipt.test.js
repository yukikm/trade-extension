import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bulkReceiptFor, receiptMatches } from '../extension/bulk-receipt.js';
import { updateBulkOrders, reconcileBulkPlans } from '../extension/bulk-plan-match.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';
import { orderIndex } from '../extension/plan-link.js';

const t = Date.UTC(2026, 11, 10), account = '1'.repeat(32), orderId = '1'.repeat(31) + '2';
const plan = { id: 'native-1', venue: 'bulk', mode: 'live', dataMode: 'live-order', time: t,
  account, symbol: 'SOL', subaccount: null, inputUnit: 'SOL', inputValue: 2, side: 'short',
  capture: { orderType: 'limit', purpose: 'open', rawQuantity: '2.00', limitPrice: '99' } };
const order = { orderId, type: 'limit', quantity: '2', time: t + 100, side: 'sell', filled: '2',
  price: '99', status: 'filled', vwap: '100', slot: '10', sequence: '3' };
const response = { orderId, limitPrice: '99', status: 'filled', filled: -2, price: 100 };
const sale = { ...plan, bulkReceipt: bulkReceiptFor(plan, response) };
const snapshot = { account, asOf: t + 500, orders: [order], coveredFrom: 0 };
const events = ['1.5', '0.5'].map((quantity, i) => ({ venue: 'bulk', account, symbol: 'SOL-USD',
  type: 'fill', side: 'sell', time: t + 10 + i, orderId, id: '10:' + (i + 1), price: '100', quantity, fee: '0.1' }));
const file = parseHistory({ version: 1, startsFlat: true, events });
const books = (plans, source = snapshot, links = []) => updateBulkOrders([], account, source, plans, file,
  new Map([[orderId, true]]), links);

test('single BULK response checks signed size, status, type and price; it persists no unrelated fields', () => {
  assert.deepEqual(bulkReceiptFor(plan, { ...response, noise: 'discard' }), { orderId, limitPrice: '99', status: 'filled', filled: '2', price: '100' });
  for (const invalid of [{ filled: 2 }, { filled: '-1.999999999999999999' }, { price: 0 }, { filled: -3 },
    { remaining: -1 }, { orderId: 'not-an-order' }, { status: 'rejected' }, { status: 'partiallyFilled' }])
    assert.equal(bulkReceiptFor(plan, { ...response, ...invalid }), null);
  for (const invalid of [{ subaccount: 'iso' }, { venue: 'pacifica' }, { symbol: 'ETH' }, { inputUnit: 'USD' },
    { inputValue: 3 }, { mode: 'demo' }, { capture: { ...plan.capture, purpose: 'reverse' } }])
    assert.equal(bulkReceiptFor({ ...plan, ...invalid }, response), null);
  assert.ok(bulkReceiptFor(plan, { orderId, status: 'resting', limitPrice: '99' }));
  assert.equal(bulkReceiptFor({ ...plan, capture: { ...plan.capture, orderType: 'market' } },
    { orderId, status: 'resting', limitPrice: '99' }), null);
  const working = { orderId, limitPrice: '99', status: 'working', price: 101, filled: '-0.25', remaining: '-1.75' };
  assert.equal(bulkReceiptFor(plan, { ...working, remaining: '-1.74' }), null);
  assert.equal(bulkReceiptFor(plan, { ...working, remaining: '1.75' }), null);
  const partial = { ...plan, bulkReceipt: bulkReceiptFor(plan, working) };
  assert.equal(bulkReceiptFor(plan, { ...working, price: 1 }), null);
  assert.equal(bulkReceiptFor(plan, { ...working, limitPrice: 100 }), null);
  assert.equal(bulkReceiptFor(plan, { orderId, status: 'resting' }), null);
  assert.ok(!receiptMatches(partial, order));
  assert.ok(!receiptMatches(partial, order, file.events));
  assert.ok(receiptMatches(partial, order, [{ ...events[0], quantity: '0.25', price: '101' }]));
  assert.equal(books([partial])[0].links.length, 0);
  assert.ok(!receiptMatches(partial, { ...order, filled: '0.2' }));
  assert.ok(!receiptMatches(partial, { ...order, filled: '0.25', vwap: '100' }));
  assert.ok(receiptMatches(partial, { ...order, filled: '0.25', vwap: '101' }));
});

test('first receipt link requires a unique ID and independent, compatible history, then verifies both fills', () => {
  const bulkOrders = books([sale]);
  assert.equal(bulkOrders[0].links[0].automatic, true);
  const positions = reconstructPositions(file);
  const result = reconcileBulkPlans({ ...file, bulkOrders }, [sale], orderIndex(positions)).get(sale.id);
  assert.equal(result.automatic, true);
  assert.equal(result.fillCount, 2);
  assert.equal(result.matched, true);
  assert.ok(file.events.every(e => !e.planId));
  assert.equal(books([plan])[0].links.length, 0);
  assert.equal(books([sale, { ...plan, id: 'uncertain' }])[0].links.length, 0);
  assert.equal(books([sale, { ...sale, id: 'second' }])[0].links.length, 0);
  assert.equal(books([sale], snapshot, [{ ...events[0], planId: 'different' }])[0].links.length, 0);
  for (const change of [{ account: 'another' }, { orders: [] }, { asOf: t - 1 }, { orders: [order, order] }])
    assert.equal(books([sale], { ...snapshot, ...change })[0].links.length, 0);
  for (const change of [{ side: 'buy' }, { type: 'market' }, { price: '98' }, { orderId: '1'.repeat(32) },
    { vwap: '99.99' }, { time: t - 1 }, { status: 'rejectedInvalid' }, { filled: '1' }])
    assert.equal(books([sale], { ...snapshot, orders: [{ ...order, ...change }] })[0].links.length, 0);
});

test('the response alone cannot assign fills or revive an old fill proof', () => {
  const bulkOrders = books([sale]);
  for (const source of [null, { ...snapshot, orders: [{ ...order, vwap: '100.01' }] }]) {
    const updated = updateBulkOrders(bulkOrders, account, source, [sale], file, new Map([[orderId, true]]));
    const result = reconcileBulkPlans({ ...file, bulkOrders: updated }, [sale], orderIndex(reconstructPositions(file))).get(sale.id);
    assert.equal(result.orderId, orderId);
    assert.ok(!result.matched);
    assert.ok(!result.order);
  }
});

test('a working order must still match the initial sequence of fills after later executions', () => {
  const partial = { ...plan, bulkReceipt: bulkReceiptFor(plan, { orderId, limitPrice: '99',
    status: 'working', filled: '-1.5', remaining: '-0.5', price: '100' }) };
  const bulkOrders = books([partial]);
  assert.ok(bulkOrders[0].links[0].automatic);
  for (const [quantity, price, expected] of [['1.5', '100', true], ['0.5', '100', false], ['1.5', '101', false]]) {
    const saved = { ...partial, bulkReceipt: { ...partial.bulkReceipt, filled: quantity, price } };
    const result = reconcileBulkPlans({ ...file, bulkOrders }, [saved], orderIndex(reconstructPositions(file))).get(plan.id);
    assert.equal(Boolean(result.matched), expected);
  }
});

test('receipt and executions cannot disagree by two VWAP ticks through the order average', () => {
  const priced = { ...sale, bulkReceipt: { ...sale.bulkReceipt, price: '100.000001' } };
  const lower = events.map(e => ({ ...e, price: '99.999999' }));
  assert.ok(receiptMatches(priced, order, events));
  assert.equal(receiptMatches(priced, order, lower), false);
  const ledger = parseHistory({ version: 1, startsFlat: true, events: lower });
  const result = reconcileBulkPlans({ ...ledger, bulkOrders: books([priced]) }, [priced],
    orderIndex(reconstructPositions(ledger))).get(plan.id);
  assert.ok(!result.matched);
});

test('a failed receipt match never preselects another ID or suggests a different observed limit', () => {
  const unpriced = { ...sale, capture: { ...plan.capture, limitPrice: undefined } };
  const open = { ...order, status: 'open', filled: '0', vwap: '0', orderId: '1'.repeat(32) };
  for (const [row, count] of [[open, 1], [{ ...open, price: '100' }, 0], [{ ...open, orderId }, 1]]) {
    const ledger = { events: [] };
    ledger.bulkOrders = updateBulkOrders([], account, { ...snapshot, orders: [row] }, [unpriced], ledger, new Map());
    const result = reconcileBulkPlans(ledger, [unpriced], new Map()).get(plan.id);
    assert.equal(result.candidates.length, count);
    assert.equal(result.suggestion, undefined);
  }
});
