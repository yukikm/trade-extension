import { demoMarket } from '../extension/market.js';
import { scenario } from '../extension/analysis.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  closedBy,
  parseHistory,
  reconstructPositions,
  previousSettlements,
  previousOutcomes,
  withinSettlementWait,
  spotContext,
  summarizePositions,
  demoHistory,
  demoOrderPlan,
} from '../extension/review.js';

const base = Date.UTC(2026, 11, 1);
const fill = (id, side, quantity, price, other = {}) => ({
  type: 'fill',
  id: String(id),
  venue: 'bulk',
  account: 'alice',
  symbol: 'SOL',
  time: base + id * 1000,
  side,
  quantity,
  price,
  fee: 0,
  ...other,
});
const parse = (events) => parseHistory({ version: 1, startsFlat: true, events });
const build = (events) => reconstructPositions(parse(events));
test('uploaded fills retain order and plan IDs while only native imports can supply settlement totals', () => {
  const settlement = { source: 'BULK closed positions', gross: '5', fees: '0.5', funding: '0' };
  const raw = { version: 1, startsFlat: true, events: [
    fill(1, 'buy', 1, 10, { orderId: 'entry', planId: 'saved-plan' }),
    fill(2, 'sell', 1, 11, { settlement }),
  ] };
  const [uploaded] = reconstructPositions(parseHistory(JSON.stringify(raw))).closed;
  assert.equal(uploaded.netExact, '1');
  assert.equal(uploaded.settlementSource, undefined);
  assert.equal(uploaded.events[0].planId, 'saved-plan');
  assert.equal(uploaded.events[0].orderId, 'entry');
  const native = parseHistory(raw, { allowSettlements: true });
  const [reloaded] = reconstructPositions(parseHistory(JSON.stringify(native), { allowSettlements: true })).closed;
  assert.equal(reloaded.netExact, '4.5');
  assert.equal(reloaded.settlementSource, settlement.source);
});
test('partial exits, adds after partial exit and carry close to exact cash flows', () => {
  const funding = { ...fill(3, 'sell', 1, 10), type: 'funding', amount: '-0.03' };
  const borrow = { ...fill(5, 'sell', 1, 10), type: 'borrow', amount: '0.02' };
  const { closed, open } = build([
    fill(1, 'buy', 3, 10),
    fill(2, 'sell', 1, 12, { fee: '0.01' }),
    funding,
    fill(4, 'buy', 1, 15),
    borrow,
    fill(6, 'sell', 3, 12, { fee: 0.04 }),
  ]);
  assert.deepEqual(open, []);
  assert.equal(closed[0].gross, 3);
  assert.equal(closed[0].netExact, '2.96');
  assert.equal(closed[0].entryQty, 4);
  assert.equal(closed[0].avgEntry, 11.25);
  assert.deepEqual(
    closed[0].events.map((e) => e.action),
    ['新規', '部分決済', '資金調達', '増玉', '借入料', '決済']
  );
});
test('one flip fill is split across two positions and its fee is conserved', () => {
  const { closed } = build([
    fill(1, 'buy', 3, 100),
    fill(2, 'sell', 1, 100),
    fill(3, 'sell', 3, 100, { fee: '0.03' }),
    fill(4, 'buy', 1, 99),
  ]);
  const [short, long] = closed;
  assert.equal(long.net, -0.02);
  assert.equal(short.net, 0.99);
  assert.equal(short.side, 'short');
  assert.equal(short.events[0].quantity, '1');
  assert.equal(short.events[0].fee, '0.01');
  assert.equal(long.events.at(-1).fee, '0.02');
  assert.equal(short.events[0].id, long.events.at(-1).id);
});
test('exact quantities close; subaccount and market limits isolate positions', () => {
  const { open, closed } = build([
    fill(1, 'buy', '0.1', 1),
    fill(2, 'buy', 0.2, 1),
    fill(3, 'sell', 0.3, 2),
    fill(4, 'buy', 0.1, 1, { subaccount: 'B' }),
    fill(4, 'sell', 2, 1, { symbol: 'ETH' }),
  ]);
  assert.equal(closed[0].netExact, '0.3');
  assert.equal(open.length, 2);
});
test('precise decimals and rebates survive reimport and reversal', () => {
  const history = parse([
    fill(1, 'buy', '9007199254740993.000000000000000001', '1.000000000000000002'),
    fill(2, 'sell', '9007199254740993.000000000000000001', '1.000000000000000003', {
      fee: '-0.000000000000000001',
    }),
  ]);
  assert.deepEqual(parseHistory(JSON.stringify(history)), history);
  assert.equal(reconstructPositions(history).closed[0].netExact, '0.009007199254740994');
});
test('numeric JSON literals keep the same execution prices, fees and carry as exact decimal strings', () => {
  const rows = [
    fill(1, 'buy', 1, '100.000000000000000001', { fee: '-0.010000000000000001' }),
    { ...fill(2, 'buy', 1, 100), type: 'funding', amount: '0.100000000000000002' },
    fill(3, 'sell', 1, '110.000000000000000002', { fee: '0.020000000000000001' }),
  ];
  const raw = JSON.stringify({ version: 1, startsFlat: true, events: rows })
    .replace(/"(-?\d+\.\d+)"/g, '$1');
  const history = parseHistory(raw);
  assert.deepEqual(history, parse(rows));
  const [position] = reconstructPositions(history).closed;
  assert.equal(position.costExact, '0.110000000000000002');
  assert.equal(position.netExact, '9.889999999999999999');
});
test('impossible local dates cannot shift fills past a plan save time, even with a UTC offset', () => {
  for (const time of ['2026-02-30T00:00:00Z', '2026-02-29T10:00+09:00', '2026-04-31T23:30:00-05:00',
    '2026-12-01T24:00:00.000001Z'])
    assert.throws(() => parse([fill(1, 'buy', 1, 100, { time })]), /time/);
  const time = '2024-02-29T23:30:00-05:00';
  assert.equal(parse([fill(1, 'buy', 1, 100, { time })]).events[0].time, Date.UTC(2024, 2, 1, 4, 30));
});
test('malformed or unassignable source rows are rejected', () => {
  const first = fill(1, 'buy', 1, 100);
  for (const bad of [
    { ...first, time: base / 1000 },
    { ...first, fee: null },
    { ...first, fee: '1e-19' },
    { ...first, price: -2 },
    { ...first, quantity: 0 },
    { ...first, fee: Infinity },
  ])
    assert.throws(() => parse([bad]));
  assert.throws(() => parse([first, first]), /重複/);
  assert.throws(() => parseHistory({ version: 1, events: [first] }), /startsFlat/);
  assert.throws(() => build([{ ...first, type: 'borrow', amount: 1 }]), /費用/);
});
test('stable input order within a timestamp is preserved, independent of ID ordering', () => {
  const { closed } = build([fill(8, 'buy', 1, 10, { time: base }), fill(7, 'sell', 1, 15, { time: base })]);
  assert.equal(closed[0].side, 'long');
  assert.equal(closed[0].net, 5);
});
test('newest-first ISO fills retain submillisecond order and identifiers after import and reload', () => {
  const rows = [
    fill(1, 'sell', 1, 110, { time: '2026-12-08T01:02:03.123900Z', orderId: 'exit' }),
    fill(9, 'buy', 0.5, 100, { time: '2026-12-08T10:02:03.123100+09:00', orderId: 'split', planId: 'p' }),
    fill(5, 'buy', 0.5, 100, { time: '2026-12-08T01:02:03.1231Z', orderId: 'split', planId: 'p' }),
  ];
  const raw = JSON.stringify({ version: 1, startsFlat: true, events: rows });
  const history = parseHistory(raw);
  assert.deepEqual(history.events.map(e => [e.id, e.orderId, e.planId]), [
    ['9', 'split', 'p'], ['5', 'split', 'p'], ['1', 'exit', undefined],
  ]);
  assert.deepEqual(parseHistory(raw), history);
  assert.deepEqual(parseHistory(JSON.stringify(history)), history);
  const { closed, open } = reconstructPositions(history);
  assert.deepEqual(open, []);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].side, 'long');
  assert.equal(closed[0].netExact, '10');
});
test('exact milliseconds sort before their ISO fractional tails and preserve ties across formats', () => {
  const rows = ['2026-12-01T00:00:00.000010001Z', '2026-12-01T00:00:00.0000Z',
    '2026-12-01T00:00:00.000009Z', base, '2026-12-01T00:00:00.000010Z',
    '2026-12-01T00:00:00.000009876543Z'];
  const history = parse(rows.map((time, i) => fill(i, 'buy', 1, 10, { time })));
  assert.deepEqual(history.events.map(e => e.id), ['1', '3', '2', '5', '4', '0']);
  assert.ok(history.events.every(e => e.time === base));
});
test('a fractional close stays after the exact candle boundary through merge and storage', () => {
  const history = parse([
    fill(1, 'buy', 1, 10, { time: base - 1 }),
    fill(2, 'sell', 2, '11.004999999999999999', { time: '2026-12-01T09:00:00.000000001+09:00' }),
  ]);
  const reloaded = parseHistory(JSON.stringify(parseHistory(history)));
  assert.equal(reloaded.events[1].subMs, '000001');
  const { closed, open } = reconstructPositions(reloaded);
  assert.equal(closedBy(closed[0], base), false);
  assert.equal(closedBy(closed[0], base + 1), true);
  assert.equal(open[0].openedAfterMs, true);
  assert.equal(closed[0].grossExact, '1.004999999999999999');
  assert.equal(summarizePositions(closed, { exact: true }).total, closed[0].grossExact);
  for (const subMs of ['000', -1, '1.2', '1e3']) {
    assert.throws(() => parse([fill(1, 'buy', 1, 1, { subMs })]), /subMs/);
  }
});
test('spot comparison uses a closed candle plus twelve contiguous predecessors for volume', () => {
  const bars = Array.from({ length: 14 }, (_, i) => ({
    time: base + i * 300000,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    volume: i === 12 ? 40 : 10,
  }));
  const p = { openedAt: base + 13 * 300000 + 1, symbol: 'SOL-USD' };
  assert.deepEqual(spotContext(bars)(p), { time: bars[12].time, move: 1, rangePct: 3, volumeRatio: 4 });
  assert.equal(spotContext(bars)({ ...p, symbol: 'ETH' }), null);
  assert.equal(spotContext(bars.slice(1))(p).volumeRatio, null);
  assert.equal(spotContext(bars.slice(0, 12))(p), null);
});
test('synthetic demo reconstructs in three round trips; empty groups have no average', () => {
  const { closed, open } = reconstructPositions(parseHistory(demoHistory(base, 'bulk')));
  assert.equal(closed.length, 3);
  assert.deepEqual(open, []);
  assert.ok(closed[0].closedAt > closed[1].closedAt);
  assert.equal(summarizePositions([]).average, null);
});
test('prior win/loss excludes overlapping positions, other accounts and ambiguous equal timestamps', () => {
  const p = (id, openedAt, closedAt, net, account = 'A') => ({
    id,
    openedAt,
    closedAt,
    net,
    account,
    venue: 'bulk',
  });
  const records = [
    p('first', 1, 5, -1),
    p('overlap', 3, 9, 0),
    p('equal', 5, 12, 10),
    p('second', 6, 12, -2),
    p('outside', 5, 5.5, 10, 'B'),
    p('tiedLast', 13, 14, 8),
    p('after', 15, 18, 12),
  ];
  const outcomes = previousOutcomes(records);
  assert.deepEqual(
    [...records.map((e) => outcomes.get(e.id))],
    ['unknown', 'unknown', 'unknown', 'loss', 'unknown', 'unknown', 'win']
  );
});

