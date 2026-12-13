import assert from 'node:assert/strict';
import test from 'node:test';
import { pacificaOrderStatus } from '../extension/account.js';
import { createSyncPoint } from '../extension/history-sync.js';
import { confirmCandidate, orderHistoryCandidates } from '../extension/order-history-candidates.js';
import { reconstructPositions } from '../extension/review.js';
import { applyVerifiedPlans } from '../extension/verified-references.js';

const plan = {id:'local-plan',venue:'pacifica',mode:'live',dataMode:'live-order',time:100,account:'1'.repeat(32),
  symbol:'SOL',side:'long',inputUnit:'SOL',capture:{purpose:'open',orderType:'limit',rawQuantity:'3.000000000000000001'},
  entryReference:'12345678901234567890'};
const row = {order_id:plan.entryReference,symbol:'SOL',side:'bid',order_type:'limit',reduce_only:false,created_at:120,updated_at:150,
  initial_amount:plan.capture.rawQuantity,filled_amount:'1.000000000000000001',cancelled_amount:'2',order_status:'cancelled'};
const envelope = (data, more = false) => Response.json({data,success:true,has_more:more,next_cursor:more?'next':null});
test('a newly listed market keeps its exact unit when checking an order receipt',async()=>{
  const symbol='1000PEPE', target={...plan,symbol,inputUnit:symbol};
  const lookup=asset=>pacificaOrderStatus(target,async()=>envelope([{...row,symbol:asset}]));
  assert.equal((await lookup(symbol)).unit,symbol);
  assert.equal((await lookup('PEPE')).state,'unknown');
});
test('registered order reads all account-scoped pages and preserves exact partial cancellation',async () => {
  const urls=[];
  const actual = await pacificaOrderStatus(plan,async (href,init) => {
    const url = new URL(href);
    urls.push(url);
    assert.equal(url.origin,'https://api.pacifica.fi');
    assert.equal(url.pathname,'/api/v1/orders/history');
    assert.equal(url.searchParams.get('account'),plan.account);
    assert.equal(init.credentials,'omit');
    return url.searchParams.has('cursor') ? envelope([row]) : envelope([{order_id:'2'}],true);
  });
  assert.equal(urls.length,2);
  assert.deepEqual(actual,{state:'partialCancel',orderId:row.order_id,initial:row.initial_amount,filled:row.filled_amount,
    cancelled:'2',remaining:'0',unit:'SOL',updatedAt:150,association:'registered',journal:'unavailable',createdAt:120});
});
test('only the exchange status corroborated by nonnegative amounts can identify an outcome',async () => {
  for (const [order_status,filled_amount,cancelled_amount,expected] of [
    ['open','0','0','accepted'],['partially_filled','1','0','partial'],['filled',row.initial_amount,'0','filled'],
    ['cancelled','0',row.initial_amount,'cancelled'],['rejected','0','0','rejected'],['cancelled','0','0','unknown'],
    ['partially_filled',row.initial_amount,'1','unknown'],['other','0','0','unknown']]) {
    const result=await pacificaOrderStatus(plan,async()=>envelope([{...row,order_status,filled_amount,cancelled_amount}]));
    assert.equal(result.state,expected);
  }
});
test('ambiguous, earlier, wrong scope and incomplete pages cannot establish the order status',async () => {
  for (const rows of [[],[row,row],...[{account:'different'}, {subaccount:2}, {symbol:'ETH'}, {side:'ask'},
    {order_type:'market'},{created_at:99},{initial_amount:'3'},{updated_at:100},{reduce_only:true}].map(change=>[{...row,...change}])])
    assert.equal((await pacificaOrderStatus(plan,async()=>envelope(rows))).state,'unknown');
  await assert.rejects(pacificaOrderStatus(plan,async()=>new Response(JSON.stringify({success:true,data:[row],has_more:false}),{status:206})));
  assert.equal((await pacificaOrderStatus({...plan,subaccount:1},()=>assert.fail('unexpected HTTP call'))).state,'unknown');
});

