import test from 'node:test';
import assert from 'node:assert/strict';
import { assessBundle, parseAssessmentBundle } from '../extension/holdout-assessment.js';
import { assessmentTitle } from '../extension/holdout-assessment-ui.js';
import { assessmentContext, holdoutFixture, testRegistration } from './fixtures/holdout.js';

const run=(input,scope={})=>{
  const bundle=parseAssessmentBundle(JSON.stringify(input));
  return assessBundle({...bundle,registration:testRegistration(bundle.rule)},{...assessmentContext(input.rule),...scope});
};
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

test('a new market must use the exact pool and token pair fixed in the registered rule',()=>{
  const input=holdoutFixture(), symbol='1000PEPE';
  const market='gt:'+symbol+':solana:ExamplePool';
  const series={...input.rule.spotSeries,symbol,market,network:'solana',pool:'ExamplePool',base:'ExampleToken',
    counter:'ExampleQuote',seriesId:market+':spot:usd:5m'};
  input.rule.symbol=input.orders.symbol=symbol;
  input.rule.spotSeries=series;
  input.spotSource={...series};
  for(const bar of input.spot) bar.seriesId=series.seriesId;
  for(const receipt of input.settlements) receipt.symbol=symbol;
  assert.equal(run(input).status,'eligible');
  input.spotSource.counter='OtherQuote';
  assert.throws(()=>run(input));
  input.spotSource={...series,pool:'OtherPool'};
  input.rule.spotSeries=input.spotSource;
  assert.throws(()=>run(input));
});

test('late corrections and period-straddling receipts cannot reclassify earlier decisions or complete training or evaluation rows',()=>{
  const input=holdoutFixture();
  const first=input.spot[4], before=run(input);
  input.spot.push({...first,availableAt:first.availableAt+1,publishedAt:first.availableAt+1,observedAt:first.availableAt+2,revision:'r2',close:'50'});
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
  assert.equal(run(input).exclusions.settlement,1);
  input.settlements=input.settlements.filter(receipt=>receipt.entryTime!==input.orders.windows[1].entryTime || receipt.notionalUsd!==order.notionalUsd);
  const a=run(input);
  assert.equal(a.count,100);
  assert.equal(a.sizes[1].wins,59);
  assert.deepEqual(a.periods[0].rows[0].net,['18','0']);
});


test('only device registration before evaluation binds the complete series, source and rule terms',()=>{
  const raw=holdoutFixture(), b=parseAssessmentBundle(JSON.stringify(raw)), c=assessmentContext(b.rule);
  for (const registration of [null,{...testRegistration(b.rule),registeredAt:b.rule.evaluationFrom},
      {...testRegistration(b.rule),terms:JSON.stringify({...b.rule,settlementSource:'another feed'})}]) {
    const a=assessBundle({...b,registration},c);
    assert.equal(a.count,100);
    assert.deepEqual(a.reasons,['registration']);
    assert.equal(a.status,'held');
  }
  for (const change of [x=>{x.spotSource.symbol='BTC';},x=>{x.spotSource.quote='EUR';},
      x=>{x.rule.spotSeries.priceKind=x.spotSource.priceKind='oracle';},x=>{x.spot[0].seriesId='btc:spot:eur:5m';},
      x=>{x.spot[0].version='unregistered';},x=>{x.spot[0].observedAt--;},x=>{x.orders.source='unregistered source';}]) {
    const copy=structuredClone(raw); change(copy);
    assert.throws(()=>run(copy));
  }
});

test('the exact right endpoint belongs to the following interval, for both fees and actual position receipts',()=>{
  const raw=holdoutFixture();
  raw.orders.windows[0].orders[0].knownAt=raw.rule.frozenAt;
  raw.orders.windows[50].orders[0].knownAt=raw.rule.evaluationSplit;
  raw.settlements.at(-1).knownAt=raw.rule.evaluationTo;
  const got=run(raw);
  assert.equal(got.training.count,0);
  assert.deepEqual(got.periods.map(p=>p.count),[49,49]);
  assert.equal(got.exclusions.boundary,2);
});

test('filled positions need matching, uninterrupted native settlements with zero opening and closing balances',()=>{
  for (const change of [r=>{r.fills[1].phase='liquidation';},r=>{r.fills[1].at--;},
      r=>{r.fills[1].sequence++;},r=>{r.fills[1].after='1';},r=>{r.fills[1].before='9';},
      r=>{r.fills[1].quoteUsd='0.9';},r=>{r.fills[1].price='99';},r=>{r.fills=[];}]) {
    const raw=holdoutFixture(); change(raw.settlements[2]);
    assert.equal(run(raw).exclusions.settlement,1);
  }
  const raw=holdoutFixture(), order=raw.orders.windows[1].orders[1];
  order.entries[0].levels[0][1]=order.terminal.filledQuantity=order.exits[0].levels[0][1]='1';
  assert.equal(run(raw).exclusions.settlement,1);
  const receipt=raw.settlements[3];
  receipt.fills[0].quantity=receipt.fills[0].after=receipt.fills[1].quantity=receipt.fills[1].before='1';
  assert.equal(run(raw).count,100);
  raw.settlements.splice(3,1);
  assert.equal(run(raw).exclusions.settlement,1);
});

test('legacy evidence and plans retain historical figures without presenting an eligible prediction',()=>{
  const raw=holdoutFixture();
  raw.version=1; raw.spotSource='Declared spot source';
  delete raw.settlements;
  for (const key of ['spotSeries','orderSource','settlementSource']) delete raw.rule[key];
  raw.spot=raw.spot.map(({time,availableAt,basis,close})=>({time,availableAt,basis,close}));
  const historical=run(raw);
  assert.equal(historical.status,'held');
  assert.deepEqual(historical.reasons,['registration']);
  assert.deepEqual(historical.sizes.map(s=>s.mean),['4','8']);
  const oldSaved={...historical,status:'eligible',reasons:[]};
  delete oldSaved.registeredAt;
  assert.match(assessmentTitle(oldSaved),/参考成績|Historical reference/);
});

test('conflicting immutable bar revisions are unknown at and after discovery; future observations cannot be imported',()=>{
  const raw=holdoutFixture(), previous=raw.spot[5];
  const change={...previous,close:'25',availableAt:previous.availableAt+1,publishedAt:previous.availableAt+1,
    observedAt:previous.observedAt+1};
  raw.spot.unshift(change);
  assert.equal(run(raw).exclusions.spot,1);
  change.revision='r2';
  assert.equal(run(raw).exclusions.spot,undefined);
  change.observedAt=Date.now()+60_000;
  assert.throws(()=>run(raw));
});
