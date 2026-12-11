import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCostSchedule, archiveCostSchedule, expandReplayCosts } from '../extension/historical-costs.js';
import { decimal } from '../extension/decimal.js';
import { executionEstimate, defaultScreen } from '../extension/execution-estimate.js';
import { sizeExplanation } from '../extension/pretrade-explanations.js';

const step=300000, base=Date.UTC(2026,11,4);
const snapshot = (time, bid, ask, amount=5) => ({time, bids:[[decimal(bid),decimal(amount)]],
  asks:[[decimal(ask),decimal(amount)]], markLow:99, markHigh:101});
const draft={side:'long',notional:200,compareNotional:100,feeBps:0,carryBpsPerHour:0};
const context = {venue:'bulk',symbol:'BTC',asOf:base+10*step,mode:'live'};
function sample(change=()=>{}) {
  const cases=[],rows=new Map();
  for (let i=1; i<=5; i+=4) {
    const time=base+i*step;
    cases.push({time:time-step,entryTime:time,exitTime:time+step});
    const entry=snapshot(time,99,100), exit=snapshot(time+step,110,111);
    change(entry,exit,i);
    rows.set(time,entry); rows.set(time+step,exit);
  }
  return [{signals:2,missingSpot:0,cases,period:{holdoutStart:base+4*step}}, {venue:'bulk',symbol:'BTC',rows}];
}
const run=(change,inputs={},params={},scope={}) => {
  const [sim,book]=sample(change);
  return executionEstimate(sim,{...draft,...inputs},book,{...context,...scope},{...defaultScreen,minCount:2,...params});
};
test('paired book walks liquidate the same base amount, including multiple and fractional levels',()=>{
  const r=run(entry=>{entry.asks=[[decimal(100),decimal(1)],[decimal(125),decimal(5)]];}, {}, {lossPct:20});
  assert.equal(r.status,'conditional');
  assert.deepEqual(r.estimates.map(e=>e.mean),['-2','10']);
  const short=run((entry,exit)=>{
    entry.bids=[[decimal(100),decimal(10)]];
    exit.asks=[[decimal(90),decimal(1)],[decimal(95),decimal(2)]];
  },{side:'short'});
  assert.deepEqual(short.estimates.map(e=>e.mean),['15','10']);
  const fees=run(undefined,{feeBps:10,carryBpsPerHour:12,slippageBps:99});
  assert.deepEqual(fees.estimates.map(e=>e.mean),['19.56','9.78']);
});
test('insufficient displayed depth never imputes a price or includes only the smaller order',()=>{
  for (const side of ['asks','bids']) {
    const r=run((entry,exit,i)=>{ if(i===1) (side==='asks'?entry:exit)[side][0][1]=decimal('1.999999999999999999999'); });
    assert.equal(r.count,1); assert.equal(r.depth,1);
    assert.deepEqual(r.reasons,['sample','split','coverage']);
  }
});
test('depth explanations flag overlapping matched holdings only until their simulated settlements', () => {
  const [sim, book] = sample();
  sim.cases[0].exitTime = base + 3 * step;
  sim.cases.splice(1, 0, { time: base + step, entryTime: base + 2 * step, exitTime: base + 3 * step });
  sim.signals++;
  book.rows.set(base + 2 * step, snapshot(base + 2 * step, 99, 100));
  book.rows.set(base + 3 * step, snapshot(base + 3 * step, 110, 111));
  const explain = () => {
    const execution = executionEstimate(sim, draft, book, context,
      { ...defaultScreen, minCount: 2, maxMissingPct: 50, maxGapBps: 10000 });
    return sizeExplanation({ execution, book: true });
  };
  assert.deepEqual(explain().input.limits, ['overlapping_periods']);
  assert.match(explain().caveat, /保有期間の重複/);
  book.rows.get(base + step).markLow = 90;
  assert.deepEqual(explain().input.limits, ['hypothetical']);
  book.rows.get(base + step).markLow = 99;
  book.rows.get(base + 2 * step).asks[0][1] = decimal(1);
  assert.deepEqual(explain().input.limits, ['hypothetical']);
});
test('the depth gate and saved notionals use every significant input digit',()=>{
  const snapshot = entry => { entry.asks = [[decimal('100.1'),decimal('2')]]; };
  for (const key of ['notional','compareNotional']) {
    const exact = run(snapshot,{[key]:'200.2'});
    assert.equal(exact.count,2);
    const amount = '200.20000000000000001';
    const over = run(snapshot,{[key]:amount});
    assert.equal(over[key],amount);
    assert.equal(over.depth,2);
    assert.equal(over.count,0);
    assert.equal(run(snapshot,{[key]:'200.2000000000000000000000000000001'}),null);
  }
});
test('adverse threshold includes equality, values both sides and ignores exit-bar future marks',()=>{
  const r=run((entry,exit,i)=>{entry.markLow=i===1?90:90.001;exit.markLow=10;});
  assert.equal(r.estimates[0].liquidations,1);
  assert.equal(r.estimates[0].mean,'0');
  assert.deepEqual(r.reasons,['gap']);
  const short=run(entry=>entry.markHigh=108.9,{side:'short'});
  assert.equal(short.estimates[0].liquidations,2);
  assert.equal(short.estimates[0].mean,'-20');
});
test('an unrenderable book outcome cannot qualify as a conditional estimate', () => {
  const result = run((entry,exit) => {
    exit.bids[0][0] = decimal('1e180');
    exit.asks[0][0] = decimal('2e180');
  });
  assert.equal(result.status,'held');
  assert.deepEqual(result.reasons,['range']);
});
test('scopes, holdout boundary, quality checks and unavailable future evidence fail closed',()=>{
  assert.equal(run(undefined,{},{},{symbol:'SOL'}),null);
  assert.equal(run(undefined,{},{},{mode:'demo'}),null);
  assert.equal(run(undefined,{},{minCount:1}),null);
  assert.equal(run(undefined,{},{},{asOf:base+6*step}).missing,1);
  const [sim,book]=sample();
  book.rows.delete(base+step);
  const r=executionEstimate(sim,draft,book,context);
  assert.equal(r.missing,1); assert.equal(r.count,1); assert.equal(r.status,'held');
  const drift=run((entry,exit,i)=>{if(i>1)exit.bids[0][0]=decimal(111);});
  assert.equal(drift.estimates[0].gapBps,'100');
  assert.equal(drift.status,'conditional');
});


