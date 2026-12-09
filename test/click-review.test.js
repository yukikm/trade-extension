import test from 'node:test';
import assert from 'node:assert/strict';
import { clickSummary, keyedClickHistory, resolveClickPosition } from '../extension/click-history.js';
import { takeClickReview } from '../extension/click-review.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';

const openedAt = Date.UTC(2025, 3, 8);
const closedAt = openedAt + 123_000;
const common = { venue: 'bulk', symbol: 'SOL-USD', account: 'wallet-one', subaccount: 'sub' };
const entry = { ...common, type: 'fill', id: 'enter', orderId: 'order-A', time: openedAt,
  side: 'buy', price: '100', quantity: '2', fee: '0.10' };
const add = { ...entry, id: 'add', time: openedAt + 1 };
const cost = { ...common, type: 'funding', id: 'fund', time: openedAt + 2, amount: '-0.035' };
const exit = { ...entry, id: 'close', orderId: 'order-B', time: closedAt, side: 'sell', price: '105', quantity: '4' };
const events = [entry, add, cost, exit];
const history = (rows = events) => parseHistory({ version: 1, startsFlat: true, events: rows });
const evidence = { id: add.id, idKind: 'fill' };

async function target(file = history()) {
  const index = await keyedClickHistory(file);
  const rows = index.get('bulk/SOL');
  const { matchKey, matched } = clickSummary(rows, evidence);
  assert.match(matchKey, /^[a-f0-9]{64}$/);
  assert.equal(matched.simple, false);
  assert.equal(rows[0].matchKey, matchKey);
  assert.equal(clickSummary(rows, {}).matchKey, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /wallet-one|"sub"/);
  return { venue: 'bulk', symbol: 'SOL', openedAt, closedAt, matchKey };
}

test('a stable match key verifies exact split fills even after an unrelated import or reload', async () => {
  const record = await target();
  const other = events.map(e => ({ ...e, account: 'wallet-two', symbol: 'BTC-USD' }));
  const file = history([...other, ...events]);
  assert.deepEqual(await target(file), record);
  const p = await resolveClickPosition(file, record);
  assert.equal(p.account, 'wallet-one');
  assert.equal(p.subaccount, 'sub');
  assert.equal(p.symbol, 'SOL-USD');
  assert.deepEqual(p.events.map(e => e.id), ['enter', 'add', 'fund', 'close']);
  assert.equal(await resolveClickPosition(file, record, closedAt - 1), null);
  for (const change of [{ venue: 'phoenix' }, { symbol: 'BTC' }, { openedAt: openedAt + 1 }, { closedAt: closedAt - 1 }])
    assert.equal(await resolveClickPosition(file, { ...record, ...change }), null);
});

test('a used key never selects a matching-looking position on a different account or revised ledger', async () => {
  const record = await target();
  const other = events.map(e => ({ ...e, account: 'wallet-two' }));
  for (const rows of [
    [], other, [...events, ...other], events.map(e => ({ ...e, subaccount: 'different' })),
    [entry, add, { ...cost, amount: '-0.035000000000000001' }, exit],
    [entry, { ...add, price: '100.000000000000000001' }, cost, exit],
    [entry, add, cost, { ...exit, subMs: '123' }],
    [{ ...entry, id: 'other' }, add, cost, exit],
    [entry, add, cost],
  ]) assert.equal(await resolveClickPosition(history(rows), record), null);
  assert.equal(await resolveClickPosition({ ...history(), mode: 'demo' }, record), null);
});

test('receipt consumption is exclusive, bound to venue and symbol, and fails closed on expiry or a missing history', async () => {
  const token = crypto.randomUUID();
  const key = 'perp-atlas/review-view/' + token;
  const record = { ...await target(), until: Date.now() + 60_000 };
  const session = new Map([[key, record]]);
  // Node 22 lacks navigator.locks. Serialize calls per key like Web Locks.
  const queues = new Map();
  const locks = { request(name, ...args) {
    const next = (queues.get(name) ?? Promise.resolve()).then(args.at(-1));
    queues.set(name, next.catch(() => {}));
    return next;
  } };
  const storage = {
    get: async key => ({ [key]: session.get(key) }),
    remove: async key => session.delete(key),
  };
  const take = (venue = 'bulk', symbol = 'SOL', readHistory = history) =>
    takeClickReview(token, venue, symbol, { locks, storage, readHistory });
  const results = (await Promise.all([take(), take()])).filter(Boolean);
  assert.equal(results.length, 1);
  assert.equal(results[0].group, JSON.stringify(['bulk', 'wallet-one', 'sub']));
  assert.equal(results[0].positionId, reconstructPositions(history()).closed[0].id);
  assert.equal(results[0].asset, 'SOL-USD');
  assert.equal(session.size, 0);
  for (const [venue, symbol, read] of [['pacifica', 'SOL'], ['bulk', 'BTC'], ['bulk', 'SOL', () => history([])]]) {
    session.set(key, record);
    assert.equal(await take(venue, symbol, read), null);
    assert.equal(session.size, 0);
  }
  session.set(key, { ...record, until: Date.now() });
  assert.equal(await take(), null);
  assert.equal(session.size, 0);
});
