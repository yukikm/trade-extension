import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHistory, reconstructPositions } from '../extension/review.js';
import {
  applyOrderLinks, confirmPlanOrder, eligiblePlans, indexPlanFills, orderIndex, retainOrderLinks,
} from '../extension/plan-link.js';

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

test('a conflicting import in a second account does not erase the first user confirmation', () => {
  const first = ledger();
  const link = bind(first);
  const combined = ledger([...events, ...events.map((e) => ({
    ...e, account: 'second', planId: e.side === 'buy' ? plan.id : undefined,
  }))]);
  const links = retainOrderLinks([link], combined.index);
  assert.deepEqual(links, [link]);
  const restored = ledger();
  assert.deepEqual(retainOrderLinks(links, restored.index), [link]);
});

test('confirmation made while open survives additional fills, a partial close and the final close', () => {
  const tracks = events.slice(0, 1);
  const history = parseHistory({version: 1, startsFlat: true, events: tracks});
  const positions = reconstructPositions(history);
  const link = confirmPlanOrder(plan, positions.open[0], tracks[0].orderId, orderIndex(positions), history, []);
  const final = ledger([...events.slice(0, 2), { ...events[2], id: 'trim', quantity: '0.5', time: t + 2 },
    { ...events[2], quantity: '1.5' }]);
  assert.deepEqual(retainOrderLinks([link], final.index), [link]);
  applyOrderLinks([link], final.index);
  assert.deepEqual(final.position.events.map((e) => e.planId), ['p','p',undefined,undefined]);
});

test('manual candidates and imported IDs require the same evidence of saving before the first fill', () => {
  const original = ledger();
  const imported = ledger(events.map(e => e.side === 'buy' ? { ...e, planId: plan.id } : e));
  const legacy = { ...plan, dataMode: 'live-order', time: t - 5000, asOf: t - 5000 };
  const fills = [...original.index.values()][0].fills;
  for (const [item, allowed] of [
    [legacy, false],
    [{ ...legacy, quote: { validUntil: t + 1 } }, false],
    [{ ...legacy, quote: { validUntil: t } }, true],
    [{ ...legacy, quote: { validUntil: legacy.time } }, false],
    [{ ...legacy, savedAt: t + 1, quote: { validUntil: t } }, false],
    [{ ...legacy, savedAt: t - 1, quote: { validUntil: t + 1 } }, true],
    [{ ...legacy, capture: { purpose: 'open' } }, true],
    [{ ...legacy, capture: { purpose: 'open-or-increase' } }, true],
    ...['close', 'reduce', 'unknown'].map(purpose => [{ ...legacy, capture: { purpose } }, false]),
    [{ ...plan, dataMode: 'live' }, true],
  ]) {
    const candidates = eligiblePlans([item], original.position, fills, original.history, []);
    assert.deepEqual(candidates, allowed ? [item] : []);
    if (allowed) assert.equal(bind(original, item).planId, item.id);
    else assert.throws(() => bind(original, item));
    const claims = indexPlanFills({ closed: [imported.position], open: [] }, [item], 'live', imported.index);
    assert.equal(!claims.get(imported.position).get(item.id).reason, allowed);
  }
});

test('recheck retained links to older estimates without discarding the user confirmation', () => {
  const snapshot = ledger();
  const links = retainOrderLinks([bind(snapshot)], snapshot.index);
  applyOrderLinks(links, snapshot.index);
  const legacy = { ...plan, dataMode: 'live-order', asOf: plan.time, quote: { validUntil: t + 100 } };
  const claims = indexPlanFills({ closed: [snapshot.position], open: [] }, [legacy], 'live', snapshot.index);
  assert.match(claims.get(snapshot.position).get(plan.id).reason, /最初の約定以前/);
  assert.equal(links.length, 1);
});

test('an opening and an add cannot exchange captured plans via the manual or imported order ID', () => {
  for (const venue of ['bulk', 'pacifica']) {
    const records = events.map((e, i) => ({ ...e, venue, orderId: ['open', 'add', 'close'][i] }));
    for (const [index, purpose] of [[0, 'increase'], [1, 'open']]) {
      const captured = { ...plan, venue, dataMode: 'live-order', capture: { purpose } };
      const snapshot = ledger(records);
      assert.throws(() => bind(snapshot, captured, records[index].orderId));
      assert.equal(bind(snapshot, captured, records[1 - index].orderId).planId, captured.id);
      const imported = ledger(records.map((e, i) => i === index ? { ...e, planId: captured.id } : e));
      const claims = indexPlanFills({ closed: [imported.position], open: [] }, [captured], 'live', imported.index);
      assert.ok(claims.get(imported.position).get(captured.id).reason);
    }
  }
});

test('manually saved Pacifica intent applies to candidate lists, confirmation and existing local links',()=>{
  const venue='pacifica';
  const records=events.map((e,i)=>({...e,venue,subaccount:null,orderId:['open','add','close'][i]}));
  const free={...plan,venue,account:fill.account,dataMode:'live-order',savedAt:plan.time,validUntil:t,
    observation:{account:fill.account,fetchedAt:plan.time}};
  for (const [order,purpose] of [['add','open'],['open','increase']]) {
    const snapshot=ledger(records), p=snapshot.position;
    const saved={...free,orderIntent:{purpose,orderType:'market',rawQuantity:'1'}};
    const first=p.events.find(e=>e.orderId===order);
    assert.deepEqual(eligiblePlans([saved],p,[first],snapshot.history,[]),[]);
    assert.throws(()=>bind(snapshot,saved,order));
    assert.ok(bind(snapshot,saved,order==='add'?'open':'add'));
    const link=bind(snapshot,free,order);
    applyOrderLinks([link],snapshot.index);
    const reason=item=>indexPlanFills({closed:[p],open:[]},[item],'live',snapshot.index).get(p).get(item.id).reason;
    assert.equal(reason(free),undefined);
    assert.ok(reason(saved));
  }
});
