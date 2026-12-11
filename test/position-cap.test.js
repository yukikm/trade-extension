import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/order-decision.js';
import '../extension/position-cap.js';

const { searchPositionCap: search, positionCapBounds: bounds, transitionPositionCap: advance } =
  globalThis.PerpAtlasPositionCap;
const order = (id, remaining, side = 'buy') => ({ id, side, remaining });
const book = { position: '8', cap: '10', step: '0.001', depth: 2,
  orders: [order('first', '2'), order('second', '2')] };

test('two independently admissible bids breach the SOL cap on their second fill', () => {
  const result = search(book);
  assert.deepEqual(result, {
    status: 'counterexample', legacyAllowed: true, allowed: false, upper: '12', lower: '8',
    depth: 2, visited: 3, position: '12', upUsd: '10', downUsd: '-10',
    path: [
      { id: 'first', action: 'fill', side: 'buy', quantity: '2', position: '10' },
      { id: 'second', action: 'fill', side: 'buy', quantity: '2', position: '12' },
    ],
  });
  assert.equal(result.path.reduce(advance, book).position, result.position);
  const shallow = search({ ...book, depth: 1 });
  assert.equal(shallow.status, 'bounded');
  assert.equal(shallow.allowed, false);
  assert.equal(shallow.visited, 2);
  assert.equal(search({ ...book, position: '11' }).path.length, 0);
  assert.equal(search({ ...book, orders: [] }).status, 'bounded');
});

test('opposite orders never offset pending exposure, including reversals', () => {
  const orders = [order('short', '20', 'sell'), order('long', '2'), order('small', '1', 'sell')];
  const result = search({ ...book, orders });
  assert.equal(result.upper, '10');
  assert.equal(result.lower, '-13');
  assert.equal(result.position, '-12');
  assert.equal(result.legacyAllowed, false);
  assert.equal(result.upUsd, '-10');
  assert.equal(result.downUsd, '10');
  assert.deepEqual(result.path.map(row => row.id), ['short']);
  assert.deepEqual(bounds({ ...book, orders: [order('s', '18', 'sell'), order('b', '2')] }),
    { allowed: true, legacyAllowed: true, upper: '10', lower: '-10' });
});

test('partial fills conserve same-side exposure, decreases and cancellation release it', () => {
  const partial = advance(book, { id: 'first', action: 'partial', quantity: '1.002' });
  assert.equal(partial.position, '9.002');
  assert.equal(partial.orders[0].remaining, '0.998');
  assert.equal(bounds(partial).upper, '12');
  const amended = advance(partial, { id: 'first', action: 'amend', quantity: '0.001' });
  assert.equal(bounds(amended).upper, '11.003');
  const cancelled = advance(amended, { id: 'second', action: 'cancel' });
  assert.equal(bounds(cancelled).upper, '9.003');
  const filled = advance(cancelled, { id: 'first', action: 'fill', quantity: '0.001' });
  assert.equal(filled.position, '9.003');
  assert.deepEqual(filled.orders, []);
  assert.equal(advance(filled, { id: 'first', action: 'cancel' }), null);
  for (const event of [
    { action: 'partial', quantity: '2' }, { action: 'partial', quantity: '0.0001' },
    { action: 'fill', quantity: '1' }, { action: 'fill', quantity: '2', side: 'sell' },
    { action: 'amend', quantity: '3' }, { action: 'amend', quantity: '0' },
    { action: 'amend', quantity: '1', side: 'sell' }, { action: 'invalid', quantity: '1' },
  ]) assert.equal(advance(book, { id: 'first', ...event }), null);
  assert.equal(book.orders[0].remaining, '2');
});

test('an exact one-lot breach survives precision loss in Number and large lot counts', () => {
  const step = '0.000000000000000001';
  const result = search({ ...book, step, orders: [order('a', '2'), order('b', step)] });
  assert.equal(result.status, 'counterexample');
  assert.equal(result.position, '10.000000000000000001');
  assert.equal(result.upUsd, '0.000000000000000005');
  assert.equal(result.visited, 3);
});

test('unsupported, off-grid and incomplete inputs cannot report a successful check', () => {
  for (const patch of [
    { position: null }, { position: '8.0001' }, { cap: '0' }, { cap: '10.0001' },
    { cap: '1e1' }, { step: '0' }, { step: '' }, { step: '-1' }, { mode: 'hedge' },
    { orders: undefined }, { orders: [null] }, { orders: [order('a', '2'), order('a', '1')] },
    { orders: [order('', '1')] }, { orders: [order('a', '0')] }, { orders: [order('a', '-1')] },
    { orders: [order('a', '1', 'long')] }, { orders: [order('a', '1.0001')] },
    { orders: [{ ...order('a', '2'), reduceOnly: true }] },
  ]) {
    assert.equal(bounds({ ...book, ...patch }), null);
    assert.equal(search({ ...book, ...patch }).status, 'pending');
  }
  for (const depth of [0, 9, 1.5, '1', undefined]) assert.equal(search({ ...book, depth }).status, 'pending');
  const orders = Array.from({ length: 257 }, (_, i) => order(String(i), '1'));
  assert.equal(search({ ...book, orders }).reason, 'budget');
});

test('pruned search agrees with exhaustive small-lot transitions at every depth', () => {
  // Independent integer enumeration includes every partial fill, decrease,
  // cancellation and ordering, even when several actions touch the same order.
  function violates(p, orders, depth) {
    if (Math.abs(p) > 3) return true;
    if (!depth) return false;
    return orders.some((size, i) => {
      for (let n = 1; n <= Math.abs(size); n++) {
        const delta = Math.sign(size) * n;
        const reduced = orders.with(i, size - delta);
        if (violates(p + delta, reduced, depth - 1) || violates(p, reduced, depth - 1)) return true;
      }
      return false;
    });
  }
  for (let p = -3; p <= 3; p++) for (const a of [-3, -2, 1, 2]) for (const b of [-2, -1, 2, 3]) {
    for (const depth of [1, 2, 3]) {
      const orders = [a, b, 1].map((n, i) => order(String(i), String(Math.abs(n)), n > 0 ? 'buy' : 'sell'));
      const result = search({ position: String(p), cap: '3', step: '1', depth, orders });
      assert.equal(result.status, violates(p, [a, b, 1], depth) ? 'counterexample' : 'bounded');
      if (result.path.length) assert.ok(!violates(p, [a, b, 1], result.path.length - 1));
    }
  }
});