test('prior settlements follow account-wide close order across overlapping markets', () => {
  const a = { venue: 'bulk', account: 'alice', symbol: 'SOL', id: 'a', openedAt: 1, closedAt: 8 };
  const b = { ...a, symbol: 'BTC', id: 'b', openedAt: 2, closedAt: 6 };
  const c = { ...a, symbol: 'ETH', id: 'c', openedAt: 3, closedAt: 12 };
  const entry = { ...a, id: 'new', openedAt: 10, closedAt: 15 };
  const outside = { ...a, closedAt: 9 };
  const records = [
    entry, c, b, a, { ...a, id: 'open', closedAt: null },
    { ...outside, id: 'wallet', account: 'bob' },
    { ...outside, id: 'sub', subaccount: 'other' },
    { ...outside, id: 'exchange', venue: 'pacifica' },
  ];
  const windows = previousSettlements(records, 2);
  assert.deepEqual(windows.get(entry.id), { prior: [a, b], reason: null });
  assert.deepEqual(windows.get(a.id), { prior: [], reason: 'short' });
  assert.deepEqual(previousSettlements(records, 3).get(entry.id), { prior: [a, b], reason: 'short' });
  assert.equal(records[0], entry);
  for (const depth of [0, -1, 1.5, Infinity]) assert.throws(() => previousSettlements(records, depth), RangeError);
});