test('book replay applies the historical schedule to the walked quantities and each actual settlement', () => {
  const terms = {from:base,to:base+10*step,source:'Synthetic tier',basis:'published',currency:'USD',inPrice:false};
  const raw = {version:1,venue:'bulk',symbol:'BTC',market:'BTC-USD',side:'long',scope:'Maker',source:'Tier sheet',
    from:terms.from,to:terms.to,fundingAtBoundary:'before-trades',
    rates:[{...terms,kind:'entry',perUsd:'-0.02',inPrice:true},{...terms,kind:'exit',perUsd:'-0.01'},
      {...terms,kind:'borrowing',perUsd:'0'}],
    funding:[{...terms,at:base+step*2,id:'fund',base:'marked-notional',markUsd:'100',perUsd:'0.1'}],fx:[]};
  const costSchedule = parseCostSchedule(JSON.stringify(raw));
  const [sim,book] = sample(entry=>{
    entry.asks=[[decimal(100),decimal(1)],[decimal(125),decimal(10)]];
    entry.markLow=95;
  });
  const first = sim.cases[0];
  first.exitTime += step;
  // Only the larger order reaches its liquidation threshold. The smaller
  // position closes one interval later at its actual exit bid.
  book.rows.set(first.exitTime,snapshot(first.exitTime,110,111));
  sim.costEvidence=sim.cases.map(c=>({...c})); sim.cases=[];
  const r=executionEstimate(sim,{...draft,feeBps:90,carryBpsPerHour:99},book,{...context,costSchedule},
    {...defaultScreen,minCount:2});
  assert.equal(r.count,2);
  const {current,comparison}=r.costCases[0];
  const restored = parseCostSchedule(JSON.stringify(archiveCostSchedule(costSchedule)));
  const expand = cost => expandReplayCosts(cost,restored,first.entryTime,cost.exitTime);
  assert.deepEqual([current.inputs.quantity,current.inputs.exitValue,current.exitTime,current.gross,current.net],
    ['1.8','180',first.exitTime-step,'-20','-3.8']);
  assert.deepEqual([comparison.inputs.quantity,comparison.inputs.exitValue,comparison.exitTime,comparison.gross,comparison.net],
    ['1','110',first.exitTime,'10','18.9']);
  assert.equal(expand(current).lines.find(x=>x.kind==='funding').usd,'18');
  assert.equal(expand(comparison).lines.find(x=>x.kind==='exit').at,first.exitTime);
  assert.equal(expand(comparison).net,comparison.net);
  assert.equal(r.costBasis,'schedule');
  const archived = executionEstimate(sim,{...draft,feeBps:90,carryBpsPerHour:99},book,
    {...context,costSchedule,mode:'archive'},{...defaultScreen,minCount:2});
  assert.deepEqual(archived,r);
  const missing = parseCostSchedule(JSON.stringify({...raw,fx:[],rates:raw.rates.map(row=>
    row.kind==='exit' ? {...row,currency:'BTC'} : row)}));
  const held=executionEstimate(sim,draft,book,{...context,costSchedule:missing});
  assert.equal(held.count,0);
  assert.equal(held.missingCosts,2);
  assert.equal(held.costCases[0].comparison.net,null);
  assert.equal(held.costCases[0].comparison.gross,'10');
  assert.equal(held.costCases[0].comparison.knownCash,'10');
  assert.ok(held.costCases[0].comparison.gaps.includes('fx'));
  assert.equal(run().costBasis,'manual');
});
