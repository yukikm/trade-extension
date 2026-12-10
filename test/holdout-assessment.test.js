import test from 'node:test';
import assert from 'node:assert/strict';
import { assessBundle, parseAssessmentBundle } from '../extension/holdout-assessment.js';
import { assessmentContext, holdoutFixture } from './fixtures/holdout.js';

const run=(input,scope={})=>assessBundle(parseAssessmentBundle(JSON.stringify(input)),{...assessmentContext(input.rule),...scope});
test('100 independent observed executions produce the planning example at both sizes and save every exact outcome',()=>{
  const input=holdoutFixture(), a=run(input);
  assert.equal(a.status,'eligible');
  assert.deepEqual([a.training.count,a.count,a.universe],[1,100,100]);
  assert.deepEqual(a.periods.map(p=>[p.count,p.sizes[0].mean]),[[50,'4'],[50,'4']]);
  assert.deepEqual(a.sizes.map(s=>[s.wins,s.losses,s.count,s.bottomCount,s.winMean,s.lossMean,s.mean,s.bottomMean,s.gapUsd]),
    [[60,40,100,10,'18','-17','4','-30','0'],[60,40,100,10,'36','-34','8','-60','0']]);
  assert.deepEqual(JSON.parse(JSON.stringify(a)),a);
  assert.equal(a.periods.flatMap(p=>p.rows).length,100);
});

test('late corrections and period-straddling receipts cannot reclassify earlier decisions or complete training or evaluation rows',()=>{
  const input=holdoutFixture();
  const first=input.spot[4], before=run(input);
  input.spot.push({...first,availableAt:first.availableAt+1,close:'50'});
  assert.deepEqual(run(input),before);
  input.spot.push({...first,close:'50'});
  const corrected=run(input);
  assert.equal(corrected.exclusions.spot,1);
  assert.equal(corrected.universe,100);
  assert.equal(corrected.status,'held');
  input.orders.windows[0].orders[0].knownAt=input.rule.frozenAt+1;
  input.orders.windows[50].orders[0].knownAt=input.rule.evaluationSplit+1;
  const late=run(input);
  assert.equal(late.training.count,0);
  assert.equal(late.exclusions.boundary,1);
  assert.ok(late.reasons.includes('training'));
  const early=run(input,{asOf:input.rule.evaluationTo-1});
  assert.ok(early.reasons.includes('period'));
});

test('missing costs, insufficient samples and size-specific spread withhold the same saved estimates and reasons',()=>{
  const input=holdoutFixture();
  input.orders.windows[51].orders[1].feeCashUsd=null;
  const held=run(input);
  assert.equal(held.periods[1].rows[0].net[0],'18');
  assert.equal(held.periods[1].rows[0].net[1],null);
  assert.equal(held.exclusions.order_fees,1);
  assert.deepEqual(held.reasons.sort(),['coverage','gap','sample']);
  input.orders.windows[51].orders[1].feeCashUsd='-0.00000001';
  const spread=run(input);
  assert.deepEqual(spread.reasons,['gap']);
  assert.equal(spread.sizes[0].gapUsd,'0');
  assert.equal(spread.sizes[1].gapUsd,'0.0000000002');
  const saved=JSON.parse(JSON.stringify(spread));
  input.orders.windows[51].orders[1].feeCashUsd='0';
  assert.equal(run(input).status,'eligible');
  assert.equal(saved.status,'held');
});

test('invalid versions, overlapping periods and unobserved prices fail closed; different size, side, signal or order remains out of scope',()=>{
  const input=holdoutFixture();
  for (const change of [
    x=>{x.rule.frozenAt=x.rule.evaluationFrom+1;},x=>{x.rule.evaluationSplit=x.rule.evaluationFrom;},
    x=>{x.rule.minCount=null;},x=>{x.spot[0].basis='assumed';},x=>{x.spot[0].availableAt=x.spot[0].time;},
    x=>{x.rule.notionals[0]='100.0000000000000000000000000000001';},x=>{x.orders.side='short';},
  ]) {
    const copy=structuredClone(input); change(copy); assert.throws(()=>run(copy));
  }
  for (const scope of [{side:'short'},{notional:'100.1'},{signalMode:'similar'},{exitMode:'bracket'},
    {symbol:'BTC'},{mode:'demo'},{orderType:'limit'},{thresholdPct:0.4}]) assert.deepEqual(run(input,scope).reasons,['scope']);
  assert.deepEqual(run(input,{asOf:input.rule.validUntil}).reasons,['period']);
});

test('independently confirmed unfilled orders use a zero in the common sample once final costs are known',()=>{
  const input=holdoutFixture(), order=input.orders.windows[1].orders[1];
  order.terminal.filledQuantity='0'; order.entries=[]; order.exits=[];
  const a=run(input);
  assert.equal(a.count,100);
  assert.equal(a.sizes[1].wins,59);
  assert.deepEqual(a.periods[0].rows[0].net,['18','0']);
});
