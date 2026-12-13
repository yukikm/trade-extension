import assert from 'node:assert/strict';
import test from 'node:test';
import { applyVerifiedPlans, validReference } from '../extension/verified-references.js';
import { orderIndex, indexPlanFills } from '../extension/plan-link.js';

const ids = {pacifica:'12345678901234567890', phoenix:'7381/23/4', jupiter:'A'.repeat(87), gmtrade:'B'.repeat(44)};
function run(venue, {modify = () => {}, duplicate = false, partial = false, competing = false} = {}) {
  const id = ids[venue], native = venue !== 'pacifica', account = 'A'.repeat(44);
  const plan = {id:'plan', entryReference:id, venue, account, dataMode:'live-order', mode:'live',
    side:'long', symbol:'SOL', inputUnit:'SOL', inputValue:1, time:100, capture:{purpose:'open'}};
  const e = {id:venue === 'gmtrade' ? 'trade' : id, time:110, type:'fill', quantity:'0.6', action:'新規',
    ...(native ? {nativeEntryId:venue === 'gmtrade' ? 'trade' : id} : {orderId:id}), side:'buy', order:id};
  const p = {native, venue, account, market:'6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc', symbol:'SOL', historySource:'indexer', side:'long', events:[e]};
  if (!native) p.events.push({...e, action:'増玉', id:'23', quantity:'0.4'});
  const snapshot = {closed:[p], open:[]};
  const file = {events:p.events.map(row => ({...row,venue,account})),syncPoints:partial ? [] : [{version:1, venue, account, from:110, through:110, checkedAt:111, count:2, hash:'0'.repeat(64), blocked:[]}]};
  if (duplicate) snapshot.closed.push(structuredClone(p));
  const plans = competing ? [plan, {...plan,id:'other'}] : [plan];
  modify(plan,p,e,file);
  const index = orderIndex(snapshot);
  applyVerifiedPlans(snapshot, plans, file, index);
  const links = indexPlanFills(snapshot, plans, 'live', index);
  if (links.get(p)?.has('plan')) assert.equal(links.get(p).get('plan').reason, undefined);
  return p.events.every(f => f.planId === plan.id && f.verifiedReference === true);
}
for (const venue of Object.keys(ids)) {
  test(venue + ': ID auto-link rechecks source, ownership, direction and chronology', () => {
    assert.ok(run(venue));
    for (const modify of [
      plan => plan.entryReference = '',
      plan => plan.account = 'other', plan => plan.subaccount = 'other',
      plan => plan.time = 111, plan => plan.mode = 'demo', plan => plan.symbol = 'ETH',
      plan => plan.side = 'short', (_,p,e) => e.action = '決済',
      (_,p,e) => e.planId = 'manual', (_,p) => p.native = !p.native,
    ]) assert.equal(run(venue,{modify}),false);
    assert.equal(run(venue,{duplicate:true}),false);
    assert.equal(run(venue,{competing:true}),false);
  });
}
test('manual JSON, excessive execution, stale or non-entry IDs do not establish links', () => {
  assert.equal(run('pacifica',{partial:true}),false);
  assert.equal(run('pacifica',{modify:(_,p,e) => e.quantity = '0.600000000000000001'}), false);
  assert.equal(run('gmtrade',{modify:(_,p) => p.historySource = 'file'}), false);
  assert.equal(validReference({venue:'__proto__'}, 'x'),false);
});


test('Pacifica cannot link outside the direct import or with a truncated checkpoint', () => {
  assert.equal(run('pacifica',{modify:(_,p,e,file) => file.events.pop()}), false);
  assert.equal(run('pacifica',{modify:(_,p,e,file) => {file.syncPoints[0].from=80; file.syncPoints[0].through=90;}}),false);
});

test('an exchange reference must match the exact venue market, without alias guessing', () => {
  for (const venue of Object.keys(ids)) {
    assert.equal(run(venue, { modify: (_, p) => p.symbol = 'SOL-PERP' }), false);
  }
});

test('verified ID links admit arbitrary tickers only when both sides match', () => {
  for (const venue of ['pacifica','phoenix']) {
    const linked = symbol => run(venue, { modify: (plan, p) => {
      plan.inputUnit = plan.symbol = '1000PEPE';
      p.symbol = symbol;
    } });
    assert.ok(linked('1000PEPE'));
    assert.equal(linked('PEPE'), false);
  }
});
