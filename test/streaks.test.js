import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeBehavior } from '../extension/behavior.js';
import { demoMarket } from '../extension/market.js';
import { demoHistory, parseHistory, reconstructPositions } from '../extension/review.js';
import { compareStreaks } from '../extension/streaks.js';
import { reviewUsd } from '../extension/review-money.js';

function trade(id, net, changes = {}) {
  return {
    id, account: 'a', venue: 'bulk', symbol: 'SOL', side: 'long', openedAt: id * 10, closedAt: id * 10 + 5,
    netExact: String(net), costExact: '0.2', ...changes,
  };
}
const ids = group => group.rows.map(row => row.position.id);

test('each opening is counted once, including longer runs, mixed results and zero resets', () => {
  const positions = [5, 3, 1, -3, -2, 0, -4, -2, 1].map((net, id) => trade(id, net));
  const { groups, assessed, reasons } = compareStreaks({ positions });
  assert.equal(assessed, 7);
  assert.deepEqual(ids(groups.win), [2, 3]);
  assert.deepEqual(ids(groups.loss), [5, 8]);
  assert.deepEqual(ids(groups.other), [4, 6, 7]);
  assert.deepEqual(ids(groups.held), [0, 1]);
  assert.deepEqual(reasons, { short: 2, tie: 0, missing: 0 });
  assert.equal(groups.loss.stats.flat, 1);
  assert.equal(groups.loss.stats.exact.mean, '0.5');
  assert.equal(groups.loss.stats.exact.tailMean, '0');
  const three = compareStreaks({ positions, depth: 3 });
  assert.deepEqual(ids(three.groups.win), [3]);
  assert.equal(three.groups.loss.skip, null);
});

test('a filter narrows the sample only, and later settlements cannot change the evidence', () => {
  const a = trade(0, -1, { symbol: 'ETH', closedAt: 17 });
  const b = trade(1, -2, { side: 'short' });
  const future = trade(2, 8, { symbol: 'BTC', closedAt: 35 });
  const target = trade(3, 4);
  const positions = [target, future, a, b, trade(4, 5, { openedAt: 22, closedAt: 28, subaccount: 'sub' })];
  const { groups, total } = compareStreaks({ positions, sample: [target] });
  assert.equal(total, '4');
  assert.deepEqual(groups.loss.rows[0].prior, [a, b]);
  assert.deepEqual(groups.loss.skip, { forgone: '4', avoided: '0', difference: '-4', remaining: '0' });
  assert.equal(groups.win.stats.exact.total, null);
});

test('a tie or missing prior net is held, never silently replaced by an older result', () => {
  const positions = [
    trade(0, 2), trade(1, 1), trade(2, 1, { closedAt: 30 }), trade(3, -1),
    trade(4, 2, { netExact: null }), trade(5, 3), trade(6, -2, { closedAt: null }),
  ];
  const report = compareStreaks({ positions, sample: positions.slice(3) });
  assert.equal(report.count, 2);
  assert.equal(report.excluded, 2);
  assert.deepEqual(report.reasons, { tie: 1, short: 0, missing: 1 });
  assert.equal(report.groups.held.stats.exact.total, '2');
  assert.equal(report.assessed, 0);
});

test('a round trip in one timestamp is not its own predecessor, but another simultaneous exit is ambiguous', () => {
  const instant = trade(2, -9, { closedAt: 20 });
  const positions = [trade(0, 2), trade(1, 1), instant];
  assert.deepEqual(ids(compareStreaks({ positions }).groups.win), [2]);
  const concurrent = trade(3, 4, { symbol: 'ETH', openedAt: 12, closedAt: 20 });
  for (const all of [[...positions, concurrent], [concurrent, ...positions]]) {
    const { reasons } = compareStreaks({ positions: all, sample: [instant] });
    assert.equal(reasons.tie, 1);
  }
});

