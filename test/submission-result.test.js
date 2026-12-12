import test from 'node:test';
import assert from 'node:assert/strict';
import { competingReference } from '../extension/order-intent.js';
import { orderHistoryCandidates } from '../extension/order-history-candidates.js';
import { verifyResult, watchablePlan } from '../extension/submission-result.js';
import * as jupiter from '../scripts/jupiter-receipt-fixture.mjs';
import * as gm from '../scripts/gmtrade-submission-fixture.mjs';

// All account responses and finalized RPC records are generated locally.
const at = Date.UTC(2026,6,1), owner = jupiter.pk(3);
const base = {mode:'live', dataMode:'live-order', time:at, symbol:'SOL', side:'long', account:owner};
function saved(p,terms,unit='SOL') {
  return {...p,id:'saved',capture:undefined,inputUnit:unit,inputValue:Number(terms.rawQuantity),
    savedAt:p.time,validUntil:p.time+5000,observation:{account:p.account,fetchedAt:p.time-1},orderIntent:terms};
}
const trade = {purpose:'open',orderType:'market',rawQuantity:'3'};
const pacifica = saved({...base,venue:'pacifica'},trade);
const phoenix = saved({...base,venue:'phoenix',subaccount:'PDA 0 / 0'},trade);
const notice = (value,time=at) => ({value,activatedAt:time+500,seenAt:time+6000});
const orderId = '12345678901234567890';

test('only account-scoped saved entry estimates without existing or withdrawn links are watchable',()=>{
  assert.ok(watchablePlan(pacifica));
  assert.ok(watchablePlan(phoenix));
  assert.ok(watchablePlan({...pacifica,orderIntent:{...trade,orderType:'limit',limitPrice:'10'}}));
  for (const patch of [{mode:'demo'},{venue:'bulk'},{observation:{account:jupiter.pk(8),fetchedAt:at}},
    {savedAt:at-1},{validUntil:at},{capture:trade},{orderIntent:null},{orderIntent:{...trade,purpose:'reduce'}},
    {orderIntent:{...trade,orderType:'limit'}},{entryReference:orderId},{gmSubmission:{}},{jupiterReceipt:{}},
    {pacificaOrderRevision:'removed'},{phoenixOrderRevision:'removed'},{gmSubmissionRevision:'removed'},
    {jupiterReceiptRevision:'removed'}]) assert.equal(watchablePlan({...pacifica,...patch}),false,JSON.stringify(patch));
  assert.equal(watchablePlan({...phoenix,subaccount:'PDA 1 / 0'}),false);
});

test('invalid ticket times and malformed identifiers are rejected before an account lookup',async()=>{
  const n = notice(orderId);
  const fetcher = () => assert.fail('unexpected account lookup');
  for (const patch of [{activatedAt:at-1},{activatedAt:pacifica.validUntil},{seenAt:n.activatedAt-1},
    {activatedAt:at+0.5},{seenAt:at+120000},{seenAt:null},{value:12},{value:'001'},{value:'1'.repeat(21)}])
    assert.equal(await verifyResult(pacifica,{...n,...patch},{fetcher}),null,JSON.stringify(patch));
  assert.equal(await verifyResult(phoenix,notice('40/2/3'),{fetcher}),null);
});

test('Pacifica verifies the exact order ID, owner and activation window even when indexing outlives the snapshot',async()=>{
  const n = notice(orderId);
  const row = {order_id:orderId,owner,symbol:'SOL',side:'bid',order_type:'market',reduce_only:false,
    created_at:at+1000,updated_at:at+8000,initial_amount:'3',filled_amount:'1',cancelled_amount:'2',order_status:'cancelled'};
  const run = (patch={},signal) => verifyResult(pacifica,n,{signal,fetcher:async href=>{
    const url = new URL(href);
    assert.equal(url.pathname,'/api/v1/orders/history');
    assert.equal(url.searchParams.get('account'),owner);
    return Response.json({success:true,data:[{...row,...patch}],has_more:false,next_cursor:null});
  }});
  const {id,proof} = await run();
  assert.deepEqual([id,proof.orderId,proof.state,proof.filled,proof.cancelled,proof.remaining],
    [orderId,orderId,'partialCancel','1','2','0']);
  assert.equal(proof.source,'ticket-notice');
  assert.equal(proof.activatedAt,n.activatedAt);
  assert.ok(proof.checkedAt >= n.seenAt);
  for (const patch of [{owner:jupiter.pk(7)},{account:jupiter.pk(8)},{subaccount:1},{symbol:'BTC'},
    {side:'ask'},{order_id:orderId.slice(1)},{created_at:n.activatedAt-1},{created_at:n.seenAt+1},
    {initial_amount:'3.01'},{order_status:'open'}]) assert.equal(await run(patch),null,JSON.stringify(patch));
  assert.equal((await run({created_at:n.activatedAt})).id,id);
  assert.equal((await run({created_at:n.seenAt})).id,id);
  assert.equal(await run({},AbortSignal.abort()),null);
  const rival = {...pacifica,id:'other'};
  assert.equal(competingReference(pacifica,rival,id,proof),true);
  assert.equal(competingReference(pacifica,{...rival,account:jupiter.pk(8)},id,proof),false);
});

