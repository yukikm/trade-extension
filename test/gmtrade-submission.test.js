import test from 'node:test';
import assert from 'node:assert/strict';
import {gmSubmission,gmSignature,gmPickerEligible} from '../extension/gmtrade-submission.js';
import {gmSubmissionConflict,matchesGmEstimate} from '../extension/gmtrade-match.js';
import {applyVerifiedPlans} from '../extension/verified-references.js';
import {compareExecution} from '../extension/plan-review.js';
import {indexPlanFills} from '../extension/plan-link.js';
import {captured,key,sig,owner,order,pool,position,start,plan} from '../scripts/gmtrade-submission-fixture.mjs';
import {base58,base58Bytes} from '../extension/solana-base58.js';
test('a GMTrade picker cannot restore a link after another tab changed it',()=>{
  assert.equal(gmPickerEligible(plan,owner),true);
  assert.equal(gmPickerEligible(plan,key(12)),false);
  for(const change of [{gmSubmissionRevision:'unlinked'},{entryReference:order},{gmSubmission:{order}}])
    assert.equal(gmPickerEligible({...plan,...change},owner),false);
});
test('GMTrade rival clicks are compared at block time precision without extending the proof window',async()=>{
  const r=await gmSubmission(plan,sig(1),captured().rpc);
  for (const [delta,conflict] of [[-900001,false],[-900000,true],[0,true],[1,true],[999,true],[1000,false]]) {
    const other={...plan,id:'native-rival',time:r.time+delta};
    assert.equal(gmSubmissionConflict(plan,[plan,other],r),conflict);
    assert.equal(gmSubmissionConflict(plan,[{...other,account:key(12)}],r),false);
    if(delta>0) await assert.rejects(gmSubmission(other,sig(1),captured().rpc));
  }
});
test('GMTrade finalized creation, signed rejection, complete fills and cancellation states',async()=>{
 for(const [opts,status,amount] of [[{},'accepted','0'],[{filled:1},'partial','100'],[{filled:2,terminal:1},'filled','200'],
   [{terminal:2},'canceled','0'],[{filled:1,terminal:2},'partialCanceled','100'],
   [{mutate:([t])=>t.meta.err={InstructionError:[0,'error']}},'rejected','0']]){
   const result=await gmSubmission(plan,sig(1),captured(opts).rpc);
   assert.deepEqual([result.status,result.order,result.requested,result.filled,result.remaining],[status,order,'200',amount,String(200-Number(amount))]);
 }
});
test('GMTrade scope, ambiguous submissions, missing evidence and partial transaction lists fail closed',async()=>{
 assert.equal(gmSignature('https://solscan.io/tx/'+sig(1)),sig(1));
 assert.equal(gmSignature('https://solscan.io/tx/'+sig(1)+'?cluster=devnet'),null);
 for(const change of [{account:key(12)},{side:'short'},{symbol:'BTC'},{time:start+1500}]){
   await assert.rejects(gmSubmission({...plan,...change},sig(1),captured().rpc));
 }
 const ambiguous=captured({mutate:([tx])=>tx.transaction.message.instructions.push(tx.transaction.message.instructions[0])});
 await assert.rejects(gmSubmission(plan,sig(1),ambiguous.rpc));
 const bad=captured({mutate:([tx])=>tx.meta.logMessages.splice(1,1)});
 await assert.rejects(gmSubmission(plan,sig(1),bad.rpc));
 const f=captured(),r=await gmSubmission(plan,sig(1),(m,p)=>m==='getSignaturesForAddress'?[]:f.rpc(m,p));
 assert.deepEqual([r.status,r.filled,r.remaining,r.incomplete],['accepted',null,null,true]);
});
test('multiple verified original TradeEvents form one scoped plan association for either import and competing claims are withheld',async()=>{
 const f=captured({filled:2,terminal:1});
 const r=await gmSubmission(plan,sig(1),f.rpc);
 for(const source of ['indexer','rpc']){
  const events=f.events.map((e,i)=>({...e,nativeEntryId:source+i,id:source+i,type:'gmtrade',...(source==='indexer'&&{signature:undefined,instruction:undefined,recordId:String(e.slot).padStart(12,'0')+'-Abcde-000001-000000-000001'})}));
  const p={position,id:'lifecycle',native:true,venue:'gmtrade',market:pool,symbol:'SOL',account:owner,side:'long',historySource:source,events};
  const view={open:[p],closed:[]},saved={...plan,gmSubmission:r};
  applyVerifiedPlans(view,[saved,{...saved,id:'native-conflict'}],{});
  assert.ok(events.every(e=>!e.planId));
  applyVerifiedPlans(view,[saved,{...plan,id:'native-late',time:r.time+999}],{});
  assert.ok(events.every(e=>!e.planId));
  applyVerifiedPlans(view,[saved],{});
  assert.ok(events.every(e=>e.planId===plan.id));
  const indexed=indexPlanFills(view,[saved],'live',new Map());
  assert.equal(indexed.get(p).get(saved.id).reason,undefined);
  assert.equal(compareExecution(p,saved,events).value.actual,'200');
 }
});

