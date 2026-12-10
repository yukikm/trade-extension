import test from 'node:test';
import assert from 'node:assert/strict';
import { phoenixOrderHistory } from '../extension/phoenix-order-history.js';
import { orderIndex,indexPlanFills } from '../extension/plan-link.js';
import { applyVerifiedPlans,validReference } from '../extension/verified-references.js';

const account='11111111111111111111111111111111', at=Date.UTC(2026,6,1);
const plan={venue:'phoenix',account,subaccount:'PDA 0 / 0',symbol:'SOL',side:'long',id:'a',mode:'live',dataMode:'live-order',
  inputUnit:'SOL',inputValue:3,time:at-1,capture:{purpose:'open',rawQuantity:'3'},entryReference:'order:40/2/0/5'};
const identity={traderPdaIndex:0,userId:1,traderId:1,marketSymbol:'SOL',slot:40,slotIndex:2,instructionIndex:0};
function model() {
  const order={...identity,traderSubaccountIndex:0,eventIndex:5,createdAt:new Date(at).toISOString(),isReduceOnly:false,isStopLoss:false,
    instructionType:'PlaceLimitOrder',intended:{baseQty:'3',side:'buy',isReduceOnly:false},status:'cancelled',
    fillBeforePlacement:{totalBaseQtyFilled:'1'},placedOrder:{side:'buy',orderSequenceNumber:'90071992547409930',baseQty:'2'},
    currentOrderState:{side:'buy',orderSequenceNumber:'90071992547409930',baseQty:'2',filledBaseQty:'1',remainingBaseQty:'0',
      releasedBaseQty:'1',orderStatus:'cancelled'}};
  const fill={...identity,baseLotsDelta:'1',subaccountIndex:0,tradeType:'limit',fees:'0.1',price:'10',timestamp:new Date(at).toISOString()};
  return {orders:[order],trades:[{...fill,eventIndex:3,liquidity:'taker'}, {...fill,slotIndex:3,eventIndex:3,liquidity:'maker',
    orderSequenceNumber:order.placedOrder.orderSequenceNumber}]};
}
function run(p=plan,source=model()) {
  return phoenixOrderHistory(p,async u=>{
    const url=new URL(u);
    assert.equal(url.origin,'https://perp-api.phoenix.trade');
    assert.equal(url.searchParams.get('trader_pda_index'),'0');
    assert.equal(url.searchParams.get('market_symbol'),'SOL');
    assert.ok(url.pathname.startsWith('/v1/users/'+account+'/'));
    const rows=url.pathname.endsWith('orders_v2')?source.orders:source.trades;
    return Response.json(url.searchParams.has('cursor') ? {data:rows.slice(1),hasMore:false,nextCursor:null} :
      {data:rows.slice(0,1),hasMore:rows.length>1,nextCursor:rows.length>1?'next':null});
  });
}
test('exact placement and each same-slot execution survive pagination and unrelated concurrent activity',async()=>{
  const data=model();
  data.orders.push({...data.orders[0],slotIndex:9,placedOrder:{...data.orders[0].placedOrder,orderSequenceNumber:8}});
  data.trades.push({...data.trades[0],slotIndex:9},{...data.trades[0],subaccountIndex:1},{...data.trades[0],marketSymbol:'ETH'});
  const result=await run(plan,data);
  assert.equal(result.state,'partialCancel');
  assert.deepEqual([result.submitted,result.filled,result.cancelled,result.remaining],['3','2','1','0']);
  assert.deepEqual(result.fills.map(f=>f.id),['40/2/3','40/3/3']);
  assert.equal((await run({...plan,entryReference:'40/3/3'},data)).packet,plan.entryReference);
  assert.ok(validReference(plan,plan.entryReference));
});
test('scope, chronology, repeated events, unaccounted quantities and ambiguous placement hold',async()=>{
  for (const change of [
    d=>d.orders.push({...d.orders[0],eventIndex:8}),d=>d.trades.push({...d.trades[0]}),d=>d.trades.pop(),
    d=>d.trades[0].traderId=2,d=>d.trades[0].baseLotsDelta='-1',d=>d.orders[0].currentOrderState.orderStatus='open',
    d=>d.orders[0].intended.isReduceOnly=true,d=>d.orders[0].parentOrderId='twap',d=>d.orders[0].traderSubaccountIndex=1,
    d=>d.orders[0].createdAt=new Date(at-9).toISOString()]) {
    const d=model(); change(d); assert.equal((await run(plan,d)).state,'unknown');
  }
  assert.equal((await run({...plan,inputUnit:'USD'})).state,'unknown');
});
test('zero execution, open, partial, full and explicit rejection require consistent receipt amounts',async()=>{
  for (const [state,raw,filled,remaining,released] of [
    ['accepted','open','0','3','0'],['partial','open','1','2','0'],['filled','filled','3','0','0'],
    ['cancelled','cancelled','0','0','3'],['rejected','rejected','0','0','0']]) {
    const d=model(), o=d.orders[0]; o.status=raw; o.fillBeforePlacement=null;
    o.placedOrder.baseQty='3'; Object.assign(o.currentOrderState,{orderStatus:raw,baseQty:'3',filledBaseQty:filled,remainingBaseQty:remaining,releasedBaseQty:released});
    if (state==='rejected') o.currentOrderState=o.placedOrder=null;
    d.trades=d.trades.slice(1); d.trades[0].baseLotsDelta=filled;
    if (filled==='0') d.trades=[];
    assert.equal((await run(plan,d)).state,state);
  }
});
test('journal links split entries only when current imported receipts and one plan agree',async()=>{
  const result=await run(), p={...plan,phoenixOrder:{...result,reference:plan.entryReference}};
  function index(change,plans=[p]) {
    const position={...plan,id:'position',native:true,events:result.fills.map((f,i)=>({...f,side:'buy',nativeEntryId:f.id,
      action:i?'増玉':'新規',type:'fill'}))};
    change?.(position);
    const rows={closed:[position],open:[]}, orders=orderIndex(rows);
    applyVerifiedPlans(rows,plans,{});
    return indexPlanFills(rows,plans,'live',orders).get(position);
  }
  const claim=index().get('a');
  assert.equal(claim.reason,undefined);
  assert.equal(claim.fills.length,2);
  assert.equal(index(p=>p.events.pop()),undefined);
  assert.equal(index(p=>p.events[0].fee='0.9'),undefined);
  assert.equal(index(p=>p.account='another'),undefined);
  assert.equal(index(null,[p,{...p,id:'b'}]),undefined);
  assert.equal(index(null,[p,{...plan,id:'b',entryReference:result.fills[0].id}]),undefined);
});
