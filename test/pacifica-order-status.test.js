import assert from 'node:assert/strict';
import test from 'node:test';
import { pacificaOrderStatus } from '../extension/account.js';

const plan = {id:'local-plan',venue:'pacifica',mode:'live',dataMode:'live-order',time:100,account:'1'.repeat(32),
  symbol:'SOL',side:'long',inputUnit:'SOL',capture:{purpose:'open',orderType:'limit',rawQuantity:'3.000000000000000001'},
  entryReference:'12345678901234567890'};
const row = {order_id:plan.entryReference,symbol:'SOL',side:'bid',order_type:'limit',reduce_only:false,created_at:120,updated_at:150,
  initial_amount:plan.capture.rawQuantity,filled_amount:'1.000000000000000001',cancelled_amount:'2',order_status:'cancelled'};
const envelope = (data, more = false) => Response.json({data,success:true,has_more:more,next_cursor:more?'next':null});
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
    cancelled:'2',remaining:'0',unit:'SOL',updatedAt:150});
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
