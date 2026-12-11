import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSnapshot as bulk } from '../extension/account-snapshot-bulk.js';
import { loadSnapshot as pacifica } from '../extension/account-snapshot-pacifica.js';

const account = '11111111111111111111111111111111';
const orderId = 'Fpa3oVuL3UzjNANAMZZdmrn6D1Zhk83GmBuJpuAWG51F';
const now = 1797000000100;
const scope = { account, subaccount: 0, symbol: 'SOL', now };
const full = { kind: 'MasterEOA', owner: account, positions: [], openOrders: [] };
const leg = { symbol: 'SOL-USD', size: '-2', price: '110' };
const order = { symbol: 'SOL-USD', orderId, status: 'resting', orderType: 'limit', timestamp: '1797000000000123456',
  originalSize: '3', size: '1.5', filledSize: '1.5', reduceOnly: true };
function bulkRead(state, response = {}) {
  return bulk({ ...scope, marketId: 'SOL-USD', fetcher: async (url, options) => {
    assert.equal(url, 'https://mainnet-api1.bulk.trade/api/v1/account');
    assert.deepEqual(JSON.parse(options.body), { type: 'fullAccount', user: account });
    assert.equal(options.credentials, 'omit');
    return Response.json([{ fullAccount: state }], response);
  } });
}

test('BULK reads the complete net position and the remaining signed order size in one snapshot', async () => {
  const result = await bulkRead({ ...full, positions: [leg], openOrders: [order] });
  assert.equal(result.complete, true);
  const [p] = result.positions;
  assert.deepEqual([p.side, p.quantity, p.basis, p.unit, p.updatedAt, p.sequence], ['short', '2', '110', 'SOL', null, null]);
  const [o] = result.orders;
  assert.deepEqual([o.side, o.remaining, o.reduceOnly, o.placedAt, o.updatedAt, o.targetPositionId], ['buy', '1.5', true, now - 100, null, p.id]);
});

test('BULK only reports flat for a complete master account and rejects inconsistent open orders', async () => {
  assert.equal((await bulkRead(full)).complete, true);
  for (const state of [{ ...full, openOrders: null }, { ...full, owner: orderId }, { ...full, hasMore: true },
    { ...full, openOrders: [{ ...order, size: '2' }] }, { ...full, openOrders: [order, order] },
    { ...full, positions: [leg, leg] }, { ...full, openOrders: [{ ...order, symbol: 'sol-USD' }] }]) {
    assert.equal((await bulkRead(state)).complete, false);
  }
  assert.equal((await bulkRead(full, { status: 206 })).complete, false);
  assert.equal((await bulkRead(full, { status: 500 })).complete, false);
});

const position = { symbol: 'SOL', side: 'bid', isolated: false, entry_price: '99.5', amount: '2.01',
  created_at: now - 100, updated_at: now - 20 };
const resting = { symbol: 'SOL', side: 'ask', order_id: 82, reduce_only: true, order_type: 'limit',
  initial_amount: '2.001', filled_amount: '0.801', cancelled_amount: '0.2', created_at: now - 70, updated_at: now - 30 };
function pacRead(pages = {}, overrides = {}) {
  const counts = new Map();
  return pacifica({ ...scope, marketId: 'SOL', fetcher: async (url, init) => {
    const parsed = new URL(url), key = parsed.pathname.replace('/api/v1/', '');
    assert.equal(parsed.origin, 'https://api.pacifica.fi');
    assert.equal(parsed.searchParams.get('account'), account);
    assert.equal(init.credentials, 'omit');
    const page = pages[key] ?? { data: [] };
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    const body = typeof page === 'function' ? page(n) : page;
    return Response.json({ success: true, last_order_id: 100 + n, ...body });
  }, ...overrides });
}

test('Pacifica verifies two observations, preserving the source time and partially filled remainder', async () => {
  const result = await pacRead({ positions: { data: [position] }, orders: { data: [resting] } });
  assert.equal(result.complete, true);
  assert.deepEqual([result.positions[0].basisQuote, result.positions[0].quantity, result.positions[0].sequence], ['USDC', '2.01', '101']);
  assert.deepEqual(result.orders[0], { id: '82', orderType: 'limit', side: 'sell', remaining: '1', unit: 'SOL',
    sequence: '101', updatedAt: now - 30, reduceOnly: true, targetPositionId: result.positions[0].id });
  assert.deepEqual((await pacRead()).positions, []);
  assert.equal((await pacRead()).complete, true);
});

test('Pacifica rejects other accounts, incomplete or unstable lists and active overlapping TWAPs', async () => {
  for (const pages of [{ positions: { data: [position, position] } }, { orders: { data: [resting], next_cursor: 'page2' } },
    { positions: { data: [], account: orderId } }, { positions: { data: [{ ...position, isolated: true }] } },
    { positions: n => ({ data: n ? [] : [position] }) }, { 'orders/twap': { data: [{ symbol: 'SOL' }] } },
    { orders: { data: [{ ...resting, cancelled_amount: '3' }] } }, { orders: { success: false } }]) {
    assert.equal((await pacRead(pages)).complete, false);
  }
  assert.equal((await pacRead({}, { subaccount: 1, fetcher: () => assert.fail() })).complete, false);
});