test('receipt matches only the order type actually observed at the GMTrade confirmation', async()=>{
  const limitPlan={...plan,capture:{...plan.capture,orderType:'limit'}};
  assert.equal((await gmSubmission(limitPlan,sig(1),captured({kind:6}).rpc)).status,'accepted');
  await assert.rejects(gmSubmission(limitPlan,sig(1),captured().rpc));
  await assert.rejects(gmSubmission(plan,sig(1),captured({kind:6}).rpc));
  await assert.rejects(gmSubmission({...plan,capture:{purpose:'open-or-increase'}},sig(1),captured().rpc));
});

test('a mismatched fee, oracle or SOL conversion with the same order stays unverified', async()=>{
  const fixture=captured({filled:1,terminal:2});
  const receipt=await gmSubmission(plan,sig(1),fixture.rpc);
  for (const change of [
    e=>{ e.fees.order.valueUsd='900'; },
    e=>{ e.fees.funding.atoms='777'; },
    e=>{ e.feeOracle.min='2'; },
    e=>{ e.executionUsd='999'; },
  ]) {
    const e=structuredClone(fixture.events[0]);
    Object.assign(e,{id:'indexer0',nativeEntryId:'indexer0',type:'gmtrade',signature:undefined,instruction:undefined,
      recordId:String(e.slot).padStart(12,'0')+'-Abcde-000001-000000-000001'});
    change(e);
    const p={position,native:true,venue:'gmtrade',market:pool,symbol:'SOL',account:owner,side:'long',historySource:'indexer',events:[e]};
    applyVerifiedPlans({open:[p],closed:[]},[{...plan,gmSubmission:receipt}],{});
    assert.equal(e.verifiedReference,undefined);
  }
});

test('manual GMTrade USD plan accepts exact finalized notional but never enables the click picker',async()=>{
  const manual={...plan,id:'manual',capture:undefined,inputUnit:'USD',inputValue:200,
    observation:{account:owner,fetchedAt:start-1},savedAt:start,validUntil:start+1,
    orderIntent:{...plan.capture,rawQuantity:'200.00'}};
  assert.equal(gmPickerEligible(manual,owner),false);
  assert.equal((await gmSubmission(manual,sig(1),captured().rpc)).requested,'200');
  await assert.rejects(gmSubmission({...manual,orderIntent:{...manual.orderIntent,rawQuantity:'201'}},sig(1),captured().rpc));
});

function estimate(inputUnit,rawQuantity,limitPrice) {
  return {...plan,id:'manual',capture:undefined,inputUnit,inputValue:Number(rawQuantity),
    observation:{account:owner,fetchedAt:start-1},savedAt:start,validUntil:start+1,
    orderIntent:{purpose:'open-or-increase',rawQuantity,...(limitPrice ? {orderType:'limit',limitPrice}:{orderType:'market'})}};
}
function linkedEstimate(saved,receipt,fixture) {
  const events=fixture.events.map((e,i)=>({...e,nativeEntryId:'native'+i,id:'native'+i,type:'gmtrade'}));
  const p={position,id:'lifecycle',native:true,venue:'gmtrade',market:pool,symbol:'SOL',account:owner,
    side:'long',historySource:'rpc',events};
  applyVerifiedPlans({open:[p],closed:[]},[{...saved,gmSubmission:receipt}],{});
  return events.some(e=>e.verifiedReference || e.planId);
}

