import test from 'node:test';
import assert from 'node:assert/strict';
import {orderIntent,receiptTerms} from '../extension/order-intent.js';
import {createLiveService} from '../extension/live-worker.js';
import {orderHistoryCandidates,confirmCandidate} from '../extension/order-history-candidates.js';

const account = '1'.repeat(32);
const snapshot = {account,venue:'pacifica',symbol:'SOL',pdaIndex:0,subaccount:0,mode:'net',
  positions:[],orders:[],complete:true,fetchedAt:10,validUntil:5010};
const order = {observation:{account,fetchedAt:10},size:{kind:'base',raw:'3'},fieldSide:'long',
  ticket:{operation:'net',orderType:'limit'},ratioPct:'50',entryExact:'110.00'};
const draft = {unit:'SOL',value:3,side:'long',entryPrice:110,entrySource:'limit-field',
  feeBps:0,slippageBps:0,revision:1,orderDraft:order};
const row = {order_id:'12345678901234567890',symbol:'SOL',side:'bid',order_type:'limit',price:'110',
  reduce_only:false,created_at:120,updated_at:150,initial_amount:'3.0',filled_amount:'1',cancelled_amount:'2',
  order_status:'cancelled'};
const response = (data,more=false) => Response.json({data,success:true,has_more:more,next_cursor:more?'cursor':null});

async function manual(venue='pacifica') {
  const net = ['pacifica','phoenix'].includes(venue);
  const scope = {...snapshot,venue,mode:net?'net':'hedge'};  const observed = ()=>scope;
  const d = {...draft,orderDraft:{...order,size:{kind:venue==='jupiter'?'displayed':'base',raw:'3'},
    ticket:net ? order.ticket : {operation:'open',leg:'long',orderType:'limit'}}};
  const saved = [];
  const service = createLiveService({clock:()=>11,uuid:()=>venue,savePlan:async p=>saved.push(p),
    readLot:async()=>({unit:'SOL',step:'1',rounding:'floor',source:'instrument'})});
  const {estimate} = await service.estimate(venue,'1:order',d,'SOL',observed);
  assert.equal(estimate.canWatchSubmission,net,'limits require a provable trigger and pre-trade size on '+venue);
  assert.equal(saved.length,0);
  await service.save('1:order',estimate.id,observed);
  assert.equal(saved.length,1);
  return saved[0];
}

test('explicitly saved order field retains terms and scope without claiming a click or submission',async()=>{
  for (const venue of ['pacifica','phoenix','gmtrade','jupiter']) {
    const plan = await manual(venue);
    assert.equal(plan.capture,undefined);
    assert.equal(plan.entryReference,undefined);
    assert.equal(plan.account,account);
    assert.deepEqual(receiptTerms(plan),{orderType:'limit',rawQuantity:'3',limitPrice:'110.00',
      purpose:['pacifica','phoenix'].includes(venue)?'open':'open-or-increase'});
    for (const change of [{account:'other'},{savedAt:20},{validUntil:11},{subaccount:'PDA 1 / 1'},
      {mode:'demo'},{observation:null},{observation:{account,fetchedAt:12}}])
      assert.equal(receiptTerms({...plan,...change}),undefined);
  }
});

test('missing, mismatched or ambiguous inputs do not qualify a manual estimate for history search',async()=>{
  const plan = await manual();
  for (const change of [{complete:false},{orders:[{}]},{positions:[{side:'short',unit:'SOL'}]},
    {mode:'hedge'},{venue:'gmtrade'},{symbol:'BTC'},{account:'other'},{subaccount:1},{pdaIndex:1}])
    assert.equal(orderIntent({...snapshot,...change},order,plan),undefined);
  for (const change of [{fieldSide:'short'},{entryExact:'110.000000000000000001'},
    {ticket:{operation:'reduceOnly',orderType:'limit'}},{ticket:{operation:'net',orderType:'market'}},
    {size:{kind:'base',raw:'3.000000000000000001'}},{size:{kind:'usd',raw:'3'}}])
    assert.equal(orderIntent(snapshot,{...order,...change},plan),undefined);
  assert.equal(orderIntent({...snapshot,positions:[{side:'long',unit:'SOL'}]},order,plan).purpose,'increase');
  for (const change of [{orderIntent:null},{entryReference:'1'},{account:null},{dataMode:'demo'}])
    assert.deepEqual(await orderHistoryCandidates({...plan,...change},()=>assert.fail('unexpected request')),[]);
});

test('Pacifica candidate search follows all pages, checks scope and rechecks the selected order',async()=>{
  const plan = await manual();
  const reads=[];
  const rows=await orderHistoryCandidates(plan,async(url,init)=>{
    const u=new URL(url);
    reads.push(u);
    assert.equal(u.origin,'https://api.pacifica.fi');
    assert.equal(u.searchParams.get('account'),plan.account);
    assert.equal(init.credentials,'omit');
    if(u.searchParams.get('cursor')) return response([row]);
    return response([{side:'ask'},{created_at:9},{order_type:'market'},{symbol:'BTC'},{reduce_only:true},
      {account:'other'},{subaccount:1},{initial_amount:'3.000000000000000001'},{price:'110.000000000000000001'}]
      .map((change,i)=>({...row,order_id:String(i+1),...change})),true);
  });
  assert.equal(reads.length,2);
  assert.deepEqual(rows.map(r=>r.id),[row.order_id]);
  const result=await confirmCandidate(plan,rows[0],undefined,async()=>response([row]));
  assert.equal(result.report.state,'partialCancel');
  for (const data of [[],[row,row],...[{price:'111'},{created_at:125},{initial_amount:'4'},{account:'other'},
    {filled_amount:'2'},{side:'ask'}].map(change=>[{...row,...change}])])
    await assert.rejects(confirmCandidate(plan,rows[0],undefined,async()=>response(data)));
  await assert.rejects(orderHistoryCandidates(plan,async()=>response([row,row])));
  await assert.rejects(orderHistoryCandidates(plan,async()=>new Response('',{status:206})));
});
