import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBulkOrders } from '../extension/bulk-orders.js';

const account = '11111111111111111111111111111111';
const orderId = 'Fpa3oVuL3UzjNANAMZZdmrn6D1Zhk83GmBuJpuAWG51F';
const key = suffix => orderId.slice(0, -1) + suffix;
const now = 1796500000000;
const order = {
  orderId, symbol: 'SOL-USD', orderType: 'limit', iso: false, reduceOnly: false, trigger: null,
  originalSize: 1, price: 137.5, vwap: 137.5, timestamp: '1796499999123456789', tif: 'gtc',
};
const open = { ...order, originalSize: -1, size: -0.4, filledSize: 0.6, status: 'resting' };
const closed = { ...order, orderId: key('G'), side: 'buy', status: 'filled', executedSize: 1, slot: 8, sequence: 1 };
const page = { startSlot: 2, endSlot: 10, asOfSlot: 10, coverage: 'complete', hasMore: false, nextCursor: null };
const master = { owner: account, kind: 'MasterEOA', positions: [] };

async function load({ state = master, first = [open], last = first, rows = [closed],
  pages = [{ data: rows, page }], status = 200, masterStatus = 200, liveStatus = 200,
  elapsed = 1500, calls = [], signal, onRequest, headers } = {}) {
  let reads = 0, walks = 0, ticks = 0;
  return loadBulkOrders(account, {
    clock: () => now + (ticks++ ? elapsed : 0), signal,
    fetcher: async (url, init) => {
      assert.equal(url, 'https://mainnet-api1.bulk.trade/api/v1/account');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      assert.equal(body.user, account);
      calls.push(body);
      onRequest?.(body, init.signal);
      if (body.type === 'fullAccount') return Response.json([{ fullAccount: state }], { status: masterStatus });
      if (body.type === 'openOrders')
        return Response.json((reads++ ? last : first).map(openOrder => ({ openOrder })), { status: liveStatus });
      assert.equal(body.type, 'orderHistory');
      const json = JSON.stringify(pages[walks++]).replaceAll('"1796499999123456789"', '1796499999123456789');
      return new Response(json, { status, headers });
    },
  });
}

test('BULK verifies the master, reads all terminal pages and brackets them with live orders', async () => {
  const calls = [];
  const cancelled = { ...closed, orderId: key('H'), side: 'sell', slot: 3, status: 'cancelledIoc',
    executedSize: '0.2500', orderType: 'market', price: 0, timestamp: '1796499998000000000' };
  const { orders, ...meta } = await load({ calls, pages: [
    { data: [closed], page: { ...page, hasMore: true, nextCursor: 'opaque' } },
    { data: [cancelled], page },
  ] });
  assert.deepEqual(calls.map(row => row.type), ['fullAccount', 'openOrders', 'orderHistory', 'orderHistory', 'openOrders']);
  assert.deepEqual(calls[3], { type: 'orderHistory', user: account, limit: 500, cursor: 'opaque' });
  assert.deepEqual(meta, { account, asOf: now, coveredFrom: 1796499998000 });
  assert.deepEqual(orders, [
    { orderId, side: 'sell', type: 'limit', status: 'open', time: 1796499999123, subMs: '456789',
      quantity: '1', filled: '0.6', price: '137.5', vwap: '137.5' },
    { orderId: closed.orderId, side: 'buy', type: 'limit', status: 'filled', time: 1796499999123, subMs: '456789', slot: '8', sequence: '1',
      quantity: '1', filled: '1', price: '137.5', vwap: '137.5' },
    { orderId: cancelled.orderId, side: 'sell', type: 'market', status: 'cancelledIoc', time: 1796499998000, slot: '3', sequence: '1',
      quantity: '1', filled: '0.25', price: '0', vwap: '137.5' },
  ]);
});

test('BULK keeps unfilled orders, cancellations, partial terminations and rejections distinct', async () => {
  const first = [{ ...open, size: -1, filledSize: 0, vwap: 0 }];
  const rows = ['partiallyFilled', 'cancelled', 'rejectedRiskLimit'].map((status, i) => ({ ...closed,
    orderId: key('GHJ'[i]), sequence: 4 - i, status, executedSize: i ? 0 : '0.5', vwap: i ? 0 : 137.5 }));
  const result = await load({ first, rows });
  assert.deepEqual(result.orders.map(row => [row.status, row.filled]),
    [['open', '0'], ['partiallyFilled', '0.5'], ['cancelled', '0'], ['rejectedRiskLimit', '0']]);
  assert.equal(result.coveredFrom, 1796499999124);
  assert.equal((await load({ rows: [] })).coveredFrom, null);
  assert.equal((await load({ pages: [{ data: [], page: { ...page, startSlot: 0 } }] })).coveredFrom, 0);
});

test('BULK retains new markets and excludes other quote currencies, reduce-only, triggered and isolated orders without hiding duplicate IDs', async () => {
  assert.equal((await load({ rows:[{ ...closed, symbol:'NEAR-USD' }], first:[] })).orders[0].symbol, 'NEAR');
  const other = [{ symbol: 'NEAR-USDC' }, { reduceOnly: true }, { trigger: { px: 120 } },
    { orderType: 'stop' }, { iso: true, isoPubkey: key('Q') }];
  const rows = other.map((fields, i) => ({ ...closed, ...fields, sequence: 7 - i, orderId: key('GHJKL'[i]) }));
  assert.deepEqual((await load({ rows, first: [] })).orders, []);
  for (const fields of other) await assert.rejects(load({ rows: [{ ...closed, ...fields, orderId }] }));
  await assert.rejects(load({ rows, first: [], last: [{ ...open, orderId: rows[0].orderId, reduceOnly: true }] }));
  await assert.rejects(load({ rows: [closed, { ...closed, slot: 7 }] }));
  await assert.rejects(load({ first: [open, open] }));
});

