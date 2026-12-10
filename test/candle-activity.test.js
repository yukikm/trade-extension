import test from 'node:test';
import assert from 'node:assert/strict';
import { candleActivity, clickSummary, indexClickHistory, keyedClickHistory } from '../extension/click-history.js';
import { parseHistory } from '../extension/review.js';

const start = Date.UTC(2026, 11, 1);
const end = start + 300_000;
const event = (id, time, side = 'buy', price = '100', quantity = '1') => ({
  id, time, type: 'fill', venue: 'bulk', account: 'private-owner', orderId: 'private-order',
  symbol: 'SOL-USD', side, price, quantity, fee: '0.05',
});
const market = (...events) => indexClickHistory(parseHistory({ version: 1, startsFlat: true, events })).get('bulk/SOL');
const inspect = rows => candleActivity(rows, start, end, end);

test('a candle includes the first millisecond and excludes future closes, costs and personal identifiers', () => {
  const rows = market(event('private-entry', start), { ...event('private-add', end - 1), subMs: '9999' },
    event('private-exit', end, 'sell', '180', '2'));
  const matchKey = 'f'.repeat(64);
  rows[0].matchKey = matchKey;
  const result = inspect(rows);
  assert.deepEqual(result, {
    count: 2, closes: 0, net: null, items: [
      { time: start, action: '新規', side: 'long', price: 100, quantity: 1, matchKey },
      { time: end - 1, action: '増玉', side: 'long', price: 100, quantity: 1, matchKey },
    ],
  });
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(inspect(market(event('open', start - 1))), { count: 0, closes: 0, net: null, items: [] });
  assert.equal(candleActivity(rows, start, end, end - 1), null);
  assert.equal(candleActivity(rows, end, start, end), null);
});

test('a reversal shows both legs in ledger order and only completed position P&L', () => {
  const rows = market(event('open', start - 1, 'buy', '100', '2'),
    event('trim', start, 'sell', '105'), event('flip', start, 'sell', '103', '2'),
    event('cover', start, 'buy', '101'), event('last', start, 'sell'));
  rows[0].matchKey = 'latest';
  rows[1].matchKey = 'first';
  const result = inspect(rows);
  assert.deepEqual(result.items.map(f => [f.action, f.side, f.matchKey]), [
    ['部分決済', 'long', 'first'], ['決済', 'long', 'first'], ['新規', 'short', 'latest'],
    ['決済', 'short', 'latest'], ['新規', 'short', undefined],
  ]);
  assert.equal(result.count, 5);
  assert.equal(result.closes, 2);
  assert.equal(result.net, 9.8);
});

test('unavailable, ambiguous and old history are distinct from an empty interval', () => {
  assert.equal(inspect(undefined), null);
  assert.equal(inspect(market(event('one', start), { ...event('two', start), account: 'other' })), null);
  assert.equal(inspect([{ fills: [{ time: start, price: 4, quantity: 1 }] }]), null);
});

test('the preview limit never truncates totals or lets later rows replace earlier ones', () => {
  const events = Array.from({ length: 20 }, (_, i) => event('trade-' + i, start + i, i % 2 ? 'sell' : 'buy'));
  const result = inspect(market(...events));
  assert.equal(result.count, 20);
  assert.equal(result.closes, 10);
  assert.equal(result.net, -1);
  assert.equal(result.items.length, 12);
  assert.equal(result.items.at(-1).time, start + 11);
});

test('round only after summing the exact ledger and agree with the journal at a half cent', () => {
  const rows = market(event('entry', start), event('exit', start + 1, 'sell', '101.104999999999999999'));
  rows[0].matchKey = 'linked';
  const activity = inspect(rows);
  assert.equal(activity.netLabel, '+$1.00');
  assert.equal(activity.items.at(-1).netLabel, '+$1.00');
  assert.equal(clickSummary(rows, {}, end).netLabel, activity.netLabel);
});

test('without a price column, a fill or order ID still requires its own quantity before linking', async () => {
  const events = [
    event('open', start, 'buy', '100', '0.1'),
    event('add', start + 1, 'buy', '100', '0.2'),
    { ...event('other', start + 2, 'buy', '100', '0.7'), orderId: 'other-order' },
    { ...event('exit', start + 3, 'sell'), orderId: 'exit-order' },
  ];
  const rows = (await keyedClickHistory(parseHistory({ version: 1, startsFlat: true, events }))).get('bulk/SOL');
  const key = inspect(rows).items.at(-1).matchKey;
  assert.ok(key);
  for (const [idKind, id, quantity] of [
    ['fill', 'open', 0.1], ['fill', 'add', 0.2], ['order', 'private-order', 0.3], ['order', 'other-order', 0.7],
  ]) {
    assert.equal(clickSummary(rows, { idKind, id, quantity }, end).matchKey, key);
    assert.equal(clickSummary(rows, { idKind, id, quantity: 1 }, end).matchKey, undefined);
  }
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'exit', quantity: 1 }, end).matchKey, key);
});

