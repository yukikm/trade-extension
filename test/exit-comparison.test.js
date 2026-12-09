import test from 'node:test';
import assert from 'node:assert/strict';
import { compareExits } from '../extension/exit-comparison.js';
import { replayExit, validExitCosts } from '../extension/exit-replay.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';

const MIN = 60_000;
const bar = (minute, open, overrides = {}) => ({
  time: minute * MIN, open, high: open, low: open, close: open, volume: 1, ...overrides,
});
const fill = (time, overrides = {}) => ({
  type: 'fill', action: '新規', time: time * MIN, price: '100', quantity: '1', fee: '0', ...overrides,
});
const position = (time, overrides = {}) => ({
  venue: 'bulk', symbol: 'SOL-USD', side: 'long', openedAt: time * MIN, closedAt: (time + 10) * MIN,
  netExact: '1', costExact: '0', events: [fill(time)], ...overrides,
});
const compare = (positions, perp, overrides = {}) => {
  const market = { symbol: 'SOL', contract: 'SOL-USD', perp };
  return compareExits({
    positions, venue: 'bulk', asOf: 500 * MIN, minutes: [15, 30], feeBps: 0, slippageBps: 0,
    marketFor: () => market, ...overrides,
  });
};

test('all horizons and actual P&L use the intersection, retaining individual reasons for exclusion', () => {
  const positions = [
    position(0), position(40, { side: 'short', netExact: '-4' }),
    position(80, { netExact: '0' }), position(120, { netExact: '1000' }),
    position(160, { closedAt: 190 * MIN, events: [fill(160), fill(175, { action: '増玉' })] }),
  ];
  const result = compare(positions, [
    bar(15, 104), bar(30, 99), bar(55, 105), bar(70, 99), bar(95, 100), bar(110, 100),
    bar(135, 120), bar(190, 120),
  ]);
  assert.equal(result.common, 3);
  assert.deepEqual(result.rows.map(r => r.eligible), [true, true, true, false, false]);
  assert.equal(result.rows[3].results[0].netExact, '20');
  assert.equal(result.rows[3].results[1].missingExitBarAt, 150 * MIN);
  assert.match(result.rows[4].results[0].reason, /増玉/);
  assert.equal(result.rows[4].results[1].netExact, '40');
  assert.deepEqual(result.actual, {
    count: 3, wins: 1, losses: 1, total: '-3', mean: '-1', tailMean: '-4',
    difference: null, improved: 0, worsened: 0,
  });
  assert.equal(result.scenarios[0].total, '-1');
  assert.equal(result.scenarios[0].difference, '2');
  assert.equal(result.scenarios[0].tailMean, '-5');
  assert.deepEqual(result.scenarios[1], {
    count: 3, wins: 1, losses: 1, total: '0', mean: '0', tailMean: '-1',
    difference: '3', improved: 1, worsened: 1,
  });
});

test('no common trade leaves amounts blank, including missing settled net or costs despite a display value', () => {
  const result = compare([
    position(0, { netExact: null, net: 1 }),
    position(0, { costExact: null, cost: 0 }),
    position(0, { events: [fill(0, { fee: null })] }),
    position(0, { venue: 'phoenix' }),
    position(0, { symbol: 'ETH-USD' }),
    position(0, { closedAt: null }),
  ], [bar(15, 110), bar(30, 111)]);
  assert.equal(result.common, 0);
  for (const stats of [result.actual, ...result.scenarios]) {
    assert.equal(stats.count, 0);
    for (const key of ['total', 'mean', 'tailMean', 'difference']) assert.equal(stats[key], null);
  }
  for (const row of result.rows) for (const exit of row.results) {
    assert.equal(exit.status, 'held');
    assert.equal(exit.netExact, null);
    assert.equal(exit.differenceExact, null);
    assert.equal(exit.missingExitBarAt, undefined);
  }
});