test('order creation, eventual fill, and registration are separate clocks; a lookup never certifies the plan',async()=>{
  const month=30*86400000, lookup=(p,r)=>pacificaOrderStatus(p,async()=>envelope([r]));
  assert.equal((await lookup({...plan,capture:{...plan.capture,orderType:undefined}},row)).reason,'missingType');
  assert.equal((await lookup({...plan,entryReferenceRegisteredAt:130},{...row,created_at:120+month,updated_at:150+month})).reason,'registration');
  const later=await lookup({...plan,entryReferenceRegisteredAt:130},{...row,updated_at:month+150});
  assert.equal(later.state,'partialCancel');assert.equal(later.createdAt,120);assert.equal(later.association,'registered');
  const newOrder=await lookup({...plan,entryReferenceRegisteredAt:month+170},{...row,created_at:month+120,updated_at:month+150});
  assert.equal(newOrder.association,'registered');assert.equal(newOrder.createdAt,month+120);
});
test('reconcile the source order with direct fills and the exact extent of the most recent import',async()=>{
  const fill={venue:'pacifica',account:plan.account,symbol:'SOL',importSource:'exchange',type:'fill',id:'f',
    orderId:plan.entryReference,time:130,side:'buy',quantity:row.filled_amount};
  const point={version:1,venue:'pacifica',account:plan.account,from:10,through:160,checkedAt:170,count:1,blocked:[],hash:'a'.repeat(64)};
  const lookup=(change,events,checkpoint)=>pacificaOrderStatus(plan,async()=>envelope([{...row,...change}]),undefined,
    ()=>({events,syncPoints:checkpoint?[checkpoint]:[]}));
  assert.equal((await lookup({},[fill],point)).journal,'checked');
  assert.equal((await lookup({order_status:'rejected',filled_amount:'0',cancelled_amount:'0'},[fill],point)).reason,'fillAmount');
  for(const changed of [{time:100},{time:151},{side:'sell'},{symbol:'ETH'}])
    assert.equal((await lookup({},[{...fill,...changed}],point)).reason,'fillDetails');
  assert.equal((await lookup({},[{...fill,quantity:'1'}],point)).reason,'fillAmount');
  assert.equal((await lookup({},[{...fill,quantity:'1'}],{...point,checkedAt:145})).journal,'partial');
  assert.equal((await lookup({},[{...fill,importSource:'file',quantity:'200'}],null)).journal,'unavailable');
  assert.equal((await lookup({},[{...fill,account:'other',quantity:'200'}],null)).journal,'unavailable');
});

test('a Pacifica native click persists the observed market or limit mode even without an estimate', async()=>{
  const {nativeEntryPlan}=await import('../extension/native-plan.js');
  const action={eventId:crypto.randomUUID(),clickedAt:Date.now(),account:plan.account,pdaIndex:0,subaccount:0,
    symbol:'SOL',unit:'SOL',value:2,rawQuantity:'2',purpose:'open',side:'long'};
  for(const orderType of ['market','limit'])assert.equal(nativeEntryPlan('pacifica',{...action,orderType},null,action.clickedAt).capture.orderType,orderType);
  assert.equal(nativeEntryPlan('pacifica',action,null,action.clickedAt).capture.orderType,undefined);
});

const at = Date.UTC(2026,6,1);
const saved = {id:'estimate',venue:'pacifica',account:plan.account,symbol:'SOL',side:'long',mode:'live',dataMode:'live-order',
  time:at,savedAt:at,validUntil:at+1000,inputUnit:'SOL',inputValue:1,observation:{account:plan.account,fetchedAt:at-1},
  orderIntent:{purpose:'open',orderType:'limit',rawQuantity:'1',limitPrice:'20'}};
