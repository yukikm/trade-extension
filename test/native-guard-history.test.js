import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeGuardHistory } from '../extension/native-guard-history.js';
import { account, guardFixtures } from './venue-guard-fixtures.js';

const start = Date.UTC(2026, 11, 10), now = start + 200_000;
const iso = time => new Date(time).toISOString();
const check = (venue, fetcher, basis = 'posted-cashflows') =>
  nativeGuardHistory(venue, account, 0, 0, fetcher, () => now, start, basis);
const page = (data, nextCursor = null) => Response.json({ data, nextCursor, hasMore:nextCursor != null });

function phoenixLifecycle(id, open) {
  const { summary, fills, state } = guardFixtures(now);
  const openedAt = iso(start - 2000), reducedAt = iso(start - 1000), closedAt = iso(start + 2000);
  const trade = (slot, timestamp, action, price, size, after, pnl, funding) => ({...fills[0],
    slot, timestamp, action, price, size, sizeAfter:after, realizedPnl:pnl, funding, fees:'0'});
  const trades = [trade(1,openedAt,'open','100','2','2','0','0'), trade(2,reducedAt,'reduce','97','1','1','-3','-2')];
  if (!open) trades.push(trade(4,closedAt,'close','110','1','0','10','0'));
  const record = {...summary, positionId:id, status:open ? 'open' : 'closed', openedAt,
    closedAt:open ? null : closedAt, closeKey:open ? null : {...summary.closeKey,slot:4},
    entrySize:'2', exitSize:open ? '1' : '2', avgExitPrice:open ? '97' : '103.5', fees:'0',
    fundingPayment:'-2', realizedPnl:open ? '-3' : '7', netPnl:open ? '-5' : '5'};
  const events = trades.map((t,i) => ({ eventId:id + '-' + t.slot, slot:t.slot, timestamp:t.timestamp,
    kind:t.action, sizeBefore:['0','2','1'][i], sizeAfter:t.sizeAfter, tradeSize:t.size,
    price:t.price, realizedPnl:t.realizedPnl, fundingPayment:'0' }));
  events.splice(2,0,{eventId:id+'-funding',slot:3,timestamp:iso(start+1000),kind:'funding',sizeBefore:'1',
    sizeAfter:'1',tradeSize:'0',price:null,realizedPnl:'0',fundingPayment:'-2'});
  if (open) state.snapshot.subaccounts[0].positions = [{symbol:'SOL',basePositionUnits:'1',basePositionLots:'1000'}];
  return {record,trades,events,state};
}
function phoenix(data, failEvents = false) {
  return async url => {
    const {pathname,searchParams} = new URL(url);
    if (pathname.includes('/trader/state/')) return Response.json(data.state);
    if (pathname.endsWith('/exchange/markets')) return Response.json([{symbol:'SOL',baseLotsDecimals:3}]);
    if (pathname.endsWith('/events')) return failEvents ? new Response('',{status:503}) : page(data.events);
    if (pathname.endsWith('/trades')) return page(data.trades);
    assert.ok(pathname.endsWith('/positions'));
    return page(searchParams.get('status') === 'closed' && data.record.status === 'open' ? [] : [data.record]);
  };
}
test('Phoenix dates settled funding from position events independently of a prior-day partial exit', async () => {
  for (const open of [true,false]) {
    const data = phoenixLifecycle('sol',open);
    const result = await check('phoenix',phoenix(data));
    assert.equal(result.dailyComplete,true,result.dailyReason);
    assert.deepEqual(result.cashflows.map(r => [r.time,r.amount]),open ? [[start+1000,'-2']] : [[start+1000,'-2'],[start+2000,'10']]);
    if (open) {
      data.state.snapshot.subaccounts[0].positions = [];
      assert.equal((await check('phoenix',phoenix(data))).dailyComplete,false);
    }
  }
});
test('Phoenix requires complete event pages and a scoped continuous position', async () => {
  const data = phoenixLifecycle('sol',false);
  assert.equal((await check('phoenix',phoenix(data,true))).dailyComplete,false);
  data.events[1].subaccountIndex = 1;
  assert.equal((await check('phoenix',phoenix(data))).dailyComplete,false);
});
test('Phoenix loads more than twenty final closes over multiple pages', async () => {
  const {summary,fills,state} = guardFixtures(now);
  const records = Array.from({length:22},(_,i) => {
    const pair = fills.map((t,j) => ({...t,slot:2*i+j+1,timestamp:iso(start+2*i+j)}));
    const key = t => ({slot:t.slot,slotIndex:t.slotIndex,eventIndex:t.eventIndex});
    return {summary:{...summary,positionId:'sol-'+i,openedAt:pair[0].timestamp,closedAt:pair[1].timestamp,
      openKey:key(pair[0]),closeKey:key(pair[1])}, fills:pair};
  });
  const closed = records.map(r => r.summary).reverse();
  let missing = false;
  const fetcher = async url => {
    const {pathname,searchParams} = new URL(url);
    if (pathname.includes('/trader/state/')) return Response.json(state);
    if (pathname.endsWith('/trades') || pathname.endsWith('/events')) {
      const r = records.find(r => pathname.includes('/'+r.summary.positionId+'/'));
      if (pathname.endsWith('/trades')) return page(r.fills);
      return page(r.fills.map((t,i) => ({eventId:'fill-'+t.slot, slot:t.slot, timestamp:t.timestamp, kind:t.action,
        sizeBefore:i ? '1' : '0', sizeAfter:t.sizeAfter, tradeSize:t.size, price:t.price, realizedPnl:t.realizedPnl, fundingPayment:'0'})));
    }
    if (missing && searchParams.has('cursor')) return new Response('',{status:503});
    return searchParams.has('cursor') ? page(closed.slice(20)) : page(closed.slice(0,20),'older');
  };
  for (const mode of ['closed-positions','posted-cashflows']) {
    const result = await check('phoenix',fetcher,mode);
    assert.equal(result.dailyComplete,true,result.dailyReason);
    assert.equal(result.closes.length,22);
    assert.equal(result.cashflows.length,mode === 'posted-cashflows' ? 44 : 22);
  }
  missing = true;
  const partial = await check('phoenix',fetcher);
  assert.equal(partial.dailyComplete,false);
  assert.equal(partial.closes.length,20);
});
function gmtrade(rows, failBefore) {
  return async (url, options) => {
    const {owner,before} = JSON.parse(options.body).variables;
    assert.equal(owner,account);
    if (before === failBefore) return new Response('',{status:503});
    return Response.json({data:{tradeEvents:rows.filter(r => r.id < before).slice(0,100)}});
  };
}
const withSlot = (e,slot) => ({...e,slot:String(slot),id:String(slot).padStart(12,'0') + e.id.slice(12)});
test('GMTrade checks the entire owner history and keeps verified closes if an older page is missing', async () => {
  const [close,open] = guardFixtures(now).tradeEvents;
  const rows = Array.from({length:104},(_,i) => ({...withSlot(i%2 ? close : open,i+1),ts:iso(start + 1000*i)})).reverse();
  const complete = await check('gmtrade',gmtrade(rows));
  assert.equal(complete.dailyComplete,true,complete.dailyReason);
  assert.equal(complete.closes.length,52);
  assert.equal(complete.cashflows.length,104);
  const missing = await check('gmtrade',gmtrade(rows,rows[99].id));
  assert.equal(missing.dailyComplete,false);
  assert.equal(missing.closesComplete,false);
  assert.equal(missing.closes.length,50);
});
test('GMTrade books an opening cost and partial exit before final settlement and dates paid funding separately from a claim', async () => {
  const [close,open] = guardFixtures(now).tradeEvents;
  const entry = {...open,ts:iso(start-1000),afterSizeInTokens:'2000000000',afterSizeInUsd:'20000000000000000000000'};
  const partial = {...close,ts:iso(start+1000),beforeSizeInTokens:entry.afterSizeInTokens,beforeSizeInUsd:entry.afterSizeInUsd,
    afterSizeInTokens:open.afterSizeInTokens,afterSizeInUsd:open.afterSizeInUsd,pnlPnl:'1000000000000000000000',
    pnlUncappedPnl:'1000000000000000000000',feesFundingFeeAmount:'2000000',feesOrderFeeForReceiverAmount:'0'};
  const result = await check('gmtrade',gmtrade([partial,entry]));
  assert.equal(result.dailyComplete,true,result.dailyReason);
  assert.deepEqual(result.cashflows.map(r => [r.time,r.amount]),[[start+1000,'8']]);
  partial.feesClaimableFundingFeeShortTokenAmount = '1000000';
  const claim = await check('gmtrade',gmtrade([partial,entry]));
  assert.ok(claim.cashflows.some(r => r.amount == null));
});
