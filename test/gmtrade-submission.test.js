import test from 'node:test';
import assert from 'node:assert/strict';
import {gmSubmission,gmSignature,gmPickerEligible} from '../extension/gmtrade-submission.js';
import {gmSubmissionConflict} from '../extension/gmtrade-match.js';
import {applyVerifiedPlans} from '../extension/verified-references.js';
import {compareExecution} from '../extension/plan-review.js';
import {indexPlanFills} from '../extension/plan-link.js';
import {captured,key,sig,owner,order,pool,position,start,plan} from '../scripts/gmtrade-submission-fixture.mjs';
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
