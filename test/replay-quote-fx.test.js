import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from '../extension/analysis.js';
import { archiveCostSchedule, expandReplayCosts, parseCostSchedule } from '../extension/historical-costs.js';

const minute = 60_000, entryTime = 25*minute, exitTime = 40*minute, asOf = 60*minute;
const timestamps = Array.from({length:12}, (_,i)=>i*5*minute);
const candle = (time,price) => ({time,open:price,high:price,low:price,close:price,volume:1});
const originalRates = [
  {at:entryTime,currency:'USDC',usdPerUnit:'2',source:'Entry fixing'},
  {at:exitTime,currency:'USDC',usdPerUnit:'3',source:'Exit fixing'},
];
function run(venue, fx, { side='long', exitPrice=110, entryExact, exitExact, slippageBps=0,
  market, scheduleSide=side, fee='-0.01' }={}) {
  const baseRate={from:0,to:asOf,currency:'USD',inPrice:false,basis:'published',source:'Schedule'};
  const raw={version:1,venue,symbol:'SOL',market:venue==='bulk'?'SOL-USD':'SOL',side:scheduleSide,scope:'Linear',
    from:0,to:asOf,source:'Public file',fundingAtBoundary:'after-trades',
    rates:[{...baseRate,kind:'entry',perUsd:fee},{...baseRate,kind:'exit',perUsd:fee},
      {...baseRate,kind:'borrowing',perUsd:'0'}],funding:[],fx};
  const schedule = parseCostSchedule(JSON.stringify(raw));
  const opts = {venue,symbol:'SOL',market,side,thresholdPct:0.5,holdMinutes:15,notional:100,compareNotional:200,
    slippageBps,feeBps:95,carryBpsPerHour:60,asOf,
    spot:timestamps.map(t=>candle(t,t===15*minute ? (side==='long'?101:99):100)),
    perp:timestamps.map(t=>({...candle(t,t===exitTime?exitPrice:100),
      ...(t===entryTime && entryExact && {openExact:entryExact}), ...(t===exitTime && exitExact && {openExact:exitExact})}))};
  return { result:replay({...opts,costSchedule:schedule}),opts,schedule };
}

test('linear USDC replay fixes the base quantity at entry FX and converts only realized native P&L at exit', () => {
  for (const venue of ['pacifica','phoenix']) for (const side of ['long','short']) {
    const {result,schedule} = run(venue,originalRates,{side,exitPrice:side==='long'?110:90});
    assert.equal(result.evaluated,1);
    const r=result.costEvidence[0], current=r.current;
    assert.equal(current.inputs.quantity,'0.5'); assert.equal(current.inputs.entryQuote,'50');
    assert.deepEqual(current.inputs.entryFx,originalRates[0]); assert.deepEqual(current.grossFx,originalRates[1]);
    assert.equal(current.inputs.exitValue,side==='long'?'165':'135');
    assert.equal(current.grossNative,'5'); assert.equal(current.gross,'15');
    assert.equal(result.cases[0].cashflows.gross,'15');
    assert.equal(result.cases[0].cashflows.net,side==='long'?'12.35':'12.65');
    assert.equal(result.cases[0].comparisonAmount,side==='long'?'24.7':'25.3');
    const restored=expandReplayCosts(current,parseCostSchedule(JSON.stringify(archiveCostSchedule(schedule))),entryTime,exitTime);
    assert.equal(restored.net,current.net); assert.deepEqual(restored.grossFx,current.grossFx);
  }
});

test('missing or wrong-scope FX holds net and preserves native evidence and known entry fees', () => {
  for (const [fx, native, quantity] of [
    [[originalRates[0]],'5','0.5'], [[originalRates[1]],null,null],
    [[originalRates[0],{...originalRates[1],at:exitTime+1}],'5','0.5'],
  ]) {
    const {result,schedule} = run('pacifica',fx);
    const c=result.costEvidence[0].current;
    assert.equal(result.evaluated,0); assert.equal(result.exclusions.cost,1);
    assert.equal(c.inputs.usd,'100'); assert.equal(c.inputs.quantity,quantity);
    assert.equal(c.grossNative,native); assert.equal(c.gross,null); assert.equal(c.net,null);
    assert.equal(c.inputs.exitValue,null); assert.equal(c.knownCash,'-1');
    assert.ok(c.gaps.includes('fx'));
    assert.equal(expandReplayCosts(c,schedule,entryTime,exitTime).net,null);
  }
  const wrong=run('phoenix',originalRates,{market:'ETH'}).result.costEvidence[0].current;
  assert.equal(wrong.inputs.market,'ETH'); assert.equal(wrong.inputs.entryFx,null); assert.equal(wrong.knownCash,'0');
  assert.ok(wrong.gaps.includes('scope')); assert.equal(wrong.grossFx,null);
  const {result,schedule}=run('phoenix',[originalRates[0]],{exitPrice:100,fee:'0'});
  const flat=result.costEvidence[0].current;
  assert.equal(flat.grossNative,'0'); assert.equal(flat.knownCash,'0'); assert.equal(flat.net,null);
  assert.equal(expandReplayCosts(flat,schedule,entryTime,exitTime).net,null);
  assert.equal(run('phoenix',[originalRates[1]],{exitPrice:100,fee:'0'}).result.costEvidence[0].current.grossNative,'0');
});

test('tiny native movements survive binary64 rendering and USD replay keeps its manual basis', () => {
  const {result}=run('pacifica',originalRates,{exitPrice:100,entryExact:'100',exitExact:'100.000000000000000001',fee:'0'});
  assert.equal(result.evaluated,1);
  assert.equal(result.costEvidence[0].current.grossNative,'0.0000000000000000005');
  assert.equal(result.cases[0].cashflows.gross,'0.0000000000000000015');
  const bulk=run('bulk',[],{slippageBps:'3.5',fee:'0'});
  const manual=replay({...bulk.opts,feeBps:0,carryBpsPerHour:0});
  assert.equal(bulk.result.cases[0].cashflows.gross,manual.cases[0].cashflows.gross);
  assert.equal(bulk.result.cases[0].comparisonAmount,manual.cases[0].comparisonAmount);
});
