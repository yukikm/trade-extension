import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from '../extension/analysis.js';
import { freezePlanEvidence, packEvidence, readOriginalPlan, reproducePlan } from '../extension/plan-evidence.js';
import { captureBook, encodeRecordedBooks, recordedEvidence, restoreRecordedBooks } from '../extension/public-book-archive.js';
import { decimal } from '../extension/decimal.js';
import { createLiveService } from '../extension/live-worker.js';
import { archiveCostSchedule,parseCostSchedule } from '../extension/historical-costs.js';
import { executionEstimate } from '../extension/execution-estimate.js';
import { holdoutFixture } from './fixtures/holdout.js';
import { parseExecutionEvidence } from '../extension/execution-evidence.js';

const bar=300000, start=Date.UTC(2026,11,1), until=start+104*bar;
const rows=Array.from({length:104},(_,i)=>({time:start+i*bar,open:100,high:102,low:99,close:101,volume:12,
  availableAt:start+(i+1)*bar,revision:'first',availabilityBasis:'published'}));
const market={exchange:'bulk',symbol:'SOL',mode:'live',priceBasis:'trade',until,retrievedAt:until,
  fetchedAt:until+100,spotFetchedAt:until+200,perpFetchedAt:until+100,
  spotSource:'Spot feed',perpSource:'Perp feed',spot:rows.filter((_,i)=>i!==15),perp:rows};
const settings={side:'long',notional:100,compareNotional:50,signalMode:'threshold',thresholdPct:0,
  exitMode:'time',holdMinutes:5,feeBps:1,slippageBps:1,carryBpsPerHour:1};

test('frozen inputs preserve revisions, original decisions including gaps, individual costs and totals',async()=>{
  const data=structuredClone(market);
  data.spot.push({...rows[0],close:999,high:999,availableAt:until+1,revision:'future'});
  const sim=replay({...settings,...data,asOf:until});
  const evidence=await freezePlanEvidence(data,sim,settings,until,4);
  data.perp[1].close=404;
  const plan={venue:'bulk',symbol:'SOL',reproduction:evidence};
  const checked=await reproducePlan(plan);
  assert.equal(checked.state,'matched');
  assert.ok(checked.original.decisions.some(r=>r.reason==='missingSpot'));
  assert.equal(checked.original.cases.length,sim.evaluated);
  assert.equal(checked.original.cases[0].cashflows.entryFee,sim.cases[0].cashflows.entryFee);
  assert.equal(checked.original.current.totalExact,sim.current.totalExact);
  assert.equal(checked.market.perp[1].close,101);
  assert.equal(checked.market.spot.some(b=>b.revision==='future'),false);
  assert.equal((await readOriginalPlan(undefined)).state,'deleted');
  assert.equal((await readOriginalPlan({version:1})).state,'legacy');
  const changed=structuredClone(plan);
  changed.reproduction.market.sha256='0'.repeat(64);
  assert.equal((await reproducePlan(changed)).state,'damaged');
  changed.reproduction={...evidence,inputs:{...settings,feeBps:50}};
  assert.equal((await reproducePlan(changed)).state,'mismatch');
});
test('manual panel save and actual order capture carry the same immutable evidence across service restart',async()=>{
  const records=[], storage=new Map(), now=until+5000;
  const session={get:async k=>({[k]:structuredClone(storage.get(k))}),set:async obj=>{for(const [k,v] of Object.entries(obj))storage.set(k,structuredClone(v));},remove:async k=>storage.delete(k)};
  const options={clock:()=>now,session,load:async()=>market,fetcher:async()=>new Response('',{status:503}),
    savePlan:async p=>records.push(structuredClone(p)),readSimilar:async()=>({similarEvidenceState:'unavailable'})};
  const service=createLiveService(options),scope='9:document';
  await service.refresh('bulk',scope);
  const {estimate}=await service.estimate('bulk',scope,{...settings,unit:'USD',value:100,compareRatio:.5,entryPrice:100,
    targetPct:5,stopPct:2,revision:7});
  const resumed=createLiveService(options);
  await resumed.save(scope,estimate.id);
  await resumed.capture('bulk',scope,{eventId:crypto.randomUUID(),estimateId:estimate.id,clickedAt:now,account:'11111111111111111111111111111111',
    pdaIndex:0,subaccount:0,side:'long',unit:'USD',value:100,purpose:'open'});
  assert.equal(records.length,2);
  assert.equal(records[0].revision,7);
  assert.deepEqual(records[0].reproduction,records[1].reproduction);
  const checked=await reproducePlan(records[1]);
  assert.equal(checked.state,'matched');
  assert.equal(checked.original.evaluated,records[0].evaluated);
  assert.ok(checked.original.cases.length);
  const next = await resumed.estimate('bulk',scope,{...settings,unit:'USD',value:100,compareRatio:.5,
    entryPrice:100,targetPct:5,stopPct:2,revision:8});
  await resumed.save(scope,next.estimate.id);
  const original = await readOriginalPlan(records.at(-1));
  for (const key of ['fetchedAt','spotFetchedAt','perpFetchedAt'])
    assert.equal(original.market[key],market[key]);
});
test('embedded file reproduces the actual depth model and mismatched file fingerprints are refused',async()=>{
  const sim=replay({...settings,...market,asOf:until});
  const json=JSON.stringify({version:1,venue:'bulk',symbol:'SOL',source:'Synthetic archive',rows:rows.map(({time})=>({
    time,observedAt:time,bids:[['99','100']],asks:[['101','100']],markLow:99,markHigh:102}))});
  const evidence=parseExecutionEvidence(json,'bulk','SOL');
  const execution=executionEstimate(sim,settings,evidence,{venue:'bulk',symbol:'SOL',asOf:until,mode:'live'});
  const original={venue:'bulk',symbol:'SOL',execution,executionFile:await packEvidence(json),
    reproduction:await freezePlanEvidence(market,sim,settings,until,'dashboard-input')};
  assert.equal((await reproducePlan(original)).depth,'matched');
  const other=await packEvidence(json.replace('Synthetic archive','Different archive'));
  original.executionFile={...other,sha256:original.executionFile.sha256};
  assert.equal((await reproducePlan(original)).depth,'damaged');
});