test('a tie across the depth boundary stops history without hiding more recent unique closes', () => {
  const a = { venue: 'bulk', account: 'alice', id: 'a', openedAt: 1, closedAt: 3 };
  const b = { ...a, id: 'b' };
  const c = { ...a, id: 'c', openedAt: 4, closedAt: 5 };
  const d = { ...a, id: 'd', openedAt: 6, closedAt: 7 };
  const e = { ...a, id: 'e', openedAt: 8, closedAt: 9 };
  const windows = previousSettlements([e, a, c, d, b], 2);
  assert.deepEqual(windows.get(c.id), { prior: [], reason: 'tie' });
  assert.deepEqual(windows.get(d.id), { prior: [c], reason: 'tie' });
  assert.deepEqual(windows.get(e.id), { prior: [d, c], reason: null });
});

test('submillisecond entry and close order excludes later settlements in the same millisecond', () => {
  const eth = { symbol: 'ETH' };
  const { closed } = build([
    fill(1, 'buy', 1, 10, { time: base - 1 }),
    fill(2, 'buy', 1, 10, { ...eth, time: base - 2 }),
    fill(3, 'sell', 1, 11, { time: '2026-12-01T00:00:00.000010Z' }),
    fill(4, 'sell', 1, 9, { ...eth, time: '2026-12-01T00:00:00.000010001Z' }),
    fill(5, 'buy', 1, 10, { time: '2026-12-01T00:00:00.0000100001Z' }),
    fill(6, 'sell', 1, 12),
    fill(7, 'buy', 1, 10, { ...eth, time: '2026-12-01T00:00:00.000010002Z' }),
    fill(8, 'sell', 1, 12, eth),
  ]);
  const [later, earlier, loss, win] = closed;
  const windows = previousSettlements(closed, 2);
  assert.deepEqual(windows.get(earlier.id), { prior: [win], reason: 'short' });
  assert.deepEqual(windows.get(later.id), { prior: [loss, win], reason: null });
  const outcomes = previousOutcomes(closed);
  assert.equal(outcomes.get(earlier.id), 'win');
  assert.equal(outcomes.get(later.id), 'loss');
});

