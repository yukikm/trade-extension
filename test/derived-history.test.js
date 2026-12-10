import test from 'node:test';
import assert from 'node:assert/strict';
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
