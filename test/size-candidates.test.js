import test from 'node:test';
import assert from 'node:assert/strict';
import { sizeCandidates, resolveSizeCandidate, sizeEntry, sizeEvidence } from '../extension/size-candidates.js';
import { decimal } from '../extension/decimal.js';

const input = {side:'long',entry:'100',stop:'90',liquidation:'75',position:'0',lossBudget:'100',
  dailyRemaining:'80',holdMinutes:15,carryBpsPerHour:'0',feeBps:'0',slippageBps:'0',liquidity:'20',step:'0.1'};
const scenario = changes => sizeCandidates({...input, ...changes});

test('reserve the held position before selecting distinct smaller and maximum sizes', () => {
  const fresh = scenario({});
  assert.deepEqual(fresh.candidates, [
    {id:'small',quantity:'4',notional:'400',loss:'40',fees:'0',carry:'0',remaining:'40'},
    {id:'large',quantity:'8',notional:'800',loss:'80',fees:'0',carry:'0',remaining:'0'},
  ]);
  assert.equal(fresh.budget, '80');
  const addition = scenario({position:'2'});
  assert.equal(addition.limit,'6');
  assert.deepEqual(addition.candidates.map(c => c.loss), ['50','80']);
  assert.equal(scenario({position:'8'}).reason, 'heldRisk');
  const short = scenario({side:'short',stop:'110',liquidation:'120',position:'-2'});
  assert.deepEqual(short, addition);
  assert.equal(scenario({position:'-1'}).reason,'reversal');
  assert.equal(scenario({position:'0.01'}).reason,'positionStep');
});

test('reserve carry on the held and proposed quantities for the whole holding period', () => {
  const extra = {carryBpsPerHour:'100',holdMinutes:60,step:'1'};
  const fresh = scenario(extra);
  assert.equal(fresh.limit, '7');
  assert.equal(fresh.candidates.at(-1).loss, '77');
  assert.equal(fresh.candidates.at(-1).remaining, '3');
  const held = scenario({...extra,position:'2'});
  assert.equal(held.limit,'5');
  assert.equal(held.candidates.at(-1).carry,'7');
  assert.equal(held.candidates.at(-1).loss,'77');
  assert.equal(scenario({...extra,position:'7',dailyRemaining:'76'}).reason,'heldRisk');
  assert.equal(scenario({...extra,holdMinutes:15,step:'0.1'}).limit,'7.8');
  assert.equal(scenario({...extra,carryBpsPerHour:'0.000000000000000000000000000001',holdMinutes:5}).limit,'7');
  assert.equal(scenario({...extra,carryBpsPerHour:'-100'}).status,'pending');
  assert.equal(scenario({...extra,holdMinutes:0.1}).status,'pending');
});

test('the selected candle retains its exact digits and rejects contradictory prices', () => {
  const exact='100.00000000000000001';
  const size = (candle,displayed=100) => scenario({entry:sizeEntry(candle,displayed),step:'1'});
  assert.equal(size({close:100}).limit,'8');
  assert.equal(size({close:100,closeExact:exact}).limit,'7');
  assert.equal(size({close:100,closeExact:exact}).candidates.at(-1).notional,'700.00000000000000007');
  for (const closeExact of ['101','invalid',null,0,'100.0000000000000000000000000000001'])
    assert.equal(size({close:100,closeExact}).status,'pending');
  assert.equal(size({close:99,closeExact:'100'}).status,'pending');
});

test('never round a small or one-ulp shortfall up to the next lot', () => {
  assert.equal(scenario({dailyRemaining:'0.999999999999999999999999999999'}).reason, 'belowStep');
  const one = scenario({lossBudget:'1.999999999999999999999999999999'});
  assert.equal(one.limit,'0.1');
  assert.deepEqual(one.candidates.map(c=>c.id),['small']);
  assert.equal(resolveSizeCandidate(one,'large'),null);
  const tiny = scenario({step:'0.000000000000000000000000000001',
    dailyRemaining:'0.000000000000000000000000000011'});
  assert.equal(tiny.limit,'0.000000000000000000000000000001');
  assert.equal(tiny.candidates[0].loss,'0.00000000000000000000000000001');
  assert.equal(scenario({step:'3',lossBudget:'59.999999999999999999'}).limit,'3');
});

test('deduct adverse slippage and actual execution fees on both new legs, existing exit once', () => {
  const r = scenario({feeBps:'100',slippageBps:'100',liquidity:'1',position:'1'});
  // Buy 101, sell 89.1. Incremental loss 11.9 + 1.901, held 10.9 + 0.891.
  assert.deepEqual(r.candidates.at(-1),{id:'large',quantity:'1',notional:'100',fees:'2.792',loss:'25.592',carry:'0',remaining:'54.408'});
  const short = scenario({side:'short',stop:'110',liquidation:'120',feeBps:'100',slippageBps:'100',liquidity:'1'});
  assert.equal(short.candidates.at(-1).loss,'14.201');
  assert.equal(scenario({feeBps:'0.000000000000000000000000000001',lossBudget:'1'}).status,'wait');
  assert.equal(scenario({feeBps:'1',slippageBps:'1'}).limit,'7.9');
});

