import test from 'node:test';
import assert from 'node:assert/strict';
import {gmSubmission,gmSignature} from '../extension/gmtrade-submission.js';
import {applyVerifiedPlans} from '../extension/verified-references.js';
import {compareExecution} from '../extension/plan-review.js';
import {indexPlanFills} from '../extension/plan-link.js';
import {captured,key,sig,owner,order,pool,position,start,plan} from '../scripts/gmtrade-submission-fixture.mjs';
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
  applyVerifiedPlans(view,[saved],{});
  assert.ok(events.every(e=>e.planId===plan.id));
  const indexed=indexPlanFills(view,[saved],'live',new Map());
  assert.equal(indexed.get(p).get(saved.id).reason,undefined);
  assert.equal(compareExecution(p,saved,events).value.actual,'200');
 }
});
