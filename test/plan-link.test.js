import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHistory, reconstructPositions } from '../extension/review.js';
import { applyOrderLinks, confirmPlanOrder, orderIndex, retainOrderLinks } from '../extension/plan-link.js';

const t = Date.UTC(2026, 11, 1);
const fill = { venue: 'bulk', account: 'first', subaccount: 'a', symbol: 'SOL-USD',
  type: 'fill', quantity: '1', price: '100', fee: '0', side: 'buy', time: t };
const events = [
  { ...fill, id: 'entry-1', orderId: '1234567890123456789' },
  { ...fill, id: 'entry-2', orderId: '1234567890123456789', time: t + 1 },
  { ...fill, id: 'exit-1', orderId: 'close', side: 'sell', quantity: '2', time: t + 3 },
];
const plan = { id: 'p', symbol: 'SOL', mode: 'live', side: 'long', venue: 'bulk', time: t - 1 };
function ledger(items = events) {
  const history = parseHistory({ version: 1, startsFlat: true, events: items });
  const positions = reconstructPositions(history), index = orderIndex(positions);
  return { history, position: positions.closed[0], index };
}
function bind(snapshot, item = plan, order = events[0].orderId, links = []) {
  return confirmPlanOrder(item, snapshot.position, order, snapshot.index, snapshot.history, links);
}

test('locally confirmed native order applies to its split entries and survives an exact re-import', () => {
  const initial = ledger();
  const link = bind(initial);
  const second = ledger([...events, ...events.map((e) => ({ ...e, account: 'another' }))]);
  const links = retainOrderLinks([link], second.index, second.history);
  assert.deepEqual(links, [link]);
  applyOrderLinks(links, second.index);
  const annotated = [...second.index.values()].flatMap((o) => o.fills).filter((e) => e.planId);
  assert.deepEqual(annotated.map((e) => [e.account, e.id, e.planId, e.confirmedOrder]), [
    ['first', 'entry-1', 'p', true], ['first', 'entry-2', 'p', true],
  ]);
  assert.ok(second.history.events.every((e) => !e.planId));
  const moved = ledger(events.map((e) => ({ ...e, time: e.time + 2 })));
  assert.deepEqual(retainOrderLinks(links, moved.index, moved.history), []);
});

test('exit/reversal, already assigned plans and mismatching account/time/side cannot be linked', () => {
  const initial = ledger();
  for (const patch of [
    { time: t + 1 }, { mode: 'demo' }, { venue: 'pacifica' }, { symbol: 'BTC' },
    { account: 'other' }, { account: 'first', subaccount: null }, { side: 'short' },
  ]) assert.throws(() => bind(initial, { ...plan, ...patch }));
  assert.throws(() => bind(initial, plan, 'close'));
  assert.throws(() => bind(initial, { ...plan, id: 'other' }, events[0].orderId, [bind(initial)]));
  const reversal = ledger([...events.slice(0, 2), { ...events[2], quantity: '3' },
    { ...fill, id: 'last', orderId: 'last', time: t + 4 }]);
  assert.throws(() => bind(reversal, { ...plan, side: 'short' }, 'close'));
  const imported = ledger(events.map((e) => e.id === 'entry-1' ? { ...e, planId: 'source-plan' } : e));
  assert.throws(() => bind(imported));
  assert.deepEqual(retainOrderLinks([bind(initial)], imported.index, imported.history), []);
});
