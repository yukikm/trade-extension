import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeBehavior } from '../extension/behavior.js';

function position(id, start, end, net, qty, overrides = {}) {
  return {
    id,
    venue: 'bulk',
    account: 'wallet',
    subaccount: null,
    symbol: 'SOL',
    openedAt: start * 60_000,
    closedAt: end * 60_000,
    net,
    netExact: String(net),
    events: [{ type: 'fill', quantity: String(qty), price: '20', time: start * 60_000 }],
    ...overrides,
  };
}

test('opening size excludes subsequent scale-ins and uses history outside the selected list', () => {
  const prior = position('A', 0, 5, 5, 1);
  const raised = position('B', 8, 10, 3, 2);
  const small = position('C', 11, 15, 1, 1);
  small.events.push({ type: 'fill', quantity: '100', price: '200', time: 12 * 60_000 });
  const result = analyzeBehavior({ positions: [small, prior, raised], sample: [small, raised] });
  assert.equal(result.raised.count, 1);
  assert.equal(result.raised.total, 3);
  assert.equal(result.unchangedOrLower.count, 1);
  assert.equal(result.unchangedOrLower.total, 1);
});

test('loss rule compares avoided losses AND forfeited gains, reclassifying exact cutoff as elapsed', () => {
  const a = position('A', 0, 1, -2, 1),
    b = position('B', 2, 3, -4, 1),
    c = position('C', 4, 5, 10, 1),
    d = position('D', 6, 7, -2, 1),
    at = position('E', 37, 40, -100, 1);
  const data = { positions: [a, b, c, d, at] };
  const { quick, waited } = analyzeBehavior(data);
  assert.deepEqual(quick, { count: 2, total: 6, mean: 3, tailMean: -4, gain: 10, loss: 4 });
  assert.equal(waited.count, 1);
  assert.equal(waited.total, -100);
  assert.equal(analyzeBehavior({ ...data, waitMinutes: 1 }).quick.count, 0);
});

test('other subaccounts and ambiguous coincident closes cannot determine the next regime', () => {
  const base = position('A', 0, 4, 3, 1);
  const alt = position('B', 2, 6, -8, 1, { subaccount: 'other' });
  const next = position('C', 7, 10, -3, 2);
  const tie = position('D', 3, 4, -8, 1, { symbol: 'ETH' });
  assert.equal(analyzeBehavior({ positions: [base, alt, next], sample: [next] }).raised.count, 1);
  assert.equal(analyzeBehavior({ positions: [base, tie, next], sample: [next] }).unknown.count, 1);
  assert.equal(
    analyzeBehavior({ positions: [base, { ...next, openedAt: base.closedAt }], sample: [next] }).unknown
      .count,
    1
  );
});

test('unknown ordering and overlapping future wins never count as post-win raises', () => {
  const future = position('A', 0, 10, 100, 1),
    inside = position('B', 1, 3, -5, 3);
  const stats = analyzeBehavior({ positions: [future, inside] });
  assert.equal(stats.unknown.count, 2);
  assert.equal(stats.raised.count, 0);
  assert.throws(() => analyzeBehavior({ positions: [], waitMinutes: 0 }), /待機時間/);
});

test('unpriced costs hold the current outcome and the next entry classification', () => {
  const prior = position('unknown', 0, 1, null, 1, { netExact: null });
  const next = position('next', 2, 3, 2, 1);
  const result = analyzeBehavior({ positions: [prior, next] });
  assert.equal(result.unknown.count, 1);
  assert.equal(result.unknown.total, 2);
  assert.equal(result.flat.count, 0);
  assert.equal(result.quick.count, 0);
});
