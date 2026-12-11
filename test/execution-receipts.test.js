import assert from 'node:assert/strict';
import test from 'node:test';
import fixtures from '../scripts/distribution-fixtures.cjs';
import { parseExecutionEvidence } from '../extension/execution-evidence.js';
import { executionEstimate } from '../extension/execution-estimate.js';

const draft={side:'long',notional:'100',compareNotional:'200',feeBps:0,carryBpsPerHour:0};
function compare(file,scope={},overrides={}) {
  const evidence=parseExecutionEvidence(JSON.stringify(file),file.venue,'SOL');
  const cases=fixtures.threeReceipts().orders.filter(r=>r.quantity==='1').map(r=>({
    time:r.signalAt,entryTime:r.submittedAt,exitTime:r.exitAt,entryPrice:'100',
  }));
  return executionEstimate({cases,signals:3,missingSpot:0,period:{holdoutStart:cases[1].time}},
    {...draft,...overrides},evidence,{venue:file.venue,symbol:'SOL',mode:'live',asOf:fixtures.now,...scope});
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

test('funding and borrowing require an existing filled position', () => {
  for (const [kind,signedUsd] of [['funding','100'],['borrow','-5']]) {
    const file = fixtures.threeReceipts();
    const order = file.orders.find(r => r.executedQuantity === '0');
    order.costs.postings.push({id:'other-position',time:order.terminalAt,kind,signedUsd});
    order.costs.signedTotalUsd = signedUsd;
    assert.throws(() => compare(file));
  }
});
test('one setup can be missing an order on one side and final costs on the other', () => {
  const file = fixtures.threeReceipts();
  file.orders.splice(4,1);
  const result = compare(file);
  assert.equal(result.count,2);
  assert.equal(result.missing,1);
  assert.equal(result.unknownCost,1);
  assert.equal(result.excluded,1);
});
test('a local receipt comparison reports whether its sample criteria were met', async () => {
  const {sizeExplanation} = await import('../extension/pretrade-explanations.js');
  const file = fixtures.threeReceipts();
  const cases = file.orders.filter(r=>r.quantity==='1').map(r=>({
    time:r.signalAt,entryTime:r.submittedAt,exitTime:r.exitAt,entryPrice:'100',
  }));
  const sim = {cases,signals:3,missingSpot:0,period:{holdoutStart:cases[1].time}};
  const evidence = parseExecutionEvidence(JSON.stringify(file),'bulk','SOL');
  const execution = executionEstimate(sim,draft,evidence,{venue:'bulk',symbol:'SOL',mode:'live',asOf:fixtures.now},
    {minCount:2,maxMissingPct:40,maxGapBps:10000,lossPct:10});
  assert.equal(execution.status,'conditional');
  const explanation = sizeExplanation({sim,execution,book:true,replay:false});
  assert.match(explanation.local,/\+\$8\.00/);
  assert.match(explanation.local,/\+\$9\.00/);
  assert.doesNotMatch(explanation.source,/保留|on hold/i);
  assert.equal(explanation.input,null);
  assert.match(sizeExplanation({sim,execution:compare(file),book:true}).source,/保留|on hold/i);
});
async function replayReceipts(file, quotes, overrides = {}) {
  const {replay} = await import('../extension/analysis.js');
  const candles = (rows,scale) => rows.map(([t,open,high,low,close,volume]) => ({time:t*scale,open,high,low,close,volume}));
  const asOf = quotes.perp[851][0];
  const sim = replay({spot:candles(quotes.spot.data.attributes.ohlcv_list,1000),perp:candles(quotes.perp,1),
    signalMode:'similar',holdMinutes:5,asOf,...overrides});
  const result = executionEstimate(sim,draft,parseExecutionEvidence(JSON.stringify(file),'bulk','SOL'),
    {venue:'bulk',symbol:'SOL',mode:'live',asOf});
  return {sim,result};
}
test('confirmed zero fills stay in the actual receipt sample when candle execution volume is zero', async () => {
  const file = fixtures.threeReceipts(), order = file.orders[2];
  Object.assign(order,{executedQuantity:'0',status:'expired',entryFills:[],exitFills:[],exitOrderId:null});
  Object.assign(order.costs,{exitOrderId:null,through:order.terminalAt});
  const quotes = fixtures.quotes('three');
  quotes.perp[382][5] = 0;
  const {sim,result} = await replayReceipts(file,quotes);
  assert.equal(sim.signals,3);
  assert.equal(sim.cases.length,2);
  assert.equal(result.count,2);
  assert.equal(result.excluded,1);
  assert.deepEqual(result.states.map(s=>s.unfilled),[1,1]);
  assert.deepEqual(result.estimates.map(s=>s.mean),['5','9']);
});
test('a verified zero-volume trade candle conflicts only with fills in its interval', async () => {
  const file = fixtures.threeReceipts();
  for (const barIndex of [82,83]) {
    const quotes = fixtures.quotes('three');
    quotes.perp[barIndex][5] = 0;
    const {result} = await replayReceipts(file, quotes);
    assert.equal(result.count,1);
    assert.equal(result.volumeConflict,1);
    assert.deepEqual(result.estimates.map(s => s.mean), ['6','0']);

    assert.equal((await replayReceipts(file, quotes, {priceBasis:'oracle'})).result.count,2);
    quotes.perp[barIndex][5] = null;
    assert.equal((await replayReceipts(file, quotes)).result.count,2);
  }
  // Orders need not fill in the candle in which they were submitted.
  const quotes = fixtures.quotes('three');
  for (const order of file.orders.slice(0,2)) {
    order.entryFills[0].time += 300_001;
    order.terminalAt += 300_000;
    order.deadline += 300_000;
    order.exitAt += 300_000;
    order.observedAt += 300_000;
    order.exitFills[0].time = order.exitAt;
    order.costs.through = order.exitAt;
  }
  quotes.perp[82][5] = 0;
  assert.equal((await replayReceipts(file,quotes,{holdMinutes:10})).result.count,1);
  quotes.perp[83][5] = 0;
  const {result} = await replayReceipts(file,quotes,{holdMinutes:10});
  assert.equal(result.count,0);
  assert.equal(result.volumeConflict,1);
});
test('receipt imports require an explicit account and public books remain account-independent', () => {
  const file = fixtures.threeReceipts();
  for (const account of [undefined,'',' wallet-A','wallet-A\nwallet-B']) {
    assert.throws(() => parseExecutionEvidence(JSON.stringify({...file,account}),'bulk','SOL'));
  }
  assert.equal(parseExecutionEvidence(JSON.stringify(file),'bulk','SOL').account,'wallet-A');
  assert.equal(parseExecutionEvidence(JSON.stringify(fixtures.hundredBooks()),'bulk','SOL').account,undefined);
});

test('resolved time and bracket receipts use their own final costs when the reference schedule is incomplete', async () => {
  const {parseCostSchedule} = await import('../extension/historical-costs.js');
  const file = fixtures.threeReceipts(), quotes = fixtures.quotes('three');
  const costSchedule = parseCostSchedule(JSON.stringify({version:1,venue:'bulk',symbol:'SOL',market:'SOL-USD',
    side:'long',scope:'Example',source:'Incomplete schedule',from:quotes.perp[0][0],to:fixtures.now,
    fundingAtBoundary:'after-trades',rates:[],funding:[],fx:[]}));
  for (const i of [82,382,702]) quotes.perp[i][2] = 105;
  for (const exitMode of ['time','bracket']) {
    const {sim,result} = await replayReceipts(file,quotes,{venue:'bulk',symbol:'SOL',costSchedule,
      exitMode,holdMinutes:exitMode === 'time' ? 5 : 10,targetPct:4,stopPct:4});
    assert.equal(sim.evaluated,0);
    assert.equal(sim.exclusions.cost,3);
    assert.equal(result.count,2);
    assert.deepEqual(result.estimates.map(r=>r.mean),['8','9']);
  }
  quotes.perp[82][3] = 95;
  const ambiguous = await replayReceipts(file,quotes,{venue:'bulk',symbol:'SOL',costSchedule,
    exitMode:'bracket',holdMinutes:10,targetPct:4,stopPct:4});
  assert.equal(ambiguous.sim.exclusions.ambiguous,1);
  assert.equal(ambiguous.result.count,1);
});

test('USDC receipts fix the USD notional at submission and convert only realized price P&L at exit', () => {
  for (const venue of ['pacifica','phoenix']) {
    const file = {...fixtures.threeReceipts(),venue};
    assert.equal(compare(file).count,0);
    const fix = (at,usdPerUnit) => ({currency:'USDC',at,observedAt:at,usdPerUnit,source:'Synthetic fixing'});
    file.fx = file.orders.filter(r=>r.quantity==='1').flatMap(r=>[fix(r.submittedAt,'2'),fix(r.exitAt,'3')]);
    const sizes = {notional:'200',compareNotional:'400'};
    const valued = () => compare(file,{},sizes);
    // P&L is denominated in USDC. A changed exchange rate on unchanged principal is not P&L.
    assert.deepEqual(valued().estimates.map(s=>s.mean),['24','27']);
    assert.equal(compare(file).count,0);
    file.orders[0].costs.postings.push({id:'receipt-fee',time:file.orders[0].exitAt,kind:'fee',signedUsd:'-2'});
    file.orders[0].costs.signedTotalUsd='-2';
    assert.equal(valued().estimates[0].mean,'23');
    file.fx[0].observedAt++;
    assert.equal(valued().unverifiedFx,1);
    assert.equal(valued().count,1);
    file.fx[0].observedAt--;
    file.fx[1].at++;
    file.fx[1].observedAt++;
    assert.equal(valued().unverifiedFx,1);
    assert.equal(valued().count,1);
    file.fx[1].at--;
    file.fx[1].observedAt=file.orders[0].observedAt+1;
    assert.equal(valued().count,1);
    file.fx.push({...file.fx[0],usdPerUnit:'4'});
    assert.throws(valued);
  }
});