test('only finalized positive-volume exits known by candle close can contribute', () => {
  const selected = compare([position(0)], [
    bar(15, 101, { availableAt: 20 * MIN }),
    bar(15, 200, { availableAt: 20 * MIN + 1 }),
    bar(30, 102, { availableAt: 35 * MIN + 1 }),
    bar(45, 103, { volume: 0 }),
    bar(60, 104), bar(60, 105), bar(75, 104),
  ], { minutes: [15, 30, 45, 60, 75], asOf: 80 * MIN - 1 });
  const [known, delayed, empty, conflict, pending] = selected.rows[0].results;
  assert.equal(known.netExact, '1');
  assert.match(delayed.reason, /終了まで/);
  assert.match(empty.reason, /出来高/);
  assert.match(conflict.reason, /終了まで/);
  assert.match(pending.reason, /未確定/);
  for (const held of [delayed, empty, conflict, pending]) assert.equal(held.missingExitBarAt, undefined);
});

test('a microsecond changes both a boundary opening and the eligibility of a closing fill', () => {
  const t = Date.UTC(2026, 11, 8);
  const entry = { id: 'a', type: 'fill', side: 'buy', price: '100', quantity: '1', fee: 0,
    symbol: 'SOL', account: 'example', venue: 'bulk', time: '2026-12-08T00:00:00.000001Z' };
  const history = parseHistory({ version: 1, startsFlat: true, events: [
    entry, { ...entry, id: 'b', side: 'sell', time: '2026-12-08T00:30:00.000001Z' },
  ] });
  const { closed } = reconstructPositions(history);
  const perp = [bar(t / MIN + 15, 999), bar(t / MIN + 20, 105)];
  const settings = { minutes: [15], asOf: t + 30 * MIN, carryBpsPerHour: 36 };
  assert.equal(compare(closed, perp, settings).common, 0);
  const result = compare(closed, perp, { ...settings, asOf: settings.asOf + 1 });
  assert.equal(result.common, 1);
  assert.equal(result.rows[0].results[0].exitTime, t + 20 * MIN);
  assert.equal(result.scenarios[0].total, '4.8800000001');
});

test('signed fees, additions, slippage and carrying costs use the same model as individual replay', () => {
  const p = position(0, { side: 'short', netExact: '-3.01', costExact: '0.01',
    events: [fill(0, { fee: '-0.01' }), fill(5, { action: '増玉', price: '102', quantity: '2', fee: '0.02' })] });
  const perp = [bar(15, 101), bar(30, 100)];
  const settings = { feeBps: '3.5', slippageBps: 2, carryBpsPerHour: -5 };
  const result = compare([p], perp, settings);
  for (const [index, holdMinutes] of [15, 30].entries()) {
    const single = replayExit({ position: p, venue: 'bulk', holdMinutes, perp, ...settings });
    assert.deepEqual(result.rows[0].results[index], single);
    assert.equal(result.scenarios[index].difference, single.differenceExact);
    assert.equal(result.scenarios[index].total, single.netExact);
  }
});

test('amounts retain sub-cent precision and improvement signs even when display numbers coincide', () => {
  const p = position(0, { netExact: '1.004999999999999999' });
  const result = compare([p, p], [bar(15, '101.005'), bar(30, '101.004999999999999998')]);
  assert.equal(result.actual.total, '2.009999999999999998');
  assert.equal(result.scenarios[0].difference, '0.000000000000000002');
  assert.equal(result.scenarios[0].improved, 2);
  assert.equal(result.scenarios[1].worsened, 2);
  assert.equal(result.rows[0].results[1].differenceExact, '-0.000000000000000001');
  assert.equal(result.rows[0].results[1].exitPriceExact, '101.004999999999999998');
  assert.equal(result.rows[0].results[1].exitPrice, 101.005);
});