test('manual GMTrade submission checks aggregate SOL and every execution limit before registration and on import',async()=>{
  const fixture=captured({filled:2,terminal:1,kind:6});
  const saved=estimate('SOL','2.00','100');
  const receipt=await gmSubmission(saved,sig(1),fixture.rpc);
  assert.equal(confirmed(saved),true);
  function confirmed(p){return linkedEstimate(p,receipt,fixture);}
  assert.equal(confirmed(estimate('USD','200','101')),true);
  for(const p of [estimate('SOL','0.01','20'),estimate('USD','200','20'),estimate('SOL','0.01','100'),
    estimate('SOL','3','100'),estimate('SOL','2','99.999999999999999999'),estimate('USD','199','100')]) {
    await assert.rejects(gmSubmission(p,sig(1),fixture.rpc));
    assert.equal(confirmed(p),false);
  }
  // The average price is exactly at the limit. One worse fill still holds.
  const split=structuredClone(receipt);
  for(const [f,price] of [[split.fills[0],99],[split.fills[1],101]]) {
    f.economics.executionUsd=String(price);
    f.price='0.'+String(price).padStart(9,'0');
  }
  for(const side of ['long','short']) assert.equal(matchesGmEstimate({...saved,side},split),false);
  for(const symbol of ['ETH','BTC']) {
    assert.equal(matchesGmEstimate({...saved,symbol,inputUnit:symbol},receipt),false);
    assert.equal(matchesGmEstimate({...estimate('USD','200','101'),symbol},receipt),false);
  }
});

test('manual GMTrade holds unavailable or partial SOL evidence while matching an explicit partial USD submission',async()=>{
  const saved=estimate('SOL','1');
  for(const opts of [{},{filled:1},{filled:1,terminal:2},{terminal:2}]) {
    const fixture=captured(opts);
    await assert.rejects(gmSubmission(saved,sig(1),fixture.rpc));
    const usd=estimate('USD','200');
    const receipt=await gmSubmission(usd,sig(1),fixture.rpc);
    assert.equal(matchesGmEstimate(saved,receipt),false);
    if(opts.filled) {
      assert.equal(linkedEstimate(saved,receipt,fixture),false);
      assert.equal(linkedEstimate(usd,receipt,fixture),true);
    }
  }
  await assert.rejects(gmSubmission(estimate('USD','200','100'),sig(1),captured({kind:6}).rpc));
});

// Keep the instruction clock and the public transaction clock consistent
// so only ordering across successful transactions can reject this history.
function shiftClock(tx,seconds,terminal=false) {
  const ix=tx.meta.innerInstructions[0].instructions[0];
  const bytes=Buffer.from(base58Bytes(ix.data,32000));
  tx.blockTime+=seconds;
  bytes.writeBigInt64LE(BigInt(tx.blockTime),terminal?24:16+240);
  ix.data=base58(bytes);
}

test('GMTrade requires chronological fills and removal in RPC history and saved associations',async()=>{
  const saved=estimate('SOL','2','100'), spec={filled:2,terminal:1,kind:6};
  for(const mutate of [
    txs=>shiftClock(txs[1],2),
    txs=>shiftClock(txs[3],-2,true),
  ]) await assert.rejects(gmSubmission(saved,sig(1),captured({...spec,mutate}).rpc));
  const canceled=captured({filled:1,terminal:2,mutate:txs=>shiftClock(txs[2],-2,true)});
  for(const p of [estimate('USD','200'),plan]) await assert.rejects(gmSubmission(p,sig(1),canceled.rpc));

  const valid=captured(spec);
  const original=await gmSubmission(saved,sig(1),valid.rpc);
  assert.equal(original.terminal.time,start+4000);
  assert.equal(original.terminal.slot,104);
  for(const change of [
    r=>{r.fills[0].time+=2000;},
    r=>{r.terminal.time-=2000;},
    r=>{r.terminal.slot=102;},
    r=>{delete r.terminal.time;},
  ]) {
    const receipt=structuredClone(original);
    change(receipt);
    const events=structuredClone(valid.events);
    events[0].time=receipt.fills[0].time;
    assert.equal(matchesGmEstimate(saved,receipt),false);
    assert.equal(linkedEstimate(saved,receipt,{events}),false);
  }
  const tied=captured({...spec,mutate:txs=>{
    shiftClock(txs[1],1);
    shiftClock(txs[3],-1,true);
  }});
  const receipt=await gmSubmission(saved,sig(1),tied.rpc);
  assert.equal(receipt.status,'filled');
  assert.equal(receipt.fills[0].time,receipt.fills[1].time);
  assert.equal(receipt.fills[1].time,receipt.terminal.time);
  tied.events[0].time=receipt.fills[0].time;
  assert.equal(linkedEstimate(saved,receipt,tied),true);
});