test('a saved v2 order source replays its two original sizes and windows after the active input changes',async()=>{
  const draft={...settings,holdMinutes:15,compareNotional:200};
  const fixture=holdoutFixture(start);
  const doc=JSON.stringify(fixture.orders), opts={venue:'bulk',symbol:'SOL',asOf:until,mode:'live'};
  const sim=replay({...draft,...market,...opts});
  const execution=executionEstimate(sim,draft,parseExecutionEvidence(doc,'bulk','SOL'),opts);
  assert.ok(execution.count>0 && execution.version===2 && execution.costBasis==='order');
  const plan={venue:'bulk',symbol:'SOL',execution,executionFile:await packEvidence(doc),
    reproduction:await freezePlanEvidence(market,sim,draft,until,'order-snapshot')};
  plan.reproduction.executionFingerprint=plan.executionFile.sha256;
  fixture.orders.windows[0].orders[0].feeCashUsd='2';
  assert.equal((await reproducePlan(plan)).depth,'matched');
  plan.executionFile=await packEvidence(JSON.stringify(fixture.orders));
  assert.equal((await reproducePlan(plan)).depth,'damaged');
});

test('automatic USD plans reproduce original book observations and missing intervals after the archive changes',async()=>{
  const options={venue:'bulk',symbol:'SOL',asOf:until,mode:'live'};
  const sim=replay({...settings,...market,...options});
  const observations=rows.map(({time})=>captureBook('bulk','SOL',time-1000,[{
    observedAt:time-1100,observedAtNs:String(BigInt(time-1100)*1000000n),fetchedAt:time-500,source:'public book fixture',
    levels:[[[decimal('99.00000000000000000012'),decimal(100)]],[[decimal(101),decimal(100)]]]
  }]));
  const evidence=recordedEvidence('bulk','SOL',observations,until);
  const result=executionEstimate(sim,settings,evidence,options);
  assert.equal(result.automatic,true);
  assert.equal(result.count,0); // No verified interval marks on this source.
  const source=encodeRecordedBooks('bulk','SOL',until,observations);
  const copy=restoreRecordedBooks(source,'bulk','SOL',until);
  assert.equal(copy.rows.get(start).bids[0][0],decimal('99.00000000000000000012'));
  assert.throws(()=>restoreRecordedBooks(source,'bulk','BTC',until));
  const plan={...options,execution:result,executionFile:await packEvidence(source),
    reproduction:await freezePlanEvidence(market,sim,settings,until,'recorded')};
  plan.reproduction.executionFingerprint=plan.executionFile.sha256;
  observations[0].bookGap='stale';
  assert.equal((await reproducePlan(plan)).depth,'matched');
  plan.executionFile=await packEvidence(encodeRecordedBooks('bulk','SOL',until,observations));
  assert.equal((await reproducePlan(plan)).depth,'damaged');
});

