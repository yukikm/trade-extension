import test from 'node:test';
import assert from 'node:assert/strict';
import { clickHistory, clickSummary, indexClickHistory } from '../extension/click-history.js';
import { demoHistory, parseHistory } from '../extension/review.js';

const openedAt = Date.UTC(2026, 9, 12);
const closedAt = openedAt + 900_000;
const now = closedAt + 10_000;
const common = { venue: 'bulk', symbol: 'SOL-USD', account: 'fixture-wallet' };
const entry = { ...common, type: 'fill', id: 'open-1', orderId: 'order-A', time: openedAt,
  side: 'buy', price: '100', quantity: '2', fee: '0.10' };
const exit = { ...entry, id: 'close-1', orderId: 'order-B', time: closedAt, side: 'sell', price: '105' };
const summary = { count: 1, wins: 1, net: 9.8, netLabel: '+$9.80' };
const matched = { side: 'long', entry: 100, exit: 105, quantity: 2, net: 9.8, openedAt, closedAt, simple: true };
function index(events) {
  return indexClickHistory(parseHistory({ version: 1, startsFlat: true, events }));
}
const market = (events = [entry, exit]) => index(events).get('bulk/SOL');

test('only a verified position contributes details, with no IDs, account, source events or plan data', () => {
  const rows = market([{ ...entry, planId: 'my-plan' }, exit]);
  assert.equal(JSON.stringify(rows).includes('fixture-wallet'), false);
  assert.equal(JSON.stringify(rows).includes('my-plan'), false);
  assert.deepEqual(clickSummary(rows, {}, now), summary);
  for (const evidence of [
    { idKind: 'fill', id: 'open-1' }, { idKind: 'order', id: 'order-B' }, { idKind: 'fill', id: 'close-1', time: closedAt, side: 'long', pnl: 9.8 },
    { time: openedAt, side: 'long', entry: 100, quantity: 2, exit: null },
    { time: closedAt, side: 'long', entry: 100, exit: 105 },
    { time: closedAt, side: 'long', price: 105, quantity: 2 },
  ]) assert.deepEqual(clickSummary(rows, evidence, now), { ...summary, matched });
});

test('order and fill IDs cannot match across namespaces, even with corroborating evidence', () => {
  const original = { ...entry, id: '123', orderId: '999' };
  const rows = market([original, exit]);
  const corroboration = { time: openedAt, side: 'long', quantity: 2, price: 100 };
  for (const evidence of [
    { idKind: 'order', id: '123' }, { idKind: 'fill', id: '999' }, { id: '123' },
    { idKind: 'unknown', id: '123' }, { idKind: 'order', id: null },
  ]) assert.deepEqual(clickSummary(rows, { ...corroboration, ...evidence }, now), summary);
  const both = market([original, exit,
    { ...entry, id: '125', orderId: '123', time: closedAt + 1 },
    { ...exit, id: '126', orderId: '124', time: closedAt + 2 },
  ]);
  assert.equal(clickSummary(both, { id: '123', idKind: 'fill' }, now).matched.openedAt, openedAt);
  assert.equal(clickSummary(both, { id: '123', idKind: 'order' }, now).matched.openedAt, closedAt + 1);
});

test('weak or contradictory row evidence never falls back to a guessed trade', () => {
  const rows = market();
  for (const evidence of [
    { idKind: 'order', id: 'ORDER-A' }, { idKind: 'order', id: 'order' }, { idKind: 'fill', id: '' }, { idKind: 'fill', id: 1 }, { time: openedAt },
    { time: openedAt, side: 'long', entry: 100 }, { time: openedAt, entry: 100, exit: 105 },
    { time: openedAt, side: 'long', entry: 100, price: 100 },
    { idKind: 'order', id: 'order-B', price: 100 }, { idKind: 'order', id: 'order-A', price: 100, quantity: 3 },
    { time: openedAt + 1, side: 'long', entry: 100, quantity: 2 },
    { idKind: 'fill', id: 'unknown', time: openedAt, side: 'long', entry: 100, quantity: 2 },
    { idKind: 'order', id: 'order-B', time: openedAt }, { idKind: 'order', id: 'order-A', time: String(openedAt) },
    ...[{ side: 'short' }, { entry: 101 }, { exit: 106 }, { quantity: 1 }, { pnl: 10 },
      { pnl: NaN }].map(other => ({ idKind: 'fill', id: 'open-1', ...other })),
  ]) assert.deepEqual(clickSummary(rows, evidence, now), summary);
});

test('venue and contract identity are exact, demo and non-extension contexts stay empty', async () => {
  const contracts = index([entry, exit,
    ...[entry, exit].map(e => ({ ...e, venue: 'pacifica', symbol: 'SOL' })),
    ...[entry, exit].map(e => ({ ...e, venue: 'gmtrade', symbol: 'BTC-USD' })),
    ...[entry, exit].map(e => ({ ...e, symbol: 'SOL-USDT' })),
    ...[entry, exit].map(e => ({ ...e, symbol: 'XSOL-USD' })),
  ]);
  assert.deepEqual([...contracts.keys()].sort(), ['bulk/SOL', 'bulk/XSOL', 'gmtrade/BTC', 'pacifica/SOL']);
  assert.deepEqual(clickSummary(contracts.get('bulk/SOL'), {}, now), summary);
  assert.equal(clickSummary(contracts.get('phoenix/SOL'), {}, now), null);
  assert.equal(indexClickHistory(parseHistory(demoHistory(now))).size, 0);
  assert.equal(indexClickHistory({ mode: 'demo', events: [entry, exit] }).size, 0);
  assert.equal(await clickHistory('bulk', 'SOL', { idKind: 'fill', id: 'open-1' }), null);
});

