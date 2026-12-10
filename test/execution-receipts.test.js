import assert from 'node:assert/strict';
import test from 'node:test';
import fixtures from '../scripts/distribution-fixtures.cjs';
import { parseExecutionEvidence } from '../extension/execution-evidence.js';
import { executionEstimate } from '../extension/execution-estimate.js';

const draft={side:'long',notional:'100',compareNotional:'200',feeBps:0,carryBpsPerHour:0};
function compare(file,scope={},overrides={}) {
  const evidence=parseExecutionEvidence(JSON.stringify(file),'bulk','SOL');
  const cases=fixtures.threeReceipts().orders.filter(r=>r.quantity==='1').map(r=>({
    time:r.signalAt,entryTime:r.submittedAt,exitTime:r.exitAt,entryPrice:'100',
  }));
  return executionEstimate({cases,signals:3,missingSpot:0,period:{holdoutStart:cases[1].time}},
    {...draft,...overrides},evidence,{venue:'bulk',symbol:'SOL',mode:'live',asOf:fixtures.now,...scope});
}
test('terminal size, matched exit and confirmed costs determine the paired realized means',()=>{
  const file=fixtures.threeReceipts(), result=compare(file);
  assert.equal(result.count,2);
  assert.deepEqual(result.estimates.map(r=>r.mean),['8','9']);
  assert.equal(result.unknownCost,1);
  assert.deepEqual(result.states,[{filled:3,partial:0,unfilled:0},{filled:0,partial:2,unfilled:1}]);
  const r=file.orders.find(r=>r.executedQuantity==='0');
  r.costs.postings.push({id:'cancel-fee',time:r.terminalAt,kind:'fee',signedUsd:'-0.2'});
  r.costs.signedTotalUsd='-0.2';
  assert.deepEqual(compare(file).estimates.map(r=>r.mean),['8','8.9']);
  r.costs=null;
  assert.equal(compare(file).count,1);
});
test('a settlement is eligible only for its matching signal, order direction, notional, entry price and as-of',()=>{
  const file=fixtures.threeReceipts();
  assert.equal(compare(file,{}, {side:'short'}).count,0);
  assert.equal(compare(file,{}, {compareNotional:'200.00000001'}).count,0);
  file.orders[0].referencePrice='101';
  assert.equal(compare(file).count,1);
  file.orders[2].observedAt=fixtures.now+1000;
  assert.equal(compare(file).count,0);
});
test('conflicting order quantities, execution clocks, settlement IDs and totals fail closed',()=>{
  for (const alter of [
    r=>r.entryFills[0].time=r.deadline+1,r=>r.exitFills[0].quantity='2',
    r=>r.exitFills[0].orderId=r.orderId,r=>r.entryFills[0].side='sell',
    r=>r.status='pending',r=>r.type='limit',r=>r.costs.complete=false,
    r=>r.costs.currency='USDC',r=>r.costs.signedTotalUsd='1',r=>r.costs.through--,
    r=>r.exitFills[0].id=r.entryFills[0].id,
  ]) {
    const file=fixtures.threeReceipts();
    alter(file.orders[0]);
    assert.throws(()=>compare(file));
  }
});