test('a reversal ID cannot create a history link even when each candle leg has an exact target', async () => {
  const events = [event('open', start), event('reverse', start + 1, 'sell', '102', '2'), event('cover', start + 2)];
  const rows = (await keyedClickHistory(parseHistory({ version: 1, startsFlat: true, events }))).get('bulk/SOL');
  const keys = [...new Set(inspect(rows).items.map(item => item.matchKey))];
  assert.equal(keys.length, 2);
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'reverse', quantity: 1 }, end).matchKey, undefined);
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'open', quantity: 1 }, end).matchKey, keys[0]);
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'cover', quantity: 1 }, end).matchKey, keys[1]);
});

test('an order row can match its own weighted fill price, never a different price or timestamp', () => {
  const rows = market(event('open', start, 'buy', '100', '0.1'), event('add', start + 1, 'buy', '103', '0.2'),
    { ...event('other', start + 2, 'buy', '107', '0.7'), orderId: 'other-order' },
    { ...event('exit', start + 3, 'sell'), orderId: 'exit-order' });
  const evidence = { idKind: 'order', id: 'private-order', quantity: 0.3, price: 102 };
  const match = extra => clickSummary(rows, { ...evidence, ...extra }, end).matched;
  assert.equal(match({}).simple, false);
  assert.equal(match({ quantity: null }).simple, false);
  assert.equal(match({ quantity: null, price: 101 }), undefined);
  assert.equal(match({ price: 100 }), undefined);
  assert.equal(match({ price: 103 }), undefined);
  assert.equal(match({ time: start + 2 }), undefined);
  assert.equal(match({ price: 103, quantity: 0.2, time: start + 1 }).simple, false);
  assert.equal(match({ price: 103, quantity: 0.2, time: start }), undefined);
});

test('rounded executions and net P&L cannot supply contradictory evidence for a detail link', () => {
  const rows = market(event('open', start, 'buy', '100.000000000000000001'),
    event('exit', start + 1, 'sell', '101'));
  const evidence = { idKind: 'fill', id: 'open' };
  assert.ok(clickSummary(rows, evidence, end).matched);
  for (const other of [{ price: 100 }, { pnl: 0.9 }])
    assert.equal(clickSummary(rows, { ...evidence, ...other }, end).matched, undefined);
});

test('an exact key never validates rounded position totals, even without a native ID', async () => {
  const size = '1.000000000000000001';
  const events = [event('open', start, 'buy', '100.000000000000000001', size),
    event('exit', start + 1, 'sell', '101.000000000000000001', size)];
  const rows = (await keyedClickHistory(parseHistory({ version: 1, startsFlat: true, events }))).get('bulk/SOL');
  const evidence = { idKind: 'fill', id: 'open' };
  assert.ok(clickSummary(rows, evidence, end).matchKey);
  for (const query of [
    { time: start, side: 'long', entry: 100, exit: 101, quantity: 1 },
    { ...evidence, entry: 100 }, { ...evidence, exit: 101 }, { ...evidence, quantity: 1 },
  ]) assert.equal(clickSummary(rows, query, end).matched, undefined);
  const exactPrices = market(event('open', start, 'buy', '100', size), event('exit', start + 1, 'sell', '101', size));
  const prices = { time: start, side: 'long', entry: 100, exit: 101 };
  assert.ok(clickSummary(exactPrices, prices, end).matched);
  assert.equal(clickSummary(exactPrices, { ...prices, quantity: 1 }, end).matched, undefined);
});

test('weighted position prices agree across split entries and partial closes, and legacy rows still render', () => {
  const rows = market(event('open', start, 'buy', '100', '0.1'), event('add', start + 1, 'buy', '103', '0.2'),
    event('trim', start + 2, 'sell', '107', '0.2'), event('close', start + 3, 'sell', '104', '0.1'));
  const evidence = { time: start, side: 'long', entry: 102, exit: 106, quantity: 0.3 };
  const summary = clickSummary(rows, evidence, end);
  assert.equal(summary.matched.simple, false);
  assert.equal(clickSummary(rows, { ...evidence, exit: 107 }, end).matched, undefined);
  for (const fill of rows[0].fills) {
    delete fill.action;
    delete fill.positionSide;
    fill.price = Number(fill.price);
    fill.quantity = Number(fill.quantity);
  }
  assert.deepEqual(clickSummary(rows, evidence, end), summary);
  assert.equal(inspect(rows), null);
});

test('legacy empty GMTrade USD legs are unknown until the history index refreshes', () => {
  assert.equal(candleActivity([{candleOnly:true, fills:[], tradeNet:'1', openedAt:start, closedAt:end-1}],start,end,end),null);
});