test('different accounts, subaccounts and alias imports suppress that market even for a unique ID', () => {
  for (const scope of [{ account: 'second' }, { subaccount: '1' }, { symbol: 'SOL' }]) {
    const rows = market([entry, exit, { ...entry, ...scope, id: 'unrelated', time: closedAt + 1 }]);
    assert.equal(clickSummary(rows, { idKind: 'order', id: 'order-B' }, now), null);
  }
});

test('costs use the journal, and a partial or added position cannot be replayed as a single fill', () => {
  const funding = { ...common, id: 'funding-1', type: 'funding', amount: '0.11', time: openedAt + 1 };
  const rows = market([entry, funding, { ...entry, time: openedAt + 2, id: 'add' }, { ...exit, quantity: '4' }]);
  const result = clickSummary(rows, { idKind: 'order', id: 'order-A' }, now);
  assert.deepEqual(result, { count: 1, wins: 1, net: 19.59, netLabel: '+$19.59', matched: {
    ...matched, quantity: 4, net: 19.59, simple: false,
  } });
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'funding-1' }, now).matched, undefined);
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'add', price: 100, quantity: 2 }, now).matched.simple, false);
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'add', price: 100, quantity: 4 }, now).matched, undefined);
  assert.equal(clickSummary(market([entry, funding, exit]), { idKind: 'fill', id: 'close-1' }, now).matched.simple, true);
});

test('open, future and sub-millisecond boundaries cannot create premature or rounded matches', () => {
  assert.equal(clickSummary(market([entry]), { idKind: 'fill', id: 'open-1' }, now), null);
  const rows = market([{ ...entry, subMs: '1' }, { ...exit, subMs: '001' }]);
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'close-1' }, closedAt - 1), null);
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'close-1' }, closedAt), null);
  assert.deepEqual(clickSummary(rows, { idKind: 'fill', id: 'close-1' }, now).matched,
    { ...matched, openedAfterMs: true, closedAfterMs: true });
  assert.deepEqual(clickSummary(rows, { time: closedAt, side: 'long', entry: 100, exit: 105 }, now), summary);
});

test('reversals, reused IDs and simultaneous open legs remain ambiguous', () => {
  const reversed = market([entry, { ...exit, quantity: '3' }]);
  assert.equal(clickSummary(reversed, { idKind: 'fill', id: 'close-1' }, now).matched, undefined);
  const rows = market([entry, exit, { ...entry, id: 'open-2', time: closedAt }]);
  assert.deepEqual(clickSummary(rows, { idKind: 'order', id: 'order-A' }, now), summary);
  assert.deepEqual(clickSummary(rows, { time: closedAt, side: 'long', entry: 100, exit: 105 }, now), summary);
  assert.deepEqual(clickSummary(rows, { idKind: 'fill', id: 'open-1' }, now), { ...summary, matched });
});

test('aggregate the latest 100 exact closes, checking ID uniqueness against the full history', () => {
  const events = [];
  for (let i = 0; i <= 100; i++) {
    events.push({ ...entry, time: openedAt + 2 * i, id: 'e' + i, orderId: i % 100 ? 'A' + i : 'reused' },
      { ...exit, time: openedAt + 2 * i + 1, id: 'x' + i, orderId: 'B' + i, price: i === 0 ? '99' : '100.15' });
  }
  const rows = market(events);
  assert.deepEqual(clickSummary(rows, { idKind: 'order', id: 'reused' }, now), { count: 100, wins: 100, net: 10, netLabel: '+$10.00' });
  assert.equal(clickSummary(rows, { idKind: 'fill', id: 'e0' }, now).matched.net, -2.2);
  const tab = clickSummary(rows, {}, now, { recent:true, symbol:'SOL' });
  assert.equal(tab.count, 100);
  assert.equal(tab.trends.stats.total.count, 50);
  assert.equal(tab.trends.points.length, 50);
  assert.deepEqual(tab.trends.points.at(-1), { time:openedAt + 103, side:'long', asset:'SOL', action:'close' });
  assert.equal(clickSummary(rows, {}, now, { symbol:'SOL' }).trends, undefined);
});

test('the history tab can review execution patterns when account P&L is unsettled', () => {
  const rows = [{ ...market()[0], net:null, tradeNet:'1.2' }];
  const tab = clickSummary(rows, {}, now, { recent:true, symbol:'SOL' });
  assert.equal(tab.count, 0);
  assert.equal(tab.trends.stats.basis, 'tradeNet');
  assert.equal(tab.trends.stats.total.wins, 1);
  assert.equal(clickSummary(rows, {}, now), null);
});

test('reviews resolve the specific fill and recheck the selected imported close', () => {
  const rows = market();
  const key = 'c'.repeat(64);
  rows[0].matchKey = key;
  const review = (evidence, options) => clickSummary(rows, evidence, now, { review:true, ...options });
  assert.equal(review({idKind:'fill', id:'open-1'}).fillTime, openedAt);
  assert.equal(review({idKind:'order', id:'order-B'}).fillTime, closedAt);
  assert.deepEqual(review({}, {recent:true}).recent, [
    {matchKey:key, side:'long', closedAt, net:9.8, netLabel:'+$9.80'},
  ]);
  assert.equal(review({}, {selected:key}).fillTime, closedAt);
  assert.equal(review({}, {selected:'d'.repeat(64)}).matched, undefined);
  const add = {...entry, id:'add', time:openedAt + 100};
  const multi = market([entry, add, {...exit, quantity:'4'}]);
  assert.equal(clickSummary(multi, {idKind:'order', id:'order-A'}, now, {review:true}).fillTime, null);
});