test('skipping a group keeps the other outcomes, including held trades, without reclassifying', () => {
  const positions = [-3, -5, -7, 11, 5, -12].map((net, i) => trade(i, net));
  const { total, groups } = compareStreaks({ positions });
  assert.equal(total, '-11');
  assert.deepEqual(ids(groups.loss), [2, 3]);
  assert.deepEqual(groups.loss.skip, { forgone: '11', avoided: '7', difference: '-4', remaining: '-15' });
  assert.deepEqual(groups.win.skip, { forgone: '0', avoided: '12', difference: '12', remaining: '1' });
  assert.equal(groups.loss.stats.exact.cost, '0.4');
  assert.equal(groups.loss.stats.exact.mean, '2');
});

test('sign and the skip result use unrounded settled values even beyond safe integers', () => {
  const positions = ['0.000000000000000001', '1', '9007199254740993.005', '-9007199254740993.004']
    .map((net, i) => trade(i, net, {net: 0}));
  const { groups, total } = compareStreaks({ positions });
  assert.equal(total, '1.001000000000000001');
  assert.equal(groups.win.stats.exact.total, '0.001');
  assert.equal(groups.win.skip.remaining, '1.000000000000000001');
  assert.equal(reviewUsd(groups.win.skip.difference), '-<$0.01');
  assert.equal(reviewUsd(groups.win.skip.forgone, false), '$9,007,199,254,740,993.01');
});

test('split fills, partial exits and fees affect one net result per position', () => {
  const events = [
    ['buy', 1, 100, 0], ['buy', 1, 100, 0], ['sell', 1, 110, 0], ['sell', 1, 91, 2],
    ['buy', 1, 100, 0], ['sell', 1, 100, 1], ['buy', 1, 100, 1], ['sell', 1, 107, 1],
  ].map(([side, quantity, price, fee], i) => ({
    type: 'fill', venue: 'bulk', account: 'a', symbol: 'SOL', time: Date.UTC(2026, 11, 1) + i,
    id: String(i), side, quantity, price, fee,
  }));
  const { closed } = reconstructPositions(parseHistory({ version: 1, startsFlat: true, events }));
  const { groups, count } = compareStreaks({ positions: closed });
  assert.equal(count, 3);
  assert.deepEqual(groups.loss.rows[0].prior.map(p => p.netExact), ['-1', '-1']);
  assert.equal(groups.loss.stats.exact.total, '5');
  assert.equal(groups.loss.stats.exact.cost, '2');
});

test('the wait comparison keeps submillisecond precision through the deadline', () => {
  const previous = trade(1, -1, { closedAt: 500, events: [{ subMs: '11' }] });
  const current = trade(2, 1, { openedAt: 60500, closedAt: 61000, events: [{ subMs: '1' }] });
  const input = { positions: [current, previous], waitMinutes: 1 };
  assert.equal(analyzeBehavior(input).quick.count, 1);
  current.events[0].subMs = '11';
  assert.equal(analyzeBehavior(input).waited.count, 1);
});

test('empty groups have no estimates and invalid thresholds are rejected', () => {
  const empty = compareStreaks({ positions: [] });
  assert.equal(empty.total, null);
  for (const group of Object.values(empty.groups)) {
    assert.equal(group.stats.count, 0);
    assert.equal(group.stats.exact.mean, null);
    assert.equal(group.stats.exact.cost, null);
  }
  for (const depth of [1, 6, 2.5, '3', null]) assert.throws(() => compareStreaks({ positions: [], depth }), RangeError);
});

test('synthetic month conserves the sample, with tail size rounded up at each depth', () => {
  const market = demoMarket();
  const { closed } = reconstructPositions(parseHistory(demoHistory(market.until, 'bulk', market.perp)));
  for (const depth of [2, 3, 4, 5]) {
    const report = compareStreaks({ positions: closed, depth });
    assert.equal(report.assessed, 48 - depth);
    assert.equal(report.total, '4.79131586');
    const grouped = Object.values(report.groups);
    assert.equal(new Set(grouped.flatMap(ids)).size, 48);
    for (const { stats } of grouped) assert.equal(stats.tailCount, Math.ceil(stats.count / 10));
  }
  const { win, loss } = compareStreaks({ positions: closed }).groups;
  assert.equal(win.stats.exact.total, '15.36898564');
  assert.equal(loss.stats.exact.tailMean, '-5.839109555');
  assert.equal(loss.skip.remaining, '19.64674432');
});
