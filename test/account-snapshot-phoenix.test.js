import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSnapshot } from '../extension/account-snapshot-phoenix.js';

const account = '11111111111111111111111111111111';
const scope = { account, pdaIndex: 0, subaccount: 0, symbol: 'SOL' };
const noTriggers = { takeProfitTriggers: [], stopLossTriggers: [], conditionalTakeProfitTriggers: [], conditionalStopLossTriggers: [] };
const leg = { symbol: 'SOL', ...noTriggers, positionSequenceNumber: '5', entryPriceUsd: '99.000000001',
  basePositionLots: '-123', basePositionUnits: '-1.23' };
const order = { orderSequenceNumber: '9007199254740993', side: 'bid', orderType: 'limit', status: 'active',
  reduceOnly: true, initialSizeLots: '200', sizeRemainingLots: '50', sizeRemainingUnits: '0.5' };

function lookup({ rows = [leg], orders = [order], alter, twaps = [], partial, requestScope = scope } = {}) {
  let calls = 0;
  const fetcher = async target => {
    const url = new URL(target);
    if (url.pathname.endsWith('/markets')) return Response.json([{ symbol: 'SOL', marketStatus: 'active', baseLotsDecimals: 2 }]);
    if (url.pathname.endsWith('/twap')) {
      assert.equal(url.searchParams.get('traderSubaccountIndex'), '0');
      return Response.json({ authority: account, traderPdaIndex: 0, slot: 43, accounts: twaps });
    }
    assert.equal(url.pathname, '/v1/trader/state/' + account);
    const sub = { subaccountIndex: 0, sequence: 17, positions: structuredClone(rows), splines: [], triggers: [],
      orders: orders.length ? [{ symbol: 'SOL', orders: structuredClone(orders) }] : [] };
    const body = { authority: account, traderPdaIndex: 0, slot: ++calls === 1 ? 42 : 44, slotIndex: 0,
      snapshot: { version: 1, capabilities: { state: 'active' }, subaccounts: [sub] } };
    alter?.(body, sub, calls);
    return Response.json(body, partial ? { status: 206 } : {});
  };
  return loadSnapshot({ ...requestScope, fetcher });
}

test('Phoenix reports net base lots, the exact cost basis and outstanding lots of a partially filled limit', async () => {
  const r = await lookup();
  assert.equal(r.complete, true);
  const [p] = r.positions;
  assert.deepEqual([r.mode, p.side, p.quantity, p.unit, p.basis, p.basisQuote], ['net', 'short', '1.23', 'SOL', '99.000000001', 'USD']);
  assert.deepEqual(r.orders, [{ id: order.orderSequenceNumber, side: 'buy', remaining: '0.5', unit: 'SOL', sequence: '17',
    updatedAt: null, reduceOnly: true, targetPositionId: p.id }]);
  assert.equal((await lookup({ rows: [], orders: [] })).complete, true);
});

test('Phoenix rejects incomplete, ambiguous, stale and unsupported snapshots', async () => {
  for (const change of [
    { partial: true }, { rows: [leg, leg] }, { orders: [order, order] },
    { rows: [{ ...leg, basePositionUnits: '-1' }] }, { rows: [{ ...leg, symbol: 'sol' }] },
    { rows: [{ ...leg, subaccountIndex: 1 }] }, { rows: [{ ...leg, takeProfitTriggers: [{}] }] },
    { orders: [{ ...order, sizeRemainingLots: '201' }] }, { orders: [{ ...order, isConditionalOrder: true }] },
    { twaps: [{ traderSubaccountIndex: 0, order: {} }] }, { alter: b => { b.authority = 'other'; } },
    { alter: (_, s, n) => { if (n === 2) s.sequence++; } },
    { alter: (_, s) => { delete s.orders; } }, { alter: (_, s) => { s.subaccountIndex = 2; } },
    { alter: b => { b.snapshot.subaccounts = []; } },
  ]) assert.equal((await lookup(change)).complete, false);
});
