import assert from 'node:assert/strict';
import test from 'node:test';
import { gmtradeBehavior } from '../extension/gmtrade-behavior.js';
import { SOL_POOLS } from '../extension/gmtrade-settlement.js';
import fixtures from '../scripts/gmtrade-rpc-fixture.cjs';

const {rpc,indexer}=await fixtures.behaviorPositions();
const sort = rows=>rows.toSorted((a,b)=>a.openedAt-b.openedAt);
const counts = groups=>Object.fromEntries(Object.entries(groups).map(([k,v])=>[k,v.rows.length]));

test('real indexer economics and RPC wire events classify the same openings, partial closes and streaks',()=>{
  const a=gmtradeBehavior({positions:rpc}), b=gmtradeBehavior({positions:indexer});
  for (const key of ['behavior','streak']) {
    assert.deepEqual(counts(a[key]),counts(b[key]));
    for(const k of Object.keys(a[key])) assert.equal(a[key][k].total,b[key][k].total);
  }
  assert.equal(a.behavior.raised.rows.length,1);
  assert.equal(a.behavior.unchanged.rows.length,1);
  assert.equal(a.behavior.quick.rows.length,2);
  assert.equal(a.behavior.flat.rows.length,1);
  assert.equal(a.behavior.first.rows.length,1);
  assert.equal(a.streak.win.rows.length,1);
  const [one,two]=sort(rpc), row=a.behavior.raised.rows[0];
  assert.equal(row.current.position.id,two.id);
  assert.equal(row.prior[0].position.id,one.id);
  assert.equal(row.current.size,'200');
  assert.equal(row.current.net,'0.97');
  assert.equal(two.events.length,3);
  assert.equal(gmtradeBehavior({positions:rpc,waitMinutes:1}).behavior.waited.rows.length,2);
});

test('history beyond a UI filter remains available and different sides, pools, stores and owners do not cross',()=>{
  const [prior,current]=sort(indexer);
  const calculate=p=>gmtradeBehavior({positions:[p,current],sample:[current]});
  assert.equal(calculate(prior).behavior.raised.rows.length,1);
  for(const partial of [{market:[...SOL_POOLS.keys()][0]}, {side:'short'}, {account:'other'}, {symbol:'BTC'},
    {historySource:'file'}, {subaccount:1}, {events:prior.events.map(e=>({...e,store:'other'}))}]) {
    assert.equal(calculate({...prior,...partial}).behavior.first.rows.length,1);
  }
  const future={...prior,closedAt:current.openedAt+1};
  assert.equal(calculate(future).behavior.first.rows.length,1);
});

test('scope net uses the four paid event charges, retains missing amounts and cannot use a later claim settlement',()=>{
  const [prior,current]=sort(indexer);
  const cases=p=>gmtradeBehavior({positions:[p,current],sample:[current]}).behavior;
  assert.equal(cases({...prior,tradeNetExact:null}).amount.rows.length,1);
  assert.equal(cases({...prior,tradeCostExact:null}).cost.rows.length,1);
  const claim=structuredClone(prior);
  claim.events[0].fees.claimShort.atoms='10';
  claim.tradeNetExact='400'; // a subsequently supplied wallet settlement
  assert.equal(cases(claim).cost.rows.length,1);
  assert.equal(cases(claim).raised.rows.length,0);
  assert.equal(gmtradeBehavior({positions:[{...current,historySource:'file'}]}).behavior.source.rows.length,1);
});

test('a nominal close funding fee cannot turn a previous win into a loss without a verified debit',()=>{
  for (const source of [rpc,indexer]) {
    const [prior,current]=structuredClone(sort(source));
    const run=()=>gmtradeBehavior({positions:[prior,current],sample:[current]}).behavior;
    const close=prior.events.at(-1), fee={atoms:'10000000',token:'short',valueUsd:'10'};
    close.fees.funding=fee;
    // Gross 10 USD, trade fees 0.02 USD. The old import deducted nominal
    // funding 10 USD and reported a 0.02 USD loss for this specific close.
    Object.assign(prior,{tradeCostExact:'10.02',tradeNetExact:'-0.02'});
    for (const evidence of [undefined,{signature:close.signature,trade:close.instruction}]) {
      close.fundingPayment=evidence;
      const held=run();
      assert.equal(held.quick.rows.length,0);
      assert.equal(held.raised.rows.length,0);
      const [decision]=held.cost.rows;
      assert.equal(decision.prior[0].costEventId,close.id);
      assert.deepEqual(decision.prior[0].nominalFunding,fee);
    }
    // The same reported fee is collected on an increase. Zero-funding
    // closes continue to use that earlier, already-recorded debit exactly once.
    delete close.fundingPayment;
    prior.events[0].fees.funding=fee;
    close.fees.funding={...fee,atoms:'0',valueUsd:'0'};
    assert.equal(run().quick.rows[0].prior[0].net,'-0.02');
  }
});

test('same timestamp needs proven slot, indexer coordinate or same transaction instruction order',()=>{
  for(const positions of [rpc,indexer]) {
    const [prior,current]=structuredClone(sort(positions));
    prior.closedAt=prior.events.at(-1).time=current.openedAt;
    const report=()=>gmtradeBehavior({positions:[prior,current],sample:[current]}).behavior;
    assert.equal(report().raised.rows.length,1);
    const exit=prior.events.at(-1), entry=current.events[0];
    exit.slot=entry.slot;
    if (prior.historySource==='rpc') {
      assert.equal(report().order.rows[0].uncertain[0].position.id,prior.id);
      exit.signature=entry.signature;exit.instruction='0.0';exit.id=exit.signature+'/0.0';
      assert.equal(report().raised.rows.length,1);
    } else {
      exit.recordId=entry.recordId.replace('000001-000000','000000-000000');exit.id=exit.recordId;
      assert.equal(report().raised.rows.length,1);
      exit.recordId=exit.recordId.replace('-Abcde-','-Bcdef-');exit.id=exit.recordId;
      assert.equal(report().order.rows.length,1);
    }
  }
});
