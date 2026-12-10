import test from 'node:test';
import assert from 'node:assert/strict';
import {gmSubmission,gmSignature} from '../extension/gmtrade-submission.js';
import {base58,base58Bytes} from '../extension/solana-base58.js';
import {applyVerifiedPlans} from '../extension/verified-references.js';
import {indexPlanFills} from '../extension/plan-link.js';
import {decodeGmtradeTransaction} from '../extension/gmtrade.js';
import fixture from '../scripts/gmtrade-rpc-fixture.cjs';
const program='Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo',authority='8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF',
 store='CTDLvGGXnoxvqLyTpGzdGLg9pD6JexKxKXSV8tqqo8bN',
 mint='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',market='CJg17Dn4xgUyEW3gKSSyteNw7LhP1o9pzm9eLtvuNjkQ',
 pool='6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc';
const key=n=>base58(Buffer.alloc(32,n)),sig=n=>base58(Buffer.alloc(64,n));
const owner=key(3),position=key(4),order=key(1),start=Date.UTC(2026,11,1);
const plan={id:'native-id',dataMode:'live-order',mode:'live',venue:'gmtrade',symbol:'SOL',account:owner,side:'long',
 capture:{purpose:'open-or-increase'},inputUnit:'SOL',time:start};

function transaction(id,keys,ix=[],inner=[],logs=[]) {
 return {blockTime:start/1000+id,slot:100+id,version:'legacy',transaction:{signatures:[sig(id)],message:{
   accountKeys:keys,instructions:ix,header:{numRequiredSignatures:1}}},meta:{err:null,innerInstructions:inner,logMessages:logs}};
}
function captured({filled=0,terminal,mutate=()=>{}}={}) {
 const created=Buffer.alloc(113);Buffer.from('e001e53ffe3cbe9f','hex').copy(created);
 created.writeBigInt64LE(BigInt(start/1000+1),8);
 for(const [at,k] of [[16,store],[48,order],[81,position]]) Buffer.from(base58Bytes(k,44)).copy(created,at);
 created[80]=1;
 const data=Buffer.alloc(82);Buffer.from('c89d03b603a4a2f0','hex').copy(data);data[40]=3;data[75]=1;
 const size=200n*10n**20n;
 data.writeBigUInt64LE(size%(1n<<64n),59);data.writeBigUInt64LE(size>>64n,67);
 const keys=[owner,program,store,market,key(8),order,position,mint,authority];
 const create=transaction(1,keys,[{programIdIndex:1,accounts:[0,0,2,3,4,5,6,7,7],data:base58(data)}],[],
  ['Program '+program+' invoke [1]','Program data: '+created.toString('base64'),'Program '+program+' success']);
 const txs=[create],events=[];
 for(let i=1;i<=filled;i++) {
   const original=fixture.tx(i+1,i-1,i,100);const ix=original.meta.innerInstructions[0].instructions[0];
   const wire=Buffer.from(base58Bytes(ix.data,32000));
   Buffer.from(base58Bytes(store,44)).copy(wire,16+48);Buffer.from(base58Bytes(order,44)).copy(wire,16+176);wire.writeBigInt64LE(BigInt(start/1000+i+1),16+240);
   const tx=transaction(i+1,[program,authority],[],[{index:0,instructions:[{programIdIndex:0,accounts:[1],data:base58(wire)}]}]);
   txs.push(tx);events.push(...decodeGmtradeTransaction(tx).events);
 }
 if(terminal) {
   const n=txs.length+1,bytes=Buffer.alloc(174);Buffer.from('e445a52e51cb9a1d549b798ef0eb9017','hex').copy(bytes);
   bytes.writeBigInt64LE(BigInt(start/1000+n),24);bytes.writeBigUInt64LE(BigInt(100+n),32);
   for(const [at,k] of [[40,store],[72,order],[105,pool],[137,owner]]) Buffer.from(base58Bytes(k,44)).copy(bytes,at);
   bytes[104]=3;bytes[169]=terminal;
   txs.push(transaction(n,[program,authority],[],[{index:0,instructions:[{programIdIndex:0,accounts:[1],data:base58(bytes)}]}]));
 }
 mutate(txs);
 const refs=txs.map(tx=>({signature:tx.transaction.signatures[0],slot:tx.slot,err:tx.meta.err,confirmationStatus:'finalized'})).reverse();
 return {events,rpc:async(method,params)=>method==='getSignaturesForAddress'?refs:txs.find(t=>t.transaction.signatures[0]===params[0])};
}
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
  const events=f.events.map((e,i)=>({...e,nativeEntryId:source+i,id:source+i,type:'gmtrade'}));
  const p={position,id:'lifecycle',native:true,venue:'gmtrade',market:pool,symbol:'SOL',account:owner,side:'long',historySource:source,events};
  const view={open:[p],closed:[]},saved={...plan,gmSubmission:r};
  applyVerifiedPlans(view,[saved,{...saved,id:'native-conflict'}],{});
  assert.ok(events.every(e=>!e.planId));
  applyVerifiedPlans(view,[saved],{});
  assert.ok(events.every(e=>e.planId===plan.id));
  const indexed=indexPlanFills(view,[saved],'live',new Map());
  assert.equal(indexed.get(p).get(saved.id).reason,undefined);
 }
});