function phoenixReader(change) {
  const transaction = {userId:1,traderId:2,traderPdaIndex:0,marketSymbol:'SOL',slot:40,slotIndex:2,instructionIndex:0};
  const stamp = new Date(at+1000).toISOString();
  const order = {...transaction,createdAt:stamp,traderSubaccountIndex:0,eventIndex:5,
    isReduceOnly:false,isStopLoss:false,instructionType:'PlaceMarketOrder',status:'filled',
    intended:{baseQty:'3',side:'buy',isReduceOnly:false},fillBeforePlacement:{totalBaseQtyFilled:'3'}};
  const fill = {...transaction,subaccountIndex:0,timestamp:stamp,price:'10',tradeType:'market',fees:'0.01',
    liquidity:'taker',signature:jupiter.sig(8),eventIndex:3,baseLotsDelta:'1'};
  const orders = [order], fills = [fill,{...fill,eventIndex:4,baseLotsDelta:'2'}];
  change?.(orders,fills);
  return async href=>{
    const url = new URL(href);
    assert.ok(url.pathname.startsWith('/v1/users/'+owner+'/'));
    assert.equal(url.searchParams.get('trader_pda_index'),'0');
    assert.equal(url.searchParams.get('market_symbol'),'SOL');
    return Response.json({data:url.pathname.endsWith('/orders_v2') ? orders : fills,hasMore:false,nextCursor:null});
  };
}

test('Phoenix resolves a taker signature to one placement instruction and distinct same-slot event coordinates',async()=>{
  const run = (change,value=jupiter.sig(8))=>verifyResult(phoenix,notice(value),{fetcher:phoenixReader(change)});
  const {id,proof} = await run();
  assert.equal(id,'order:40/2/0/5');
  assert.equal(proof.packet,id);
  assert.equal(proof.state,'filled');
  assert.deepEqual(proof.fills.map(f=>f.id),['40/2/3','40/2/4']);
  assert.equal((await run(null,id)).id,id);
  for (const change of [
    orders=>orders.push({...orders[0],eventIndex:6}),
    orders=>orders[0].traderSubaccountIndex=1,
    orders=>orders[0].traderPdaIndex=1,
    (_,fills)=>fills[1].signature=jupiter.sig(9),
    (_,fills)=>fills[0].liquidity='maker',
    (_,fills)=>fills[0].instructionIndex++,
    (_,fills)=>fills[0].eventIndex=4,
    (_,fills)=>fills[0].userPubkey=jupiter.pk(9),
  ]) assert.equal(await run(change),null,String(change));
  assert.equal(await run(null,jupiter.sig(9)),null);
  assert.equal(competingReference(phoenix,{...phoenix,id:'rival',orderIntent:null,entryReference:'40/2/3'},id,proof),true);
});

test('Phoenix rejects contradictory intended flags during candidate search and notice verification', async()=>{
  for (const flag of ['isStopLoss','isStopLossDirection','isConditionalOrder','cancelExisting','isPostOnly']) {
    const fetcher=phoenixReader(orders=>orders[0].intended[flag]=true);
    assert.deepEqual(await orderHistoryCandidates(phoenix,fetcher),[],flag);
    for (const value of [jupiter.sig(8),'order:40/2/0/5'])
      assert.equal(await verifyResult(phoenix,notice(value),{fetcher}),null,flag);
  }
  const fetcher=phoenixReader(orders=>Object.assign(orders[0].intended,{
    isStopLoss:false,isStopLossDirection:false,isConditionalOrder:false,cancelExisting:false,isPostOnly:false,isTakeOnly:true}));
  assert.equal((await orderHistoryCandidates(phoenix,fetcher))[0].id,'order:40/2/0/5');
  assert.equal((await verifyResult(phoenix,notice(jupiter.sig(8)),{fetcher})).proof.state,'filled');
});

test('Jupiter compares the saved USD intent with finalized size and never infers it from a rounded token display',async()=>{
  const p = saved(jupiter.plan,{...trade,rawQuantity:'3.33',requestedUsd:'100.00'});
  const n = notice(jupiter.sig(1),p.time);
  const txs = [jupiter.transaction(1,[jupiter.create()]),
    jupiter.transaction(2,[jupiter.fill(100000000,undefined,undefined,false,{price:30000000}),jupiter.close(true)])];
  const rpc = async (method,[key,opts])=>{
    assert.equal(opts.commitment,'finalized');
    if (method==='getTransaction') return txs.find(t=>t.transaction.signatures[0]===key) ?? null;
    assert.equal(method,'getSignaturesForAddress');
    assert.equal(key,jupiter.request);
    return txs.map(t=>({signature:t.transaction.signatures[0],slot:t.slot,err:null})).reverse();
  };
  assert.equal(watchablePlan(p),true);
  const {proof} = await verifyResult(p,n,{rpc});
  assert.deepEqual([proof.status,proof.requested,proof.submit,proof.position,proof.fills[0].id,proof.fills[0].price],
    ['filled','100',n.value,jupiter.position,jupiter.sig(2),'30']);
  const missing = {...p,orderIntent:{...p.orderIntent,requestedUsd:undefined}};
  assert.equal(watchablePlan(missing),false);
  assert.equal(await verifyResult(missing,n,{rpc:()=>assert.fail('unexpected RPC')}),null);
  assert.equal(await verifyResult({...p,orderIntent:{...p.orderIntent,requestedUsd:'99.90'}},n,{rpc}),null);
  assert.equal(await verifyResult(p,n,{rpc:async()=>null}),null);
});