test('zero allowance, insufficient depth, and missing or breached liquidation bounds never propose a size', () => {
  for (const [changes,reason] of [
    [{lossBudget:'0'},'noBudget'], [{dailyRemaining:'0'},'noBudget'], [{dailyRemaining:'-2'},'noBudget'],
    [{liquidity:'0.01'},'noLiquidity'], [{liquidity:'0'},'noLiquidity'],
    [{liquidation:null},'liquidation'], [{liquidation:'90'},'liquidation'],
    [{liquidation:'89.1',slippageBps:'100'},'liquidation'],
    [{side:'short',stop:'110',liquidation:'111',slippageBps:'100'},'liquidation'],
    [{stop:'100'},'stop'], [{stop:'101'},'stop'], [{stop:''},'stop'],
  ]) {
    const report = scenario(changes);
    assert.equal(report.reason,reason);
    assert.deepEqual(report.candidates,[]);
    assert.equal(resolveSizeCandidate(report,'small'),null);
  }
  const thin = scenario({liquidity:'0.29'});
  assert.equal(thin.limit,'0.2');
  assert.equal(thin.reason,'liquidity');
});

test('unverified fields and untrusted IDs cannot override the frozen local candidates', () => {
  for (const key of Object.keys(input)) {
    for (const bad of [null, undefined, NaN, '', 0, 'Infinity', '1e15', '0.0000000000000000000000000000001']) {
      assert.equal(scenario({[key]:bad}).status,'pending',key);
    }
  }
  for (const changes of [{feeBps:'-1'}, {slippageBps:'10000'}, {step:'0'}, {liquidity:'-3'}])
    assert.equal(scenario(changes).status,'pending');
  const r = scenario({});
  assert.equal(resolveSizeCandidate(r,'large'),r.candidates[1]);
  for (const id of ['pending','wait']) assert.deepEqual(resolveSizeCandidate(r,id),{id});
  for (const id of ['Large','small ','__proto__','constructor',1,null,{}, {id:'large',quantity:'99'}])
    assert.equal(resolveSizeCandidate(r,id),null);
  assert.equal(resolveSizeCandidate({...r,limit:'1000'},'large'),null);
  assert.throws(()=>{r.candidates[0].quantity='1000';},TypeError);
  assert.throws(()=>{r.candidates.push({id:'extra'});},TypeError);
});

test('every returned size obeys the lot, book and both USD bounds on a generated grid', () => {
  let count = 0;
  for (const side of ['long','short']) for (const step of ['0.01','0.3','1','3'])
    for (const liquidity of ['0','0.076','2','12.75']) for (const dailyRemaining of ['0','1','10.001','100'])
      for (const feeBps of ['0','3.5','100']) for (const slippageBps of ['0','24']) {
        const r = scenario({side,step,liquidity,dailyRemaining,feeBps,slippageBps,
          ...(side==='short' && {stop:'110',liquidation:'130'})});
        for (const c of r.candidates) {
          count++;
          assert.equal(decimal(c.quantity)%decimal(step),0n);
          assert.ok(decimal(c.quantity)>0n && decimal(c.quantity)<=decimal(liquidity));
          assert.ok(decimal(c.loss)<=decimal(dailyRemaining) && decimal(c.loss)<=decimal(input.lossBudget));
        }
      }
  assert.ok(count>100);
});

import { assistanceInput, assistanceSpec, validAssistance } from '../extension/assistance-contract.js';
test('the AI can choose only a listed candidate or withhold its choice, never change the amounts', () => {
  assert.equal(sizeEvidence(scenario({liquidity:'7.2'}),'0').upperBuffer,'at_least_10pct');
  assert.equal(sizeEvidence(scenario({liquidity:'7.3'}),'0').upperBuffer,'below_10pct');
  assert.equal(sizeEvidence(scenario({dailyRemaining:'0'}),'0'),null);
  assert.equal(sizeEvidence({...scenario({})},'0'),null);
  for (const count of [1,2]) {
    const values=sizeEvidence(scenario({liquidity:count===1?'0.1':'20'}),'0');
    const request=assistanceInput('size',values,'ja');
    assert.equal(request.scope,'mixed');
    assert.doesNotMatch(JSON.stringify(request), /80|30/);
    assert.deepEqual(request.facts.slice(4), count===1 ? ['limit_liquidity','upper_buffer_at_least_10pct'] :
      ['limit_budget','upper_buffer_none']);
    assert.equal(assistanceInput('size',{...values,limitReason:'unverified'},'ja'),null);
    assert.equal(assistanceSpec({...request,facts:request.facts.slice(0,4)}),null);
    assert.equal(assistanceSpec({...request,facts:request.facts.with(5,'money_100')}),null);
    const spec=assistanceSpec(request);
    const response={focus:'size_small',evidence:spec.required,caveat:spec.caveat[0],next:spec.next[0]};
    for (const focus of ['size_small','size_wait','size_pending']) assert.ok(validAssistance(request,{...response,focus}));
    assert.equal(validAssistance(request,{...response,focus:'size_large'}),count===2);
    assert.equal(validAssistance(request,{...response,focus:'size_unlisted'}),false);
    assert.equal(validAssistance(request,{...response,quantity:'99999'}),false);
  }
});