test('BULK holds changing snapshots, ambiguous identity and inconsistent order totals', async () => {
  for (const change of [{ kind: 'SubAccount' }, { owner: key('N') }, { parent: key('M') }])
    await assert.rejects(load({ state: { ...master, ...change } }));
  for (const change of [{ size: 0.4 }, { filledSize: 0.61 }, { side: 'buy' }, { status: 'cancelled' },
    { iso: undefined }, { isoPubkey: key('T') }, { orderId: 'not-an-id' }, { timestamp: '1796500000000000001' },
    { orderType: undefined }])
    await assert.rejects(load({ first: [{ ...open, ...change }] }));
  for (const change of [{ status: 'rejectedInvalid' }, { status: 'placed' }, { status: 'cancelled' },
    { executedSize: '1.000000000000000001' }, { executedSize: '0.999999999999999999' },
    { vwap: 0 }, { originalSize: -1 }, { owner: key('D') }, { side: null }, { reduceOnly: undefined }])
    await assert.rejects(load({ rows: [{ ...closed, ...change }] }));
  await assert.rejects(load({ last: [{ ...open, size: -0.1, filledSize: 0.9 }] }));
  await assert.rejects(load({ last: [] }));
  for (const elapsed of [-10, 30_000]) await assert.rejects(load({ elapsed }));
});

test('BULK distinguishes working orders from terminal partial fills and notices live status changes', async () => {
  const working = { ...open, status: 'working' };
  assert.equal((await load({ first: [working] })).orders[0].status, 'open');
  await assert.rejects(load({ first: [{ ...open, status: 'partiallyFilled' }] }));
  await assert.rejects(load({ last: [working] }));
  await assert.rejects(load({ last: [{ ...open, tif: 'postOnly' }] }));
});

test('BULK holds executions worse than the limit, allowing published VWAP precision and price improvement', async () => {
  await assert.rejects(load({ first: [{ ...open, vwap: '137.499998999999999999' }] }));
  await assert.rejects(load({ rows: [{ ...closed, vwap: '137.500001000000000001' }] }));
  for (const [sell, buy] of [['137.499999', '137.500001'], ['139', '136']]) {
    const { orders } = await load({ first: [{ ...open, vwap: sell }], rows: [{ ...closed, vwap: buy }] });
    assert.deepEqual(orders.map(o => o.vwap), [sell, buy]);
  }
});

test('BULK rejects partial HTTP for account identity and both order sources', async () => {
  for (const response of ['masterStatus', 'liveStatus', 'status']) await assert.rejects(load({ [response]: 206 }));
  await assert.rejects(load({ headers: { 'Content-Range': 'bytes 0-999/1200' } }));
});

test('BULK stops fetching as soon as the verification window or review session ends', async () => {
  const calls = [];
  await assert.rejects(load({ elapsed: 30_000, calls }));
  assert.deepEqual(calls.map(row => row.type), ['fullAccount']);
  calls.length = 0;
  const controller = new AbortController();
  let pending;
  await assert.rejects(load({ calls, signal: controller.signal, onRequest(body, signal) {
    if (body.type === 'openOrders') {
      pending = signal;
      controller.abort();
    }
  } }));
  assert.equal(pending.aborted, true);
  assert.deepEqual(calls.map(row => row.type), ['fullAccount', 'openOrders']);
});

test('BULK rejects partial coverage, pagination gaps, replays and out-of-window events', async () => {
  for (const change of [{ coverage: 'partial' }, { coverage: 'unknown' }, { minAvailableSlot: 3 },
    { endSlot: 9 }, { startSlot: 9 }, { hasMore: true }, { nextCursor: 'oops' }, { asOfSlot: '18446744073709551616' }])
    await assert.rejects(load({ pages: [{ page: { ...page, ...change }, data: [closed] }] }));
  const first = { page: { ...page, hasMore: true, nextCursor: 'repeat' }, data: [closed] };
  const older = { ...closed, slot: 7, orderId: key('S') };
  for (const next of [{ page, data: [] }, { ...first, data: [older] }, { page: { ...page, startSlot: 1 }, data: [older] },
    { page, data: [{ ...older, slot: 9 }] }, { page, data: [{ ...older, slot: 8 }] }])
    await assert.rejects(load({ pages: [first, next] }));
});

test('BULK does not infer coverage from timestamps that contradict slot and sequence order', async () => {
  const earlier = { ...closed, orderId: key('H'), slot: 7, timestamp: '1796499999123456790' };
  await assert.rejects(load({ rows: [closed, earlier] }));
  await assert.rejects(load({ rows: [closed, { ...earlier, slot: 8, sequence: 0 }] }));
  await assert.rejects(load({ pages: [
    { page: { ...page, hasMore: true, nextCursor: 'older' }, data: [closed] },
    { page, data: [earlier] },
  ] }));
});

test('BULK keeps explicit market tags for BTC and ETH orders and rejects a market swap', async () => {
  for (const symbol of ['BTC','ETH']) {
    const row = {...open,symbol:symbol+'-USD'};
    const {orders} = await load({first:[row],last:[row],rows:[]});
    assert.equal(orders[0].symbol,symbol);
    await assert.rejects(load({first:[row],last:[open],rows:[]}));
  }
});
