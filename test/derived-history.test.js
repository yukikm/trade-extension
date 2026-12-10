import test from 'node:test';
import assert from 'node:assert/strict';
import { recordRevision } from '../extension/journal-versions.js';
import { prepareDerived } from '../extension/derived-history.js';

const day = Date.UTC(2026, 11, 9), followingDay = day + 86_400_000;
const leg = (id, time, action, price, quantity) => ({ id, time, type: 'fill', venue: 'pacifica',
  symbol: 'SOL', account: 'primary', subaccount: null, side: action, price, quantity, fee: '1', importSource: 'exchange' });
const opening = leg('open', day, 'buy', '100', '2');
const partial = leg('trim', day + 60000, 'sell', '110', '1');
const close = leg('close', followingDay, 'sell', '120', '1');
const independent = { ...opening, account: 'other', symbol: 'ETH' };
const before = { events: [opening, partial, independent, close] };
const fee = { ...opening, type: 'funding', id: 'fee', time: followingDay - 1, amount: '0.75' };

test('a partial-fill correction and late funding change only the affected position and posting day', async () => {
  const next = { events: [opening, { ...partial, price: '115' }, independent, fee, close] };
  const baseline = await prepareDerived(null, before, { rebuild: true });
  const initialDays = baseline.puts.filter(r => r.key[0] === 'scope' && r.key[1][1] === 'primary' && r.key[2] === 'day');
  assert.deepEqual(initialDays.map(r => r.value.amount), ['8', '19']);
  const diff = await prepareDerived(before, next);
  assert.equal(diff.puts.filter(r => r.key[0] === 'scope' && r.key[1][1] === 'other').length, 0);
  assert.deepEqual(diff.puts.filter(r => r.key[2] === 'day').map(r => r.value), [
    { day: '2026-12-09', complete: true, amount: '12.25' },
  ]);
  assert.equal(diff.puts.find(r => r.key[2] === 'position').value.netExact, '31.25');
  assert.deepEqual(diff.puts.filter(r => r.key[0] === 'click').map(r => r.key), [['click', 'pacifica/SOL']]);
  assert.deepEqual(await prepareDerived(next, structuredClone(next)), { rebuild: false, puts: [], removes: [] });
});

test('removing a lifecycle drops its published days, position, and click target', async () => {
  const diff = await prepareDerived(before, { events: [independent] });
  assert.deepEqual(diff.removes.filter(k => k[0] === 'click'), [['click', 'pacifica/SOL']]);
  assert.deepEqual(diff.removes.filter(k => k[2] === 'day').map(k => k[3]), ['2026-12-09', '2026-12-10']);
  assert.equal(diff.removes.filter(k => k[2] === 'position').length, 1);
  assert.equal(diff.puts.length, 0);
});

test('verified terminal BULK cancellations retain exchange terms and link to the working order', () => {
  const key = ['live', 'bulk', 'account', [], [], 'exchange', 'bulkOrders', 'account', 'orders', 'order-id'];
  const records = [], store = { add(row) { records.push(row); } };
  const old = { ledgerVersion: 2, ordinal: 0, value: { status: 'working', time: day, quantity: '3', filled: '1' } };
  const fresh = { ordinal: 0, value: { ...old.value, time: followingDay, status: 'cancelledIoc' } };
  recordRevision(store, key, old, fresh, 3, followingDay + 1000, 'revision-3', 'full');
  assert.equal(records[0].action, 'order_cancel');
  assert.deepEqual(records[0].value, fresh.value);
  assert.equal(records[0].previousVersion, 2);
  assert.equal(records[0].sourceId, 'order-id');
  assert.equal(records[0].occurredAt, followingDay);
  recordRevision(store, key, { ...fresh, ledgerVersion: 3 }, null, 4, followingDay + 2000, 'revision-4', 'update');
  assert.equal(records[1].action, 'removed');
  assert.equal(records[1].previousVersion, 3);
});