test('GMTrade resolves the submitted signature to its order address and checks manual USD size without token conversion',async()=>{
  const p = saved(gm.plan,{...gm.plan.capture,rawQuantity:'200.00'},'USD');
  const n = notice(gm.sig(1),p.time);
  const {rpc} = gm.captured({filled:1,terminal:2});
  assert.equal(watchablePlan(p),true);
  const {proof} = await verifyResult(p,n,{rpc});
  assert.deepEqual([proof.owner,proof.order,proof.pool,proof.position],[gm.owner,gm.order,gm.pool,gm.position]);
  assert.deepEqual([proof.status,proof.requested,proof.filled,proof.remaining],['partialCanceled','200','100','100']);
  await assert.rejects(verifyResult({...p,inputValue:201,orderIntent:{...p.orderIntent,rawQuantity:'201'}},n,{rpc}));
  assert.equal(await verifyResult(p,{...n,activatedAt:p.time+1001},{rpc}),null);
});

test('GMTrade limit orders need manual selection even if a fill would satisfy several limits',async()=>{
  for (const limitPrice of ['100','900']) {
    const p = saved(gm.plan,{...gm.plan.capture,orderType:'limit',rawQuantity:'200',limitPrice},'USD');
    assert.equal(watchablePlan(p),false);
    assert.equal(await verifyResult(p,notice(gm.sig(1),p.time),{rpc:()=>assert.fail('unexpected RPC')}),null);
  }
});

test('GMTrade token checks are limited to SOL while BTC and ETH can use explicit USD size',()=>{
  for (const symbol of ['SOL','BTC','ETH']) {
    const p = {...gm.plan,symbol};
    const terms = {...gm.plan.capture,rawQuantity:'200'};
    assert.equal(watchablePlan(saved(p,terms,symbol)),symbol==='SOL');
    assert.equal(watchablePlan(saved(p,terms,'USD')),true);
  }
});

test('stop while history is in flight blocks all later Pacifica and Phoenix cursors',async()=>{
  for (const [plan,value] of [[pacifica,orderId],[phoenix,'order:40/2/0/5']]) {
    const controller=new AbortController(), pages=[], signals=[];
    const fetcher=async(url,{signal})=>{
      pages.push(new URL(url).searchParams.get('cursor'));
      signals.push(signal);
      await Promise.resolve();
      controller.abort();
      // Simulate a late response from a reader that ignores AbortSignal.
      return Response.json({success:true,data:[{}],has_more:true,next_cursor:'next',hasMore:true,nextCursor:'next'});
    };
    assert.equal(await verifyResult(plan,notice(value),{fetcher,signal:controller.signal}),null);
    assert.deepEqual(pages,plan===pacifica?[null]:[null,null]);
    assert.ok(signals.every(signal=>signal.aborted));
  }
});

test('stop and permission revocation each prevent further Jupiter and GMTrade RPC reads',async()=>{
  const jupPlan=saved(jupiter.plan,{...trade,rawQuantity:'3.33',requestedUsd:'100.00'});
  const gmPlan=saved(gm.plan,{...gm.plan.capture,rawQuantity:'200'},'USD');
  const made=jupiter.transaction(1,[jupiter.create()]);
  for (const [plan,sig,read] of [[jupPlan,jupiter.sig(1),async()=>made],[gmPlan,gm.sig(1),gm.captured().rpc]]) {
    for (const reason of ['stop','missing','revoked','stopped-during-permission-check']) {
      const controller=new AbortController(), calls=[];
      let checks=0;
      const permitted=async()=>{
        ++checks;
        if (reason==='stopped-during-permission-check') controller.abort();
        return reason!=='missing' && !(reason==='revoked' && checks>1);
      };
      const rpc=async(method,params,signal)=>{
        calls.push(method);
        if (reason==='stop') {
          controller.abort();
          assert.ok(signal.aborted);
        }
        return read(method,params);
      };
      const proof=await verifyResult(plan,notice(sig,plan.time),{rpc,permitted,signal:controller.signal});
      assert.equal(proof,null,plan.venue+' '+reason);
      assert.deepEqual(calls,['stop','revoked'].includes(reason)?['getTransaction']:[]);
      assert.equal(checks,reason==='revoked'?2:1);
    }
  }
});