test('replaying the actual price cannot create a gain or an improvement from settlement precision', () => {
  const time = Date.UTC(2026, 11, 8);
  const entry = { type: 'fill', time, venue: 'bulk', symbol: 'SOL-USD', account: 'example', fee: '0' };
  for (const [quantity, price, exit, expected] of [
    ['0.000000000000000001', '1.0000000000009', '1.0000000000009', '0'],
    ['0.000000001', '10.1234567891', '11.1234567892', '0.000000002'],
  ]) {
    const history = parseHistory({ version: 1, startsFlat: true, events: [
      { ...entry, id: 'a', side: 'buy', quantity, price },
      { ...entry, id: 'b', side: 'buy', quantity, price },
      { ...entry, id: 'c', side: 'sell', time: time + 5 * MIN, quantity, price: exit },
      { ...entry, id: 'd', side: 'sell', time: time + 5 * MIN, quantity, price: exit },
    ] });
    const { closed } = reconstructPositions(history);
    const result = compare(closed, [bar(time / MIN + 5, exit)], { minutes: [5], asOf: time + 10 * MIN });
    assert.equal(result.actual.total, expected);
    assert.deepEqual(result.scenarios[0], { ...result.actual, difference: '0' });
    assert.equal(result.rows[0].results[0].differenceExact, '0');
  }
});

test('slippage applies to the entire quantity before any price truncation', () => {
  const events = [fill(0, { quantity: '1e31', price: '100' })];
  for (const side of ['long', 'short']) {
    const p = position(0, { side, events, netExact: '0' });
    const result = compare([p], [bar(15, 100)], { minutes: [15], slippageBps: '1e-29' });
    assert.equal(result.scenarios[0].total, '-1');
  }
});

test('tail rounds up and each market has its own bar index reused across trades and horizons', () => {
  const positions = Array.from({ length: 11 }, (_, i) =>
    position(0, { symbol: i ? 'SOL-USD' : 'NEAR-USD', netExact: String(i - 5) }));
  let reads = 0;
  const sol = { symbol: 'SOL', get perp() { reads++; return [bar(15, 110), bar(30, 120)]; } };
  const near = { symbol: 'NEAR', get perp() { reads++; return [bar(15, 90), bar(30, 60)]; } };
  const marketFor = p => p.symbol === 'SOL-USD' ? sol : near;
  const result = compare(positions, [], { marketFor });
  assert.equal(reads, 2);
  assert.equal(result.actual.tailMean, '-4.5');
  assert.equal(result.scenarios[0].tailMean, '0');
  assert.equal(result.scenarios[1].tailMean, '-10');
  assert.equal(compare(positions, [], { marketFor: () => null }).common, 0);
});

test('invalid or duplicated hold times and missing fee inputs cannot produce a comparison', () => {
  for (const settings of [
    { minutes: [] }, { minutes: [5, 5] }, { minutes: [5, 7] }, { minutes: [0] },
    { feeBps: '' }, { feeBps: -1 }, { slippageBps: 10000 }, { carryBpsPerHour: null },
  ]) assert.throws(() => compare([], [], settings), RangeError);
});

test('the individual and batch comparison enforce the same decimal rate limits as the form', () => {
  for (const costs of [
    { feeBps: '100.000000000000000001' }, { slippageBps: '100.01' },
    { carryBpsPerHour: '-100.000000000000000001' }, { carryBpsPerHour: 101 },
    { feeBps: '-1e-400' }, { slippageBps: '100.0000000000000000000000000000001' },
  ]) {
    assert.equal(validExitCosts(costs), false);
    assert.throws(() => compare([], [], costs), RangeError);
    const single = replayExit({ position: position(0), venue: 'bulk', holdMinutes: 15, perp: [bar(15, 101)], ...costs });
    assert.equal(single.status, 'held');
    assert.match(single.reason, /費用/);
  }
  for (const carryBpsPerHour of ['-1e2', '99.999999999999999999', '100']) {
    const costs = { feeBps: '0', slippageBps: '100.00', carryBpsPerHour };
    assert.equal(validExitCosts(costs), true);
    assert.equal(compare([position(0)], [bar(15, 101), bar(30, 101)], costs).common, 1);
  }
});