test('a reversal coincides with settlement, and the wait expires at its exact fractional boundary', () => {
  const { closed, open } = build([
    fill(1, 'buy', 1, 10, { time: base - 1 }),
    fill(2, 'sell', 2, 9, { time: base, subMs: '000001' }),
  ]);
  const [previous] = closed;
  assert.deepEqual(previousSettlements([...closed, ...open], 2).get(open[0].id), { prior: [], reason: 'tie' });
  const current = subMs => ({ openedAt: base + 60_000, events: [{ subMs }] });
  assert.equal(withinSettlementWait(current(''), previous, 1), true);
  assert.equal(withinSettlementWait(current('000001'), previous, 1), false);
  assert.equal(withinSettlementWait(current('00000101'), previous, 1), false);
});

test('bundled pre-entry plan explicitly matches just two entries; scenarios reproduce', () => {
  const market = demoMarket('pacifica');
  const plan = demoOrderPlan('pacifica');
  const { closed } = reconstructPositions(parseHistory(demoHistory(market.until, 'pacifica', market.perp)));
  const linked = closed.filter((p) => p.events.some((e) => e.planId === plan.id));
  assert.equal(linked.length, 1);
  const entries = linked[0].events.filter((e) => e.planId === plan.id);
  assert.deepEqual(
    entries.map((e) => e.action),
    ['新規', '増玉']
  );
  assert.ok(entries.every((e) => plan.time < e.time));
  const expected = scenario(plan);
  for (const field of ['takeProfit', 'stopLoss'])
    assert.ok(Math.abs(plan.exits[field] - expected[field]) < 1e-10);
});
test('review candle join selects the revision known at each entry', () => {
  const bar = { time: base, availableAt: base + 300_000, open: 10, high: 12, low: 10, close: 11, volume: 20 };
  const context = spotContext([bar, { ...bar, high: 16, availableAt: base + 330_000 }]);
  assert.equal(context({ symbol: 'SOL', openedAt: base + 320_000 }).rangePct, 20);
  assert.equal(context({ symbol: 'SOL', openedAt: base + 340_000 }).rangePct, 60);
});