const order = {...row,created_at:at+200,updated_at:at+300,price:'20',initial_amount:'1',filled_amount:'0',cancelled_amount:'1'};
const full = {order_status:'filled',filled_amount:'1',cancelled_amount:'0'};
async function register(change={},p=saved) {
  const read = async()=>envelope([{...order,...change}]);
  const [candidate] = await orderHistoryCandidates(p,read);
  const {id,report} = await confirmCandidate(p,candidate,undefined,read);
  return {...p,entryReference:id,entryReferenceRegisteredAt:at+400,entryReferenceEvidence:report};
}
async function imported(p,...changes) {
  const events=changes.map((change,i)=>({venue:'pacifica',account:p.account,symbol:'SOL',type:'fill',orderId:row.order_id,
    id:String(i+1),time:at+250+i,side:p.side==='long'?'buy':'sell',quantity:'1',price:'20',fee:'0',importSource:'exchange',...change}));
  const point=await createSyncPoint('pacifica',p.account,events,{checkedAt:at+1000});
  assert.ok(point);
  const file={events,syncPoints:[point]}, positions=reconstructPositions(file);
  applyVerifiedPlans(positions,[p],file);
  return {file,verified:positions.open[0].events.map(e=>e.verifiedReference===true)};
}
test('later Pacifica imports cannot turn a zero-fill selection into a verified entry',async()=>{
  const cancelled=await register();
  assert.equal(cancelled.entryReferenceEvidence.state,'cancelled');
  const {file,verified}=await imported(cancelled,{time:at+100,price:'100'});
  assert.deepEqual(verified,[false]);
  const result=await pacificaOrderStatus(cancelled,async()=>envelope([order]),undefined,()=>file);
  assert.deepEqual(result,{state:'unknown',reason:'fillDetails'});
  for (const change of [{},{order_status:'rejected'},{order_status:'open',cancelled_amount:'0'}]) {
    const p=await register(change);
    assert.deepEqual((await imported(p,{})).verified,[false]);
  }
});
test('each Pacifica execution respects the saved window and limit and together matches the reported fill',async()=>{
  for(const side of ['long','short']) {
    const buy=side==='long', details={...order,...full,side:buy?'bid':'ask'};
    const p=await register(details,{...saved,side});
    const worse=buy?'20.000000000000000001':'19.999999999999999999';
    const first={time:at+200,quantity:'0.4',price:buy?'19':'21'}, last={time:at+300,quantity:'0.6'};
    assert.deepEqual((await imported(p,first,last)).verified,[true,true]);
    assert.deepEqual((await imported(p,first,{...last,price:worse})).verified,[false,false]);
    for (const change of [{price:worse},{time:at+199},{time:at+301}]) {
      const {file,verified}=await imported(p,change);
      assert.deepEqual(verified,[false]);
      const result=await pacificaOrderStatus(p,async()=>envelope([details]),undefined,()=>file);
      assert.deepEqual(result,{state:'unknown',reason:'fillDetails'});
    }
    assert.deepEqual((await imported(p,first)).verified,[false]);
    assert.deepEqual((await imported({...p,entryReferenceEvidence:undefined},{})).verified,[false]);
  }
  for (const change of [{cancelled_amount:'0.6'},{order_status:'partially_filled',cancelled_amount:'0'}]) {
    const p=await register({...change,filled_amount:'0.4'});
    assert.deepEqual((await imported(p,{quantity:'0.4'})).verified,[true]);
    assert.deepEqual((await imported(p,{quantity:'0.5'})).verified,[false]);
    assert.deepEqual((await imported(p,{quantity:'0.3'})).verified,[false]);
  }
});
test('a Pacifica market order has no limit and an updated fill total requires a new selection',async()=>{
  const p={...saved,orderIntent:{purpose:'open',orderType:'market',rawQuantity:'1'}};
  const placed={order_type:'market',price:'0',order_status:'open',cancelled_amount:'0'};
  const accepted=await register(placed,p);
  assert.deepEqual((await imported(accepted,{price:'100'})).verified,[false]);
  const completed=await register({...placed,...full},p);
  assert.deepEqual((await imported(completed,{price:'100'})).verified,[true]);
  const proof=completed.entryReferenceEvidence;
  for(const change of [{orderId:'1'},{updatedAt:at+401},{state:'cancelled'},{cancelled:'1'},{unit:'BTC'}])
    assert.deepEqual((await imported({...completed,entryReferenceEvidence:{...proof,...change}},{})).verified,[false]);
});