test('replay and depth reuse the exact historical fee rows, with missing windows kept outside the evaluated set',async()=>{
  const from=start+24*bar, to=until;
  const input={version:1,venue:'bulk',market:'SOL-USD',symbol:'SOL',scope:'fixture',source:'first terms',side:'long',
    from,to,fundingAtBoundary:'before-trades',funding:[],fx:[],rates:['entry','exit','borrowing'].map(kind=>({
      kind,from,to,perUsd:'0.001',currency:'USD',basis:'published',inPrice:false,source:'fee series'}))};
  const costs=parseCostSchedule(JSON.stringify(input));
  const options={venue:'bulk',symbol:'SOL',asOf:until,mode:'live',costSchedule:costs};
  const sim=replay({...settings,...market,...options});
  const source=JSON.stringify({version:1,venue:'bulk',symbol:'SOL',source:'Synthetic depth',rows:rows.map(({time})=>({
    time,observedAt:time,bids:[['99','100']],asks:[['101','100']],markLow:99,markHigh:102}))});
  const result=executionEstimate(sim,settings,parseExecutionEvidence(source,'bulk','SOL'),options);
  const p={...options,costSchedule:archiveCostSchedule(costs),execution:result,executionFile:await packEvidence(source),
    reproduction:await freezePlanEvidence(market,sim,settings,until,'dashboard',costs)};
  const replayed=await reproducePlan(p);
  assert.deepEqual([replayed.state,replayed.depth],['matched','matched']);
  assert.ok(replayed.original.decisions.some(r=>r.reason==='cost'));
  assert.ok(replayed.original.decisions.some(r=>r.reason==='evaluated'));
  assert.deepEqual(replayed.original.costEvidence,sim.costEvidence);
  p.costSchedule.rates[0].perUsd='0.1';
  assert.equal((await reproducePlan(p)).state,'damaged');
});

test('thirty tab receipts share immutable evidence, restore after restart and release final references under the 10-MiB limit',async t=>{
  const storage=new Map(), saved=[];
  let bytes=0, peak=0;
  const size=(k,v)=>Buffer.byteLength(k)+Buffer.byteLength(JSON.stringify(v));
  const session={
    getKeys:async()=>[...storage.keys()],
    get:async k=>({[k]:structuredClone(storage.get(k))}),
    set:async items=>{
      const delta=Object.entries(items).reduce((n,[k,v])=>n+size(k,v)-(storage.has(k)?size(k,storage.get(k)):0),0);
      if (bytes+delta>10*1024*1024) throw Error('session quota exceeded');
      bytes+=delta; peak=Math.max(peak,bytes);
      for (const [k,v] of Object.entries(items)) storage.set(k,structuredClone(v));
    },
    remove:async k=>{if (storage.has(k)) bytes-=size(k,storage.get(k)); storage.delete(k);},
  };
  const now=until+5000;
  let seed=42;
  const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32;};
  const marketBars=()=>Array.from({length:864},(_,i)=>{
    const time=until-(864-i)*bar, open=100+rand()*20, close=100+rand()*20;
    return {time,availableAt:time+bar,open,close,low:Math.min(open,close)-rand(),
      high:Math.max(open,close)+rand(),volume:10+rand()*900,availabilityBasis:'published'};
  });
  const load=async(venue,{symbol})=>({...market,exchange:venue,symbol,spot:marketBars(),perp:marketBars()});
  const options={clock:()=>now,session,load,fetcher:async()=>new Response('',{status:503}),
    savePlan:async p=>saved.push(p),readSimilar:async()=>({})};
  const service=createLiveService(options);
  const draft={...settings,unit:'USD',value:100,compareRatio:.5,entryPrice:100,targetPct:5,stopPct:2};
  const ids=[];
  const forMarket=(venue,symbol)=>['phoenix','jupiter'].includes(venue)?{...draft,unit:symbol,value:1}:draft;
  for (const venue of ['bulk','pacifica','phoenix','jupiter','gmtrade']) for (const symbol of ['SOL','BTC','ETH']) {
    const tabs=[ids.length+1,ids.length+2];
    for (const tab of tabs) {
      const scope=tab+':document';
      await service.refresh(venue,scope,symbol);
      const {estimate}=await service.estimate(venue,scope,forMarket(venue,symbol),symbol);
      ids.push([scope,estimate.id,venue,symbol]);
    }
    const records=tabs.map(id=>storage.get('perp-atlas/live/'+id+'/pending').value);
    assert.deepEqual(records[0].reproduction.sessionParts,records[1].reproduction.sessionParts);
    assert.equal(records[0].reproduction.market,undefined);
  }
  assert.ok(peak<10*1024*1024);
  t.diagnostic('Peak serialized session bytes: '+peak);
  const restored=createLiveService({...options,load:()=>{throw Error('Unexpected network fetch');}});
  for (const [scope,id,venue,symbol] of ids) {
    await restored.save(scope,id);
    assert.equal((await reproducePlan(saved.at(-1))).state,'matched');
    const r=await restored.estimate(venue,scope,forMarket(venue,symbol),symbol);
    await restored.save(scope,r.estimate.id);
    assert.equal(saved.at(-1).reproduction.market.sha256,saved.at(-2).reproduction.market.sha256);
    await restored.closeTab(scope.split(':')[0]);
  }
  assert.equal([...storage.keys()].filter(k=>k.startsWith('perp-atlas/public-history/')).length,15);
  assert.equal([...storage.keys()].filter(k=>k.includes('pending-evidence')).length,0);
});
