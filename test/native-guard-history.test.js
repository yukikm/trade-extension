import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuardService } from '../extension/guard-evidence.js';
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
test('GMTrade books a partial exit and holds its nominal funding payment until finalized shortfalls can be checked', async () => {
  const [close,open] = guardFixtures(now).tradeEvents;
  const entry = {...open,ts:iso(start-1000),afterSizeInTokens:'2000000000',afterSizeInUsd:'20000000000000000000000'};
  const partial = {...close,ts:iso(start+1000),beforeSizeInTokens:entry.afterSizeInTokens,beforeSizeInUsd:entry.afterSizeInUsd,
    afterSizeInTokens:open.afterSizeInTokens,afterSizeInUsd:open.afterSizeInUsd,pnlPnl:'1000000000000000000000',
    pnlUncappedPnl:'1000000000000000000000',feesFundingFeeAmount:'2000000',feesOrderFeeForReceiverAmount:'0'};
  const result = await check('gmtrade',gmtrade([partial,entry]));
  assert.equal(result.dailyComplete,true,result.dailyReason);
  assert.deepEqual(result.cashflows.map(r => [r.time,r.amount]),[[start+1000,null]]);
  const zeroPaid = [{...partial,feesFundingFeeAmount:'0'},entry];
  const zero = await check('gmtrade',gmtrade(zeroPaid));
  assert.deepEqual(zero.cashflows.map(r => [r.time,r.amount]),[[start+1000,'10']]);
  const {createGuardService} = await import('../extension/guard-evidence.js');
  const trackedReady = await createGuardService({clock:()=>now,fetcher:gmtrade(zeroPaid)})('gmtrade',{account,timeZone:'UTC',dailyOnly:true});
  assert.deepEqual([trackedReady.daily.net,trackedReady.rules],['10',[]]);
  const held = await createGuardService({clock:()=>now,fetcher:gmtrade([partial,entry])})('gmtrade',{account,timeZone:'UTC',dailyOnly:true});
  assert.deepEqual([held.daily.net,held.rules],[null,[]]);
  partial.feesClaimableFundingFeeShortTokenAmount = '1000000';
  const claim = await check('gmtrade',gmtrade([partial,entry]));
  assert.ok(claim.cashflows.some(r => r.amount == null));
  const lookup = createGuardService({clock:()=>now,fetcher:gmtrade([partial,entry])});
  const tracked = await lookup('gmtrade',{account,timeZone:'UTC',dailyOnly:true});
  assert.deepEqual([tracked.daily.net,tracked.rules],[null,[]]);

});

test('Phoenix reconciles each side of a same-key reversal and sums only their allocated fees', async () => {
  const first = phoenixLifecycle('long-sol',false);
  const {record,trades,events,state} = first;
  record.reversedInto = 'short-sol';
  const flip = {...trades.at(-1),action:'open',sizeAfter:'-1',fees:'0.3',realizedPnl:'0'};
  const short = {...record,positionId:'short-sol',side:'short',status:'open',reversedFrom:record.positionId,reversedInto:null,
    openedAt:record.closedAt,closedAt:null,openKey:record.closeKey,closeKey:null,entrySize:'1',exitSize:'0',
    realizedPnl:'0',fees:'0.3',fundingPayment:'0',netPnl:'-0.3'};
  const flipEvent = {...events.at(-1),eventId:'short-open',kind:'open',sizeBefore:'0',sizeAfter:'-1',realizedPnl:'0'};
  state.snapshot.subaccounts[0].positions = [{symbol:'SOL',basePositionLots:'-1',basePositionUnits:'-1'}];
  const fetcher = async url => {
    const {pathname,searchParams} = new URL(url);
    if (pathname.includes('/trader/state/')) return Response.json(state);
    if (pathname.endsWith('/exchange/markets')) return Response.json([{symbol:'SOL',baseLotsDecimals:0}]);
    if (pathname.endsWith('/positions')) return page(searchParams.has('status') ? [record] : [short,record]);
    const next = pathname.includes('/short-sol/');
    return page(pathname.endsWith('/events') ? next ? [flipEvent] : events : next ? [flip] : trades);
  };
  const verified = await check('phoenix',fetcher);
  assert.equal(verified.dailyComplete,true,verified.dailyReason);
  assert.deepEqual(verified.cashflows.map(r => r.amount),['-2','9.7']);
  short.reversedFrom = null;
  assert.equal((await check('phoenix',fetcher)).dailyComplete,false);
});

test('simultaneous funding-only receipts on different markets carry no invented chain order', async () => {
  const a = phoenixLifecycle('sol',true), b = phoenixLifecycle('btc',true);
  b.record.marketSymbol = 'BTC';
  b.events.at(-1).fundingPayment = b.trades.at(-1).funding = b.record.fundingPayment = '2';
  b.record.netPnl = '-1';
  a.state.snapshot.subaccounts[0].positions = ['SOL','BTC'].map(symbol => ({symbol,basePositionLots:'1'}));
  const fetcher = async url => {
    const {pathname,searchParams} = new URL(url);
    if (pathname.includes('/trader/state/')) return Response.json(a.state);
    if (pathname.endsWith('/exchange/markets')) return Response.json(['SOL','BTC'].map(symbol => ({symbol,baseLotsDecimals:0})));
    if (pathname.endsWith('/positions')) return page(searchParams.has('status') ? [] : [a.record,b.record]);
    const data = pathname.includes('/btc/') ? b : a;
    return page(pathname.endsWith('/trades') ? data.trades : data.events);
  };
  const evidence = await check('phoenix',fetcher);
  assert.equal(evidence.dailyComplete,true,evidence.dailyReason);
  assert.deepEqual(evidence.cashflows.map(r => r.amount).sort(),['-2','2']);
  assert.ok(evidence.cashflows.every(r => r.sequence == null));
});

test('Phoenix keeps verified slot order when funding has no in-slot index on multiple markets', async () => {
  const {createGuardService} = await import('../extension/guard-evidence.js');
  const sol = phoenixLifecycle('sol',false), btc = phoenixLifecycle('btc',true);
  btc.record.marketSymbol = 'BTC';
  sol.state.snapshot.subaccounts[0].positions = [{symbol:'BTC',basePositionLots:'1'}];
  const close = sol.trades.at(-1), event = sol.events.at(-1);
  close.timestamp = event.timestamp = sol.record.closedAt = iso(start+1000);
  const fetcher = async url => {
    const {pathname,searchParams} = new URL(url);
    if (pathname.includes('/trader/state/')) return Response.json(sol.state);
    if (pathname.endsWith('/exchange/markets')) return Response.json([{symbol:'BTC',baseLotsDecimals:0}]);
    if (pathname.endsWith('/positions')) return page(searchParams.has('status') ? [sol.record] : [btc.record,sol.record]);
    const position = pathname.includes('/btc/') ? btc : sol;
    return page(pathname.endsWith('/trades') ? position.trades : position.events);
  };
  const args = {account,timeZone:'UTC',dailyBasis:'posted-cashflows',dailyLimit:'3'};
  for (const [slot,status] of [[4,'active'],[3,'unknown']]) {
    close.slot = event.slot = sol.record.closeKey.slot = slot;
    const result = await createGuardService({fetcher,clock:() => now})('phoenix',args);
    assert.equal(result.daily.net,'6');
    assert.equal(result.rules[0].status,status);
    assert.equal(result.rules[0].time,status === 'active' ? start+1000 : undefined);
  }
});

function twoPhoenixLifecycles() {
  const {summary,fills,state} = guardFixtures(now);
  const records = [0,1].map(i => {
    const trades = fills.map((t,j) => {
      const slot = 2*i+j+1;
      return {...t,slot,timestamp:iso(start+slot*1000),...(i && j && {price:'105',realizedPnl:'5'})};
    });
    const [a,b] = trades;
    const key = t => ({slot:t.slot,slotIndex:t.slotIndex,eventIndex:t.eventIndex});
    const p = {...summary,positionId:'p'+i,openedAt:a.timestamp,closedAt:b.timestamp,openKey:key(a),closeKey:key(b),
      ...(i && {avgExitPrice:'105',realizedPnl:'5',netPnl:'4.8'})};
    const events = trades.map((t,j) => ({eventId:p.positionId+'-'+t.slot,slot:t.slot,timestamp:t.timestamp,kind:t.action,
      sizeBefore:j?'1':'0',sizeAfter:t.sizeAfter,tradeSize:t.size,price:t.price,realizedPnl:t.realizedPnl,fundingPayment:'0'}));
    return {p,events,trades};
  });
  let reads=0;
  const scenario = { records, unavailable:null, endpoint:'events', slots:[123], indexes:[3], async fetcher(raw) {
    const {pathname} = new URL(raw);
    if (pathname.includes('/trader/state/')) {
      const n = reads++;
      return Response.json({...state, slot:scenario.slots[Math.min(n,scenario.slots.length-1)],
        slotIndex:scenario.indexes[Math.min(n,scenario.indexes.length-1)]});
    }
    if (pathname.endsWith('/positions')) return page(records.map(r => r.p).toReversed());
    const item = records.find(r => pathname.includes('/'+r.p.positionId+'/'));
    if (item && scenario.unavailable === item.p.positionId && pathname.endsWith('/'+scenario.endpoint))
      return new Response(null,{status:503});
    if (item && pathname.endsWith('/trades')) return page(item.trades);
    if (item && pathname.endsWith('/events')) return page(item.events);
    assert.fail('Unexpected Phoenix fixture endpoint');
  } };
  return scenario;
}

test('Phoenix requires snapshots in chain order which cover the last receipt even when both balances are zero', async () => {
  for (const [slots,indexes,complete] of [
    [[123,1],[0],false], [[4,4],[2,1],false], [[1,123],[0],false],
    [[4,4],[1],false], [[4,4],[2],true],
  ]) {
    const fixture = twoPhoenixLifecycles();
    Object.assign(fixture,{slots,indexes});
    const result = await check('phoenix',fixture.fetcher);
    assert.equal(result.dailyComplete,complete,JSON.stringify([slots,indexes]));
  }
});

for (const endpoint of ['events','trades']) test('Phoenix preserves a proved posting-day crossing through a later missing '+endpoint+' page and recovery', async () => {
  const {createGuardService} = await import('../extension/guard-evidence.js');
  const f = twoPhoenixLifecycles();
  let at = now;
  const lookup = createGuardService({fetcher:f.fetcher,clock:() => at});
  const args = {account,timeZone:'UTC',dailyBasis:'posted-cashflows',dailyLimit:'1',ruleRevision:'first'};
  f.endpoint = endpoint;
  f.unavailable = 'p1'; // The first confirmed lifecycle loses 2.2 at +2s. The next opens at +3s.
  const first = await lookup('phoenix',args);
  assert.deepEqual([first.rules[0].status,first.rules[0].time,first.daily.net],['active',start+2000,null]);
  at += 31_000;
  assert.equal((await lookup('phoenix',args)).rules[0].time,start+2000);
  const raised = {...args,dailyLimit:'3',ruleRevision:'second'};
  assert.equal((await lookup('phoenix',raised)).rules[0].status,'unknown');
  f.unavailable = null;
  at += 31_000;
  const recovered = await lookup('phoenix',args);
  assert.deepEqual([recovered.rules[0].status,recovered.rules[0].time,recovered.daily.net],['active',start+2000,'2.6']);
  assert.equal((await lookup('phoenix',raised)).rules[0].status,'inactive');
  const tracked = await lookup('phoenix',{account,timeZone:'UTC',dailyOnly:true});
  assert.deepEqual([tracked.daily.net,tracked.rules],['2.6',[]]);
  f.unavailable = 'p0';
  at += 31_000;
  assert.equal((await lookup('phoenix',args)).rules[0].status,'unknown');
  at = start+86_400_000+1000;
  assert.equal((await lookup('phoenix',args)).rules[0].status,'inactive');
});

test('Phoenix can verify the daily guard from settled funding on an open position', async () => {
  const data=phoenixLifecycle('sol',true);
  Object.assign(data.state.snapshot.subaccounts[0].positions[0],{takeProfitTriggers:[],stopLossTriggers:[],
    conditionalTakeProfitTriggers:[],conditionalStopLossTriggers:[]});
  const query=phoenix(data);
  const fetcher=url=>new URL(url).pathname.endsWith('/exchange/markets')
    ? Response.json([{marketStatus:'active',symbol:'SOL',baseLotsDecimals:3}]) : query(url);
  let clock=start-4000;
  const guard=createGuardService({clock:()=>clock,fetcher,freshnessPolicies:{
    phoenix:{ttlMs:5000,calibration:'loopback',route:'phoenix'}}});
  clock=start+1001;
  const msg={account,timeZone:'UTC',dailyBasis:'posted-cashflows',dailyLimit:'1',symbol:'SOL'};
  const result=await guard('phoenix',msg);
  assert.equal(result.rules[0].status,'active');
  assert.equal(result.position,'1');
  assert.deepEqual(result.freshness.history,{verified:true,sourceAt:start+1000,sequence:'3/*'});
  assert.equal(result.freshness.state.sequence,'123/0');
  assert.ok(result.validUntil>clock);
  // The two inventory snapshots both cover settled funding. A third state
  // fetched for a click must not regress behind either snapshot.
  let reads = 0;
  clock = start-4000;
  const regressed = createGuardService({clock:()=>clock,freshnessPolicies:{
    phoenix:{ttlMs:5000,calibration:'loopback',route:'phoenix'}},fetcher:url=>{
    if (new URL(url).pathname.includes('/trader/state/'))
      return Response.json({...data.state,slot:++reads===3 ? 122 : 123});
    return fetcher(url);
  }});
  clock=start+1001;
  const stale = await regressed('phoenix',msg);
  assert.equal(reads,3);
  assert.equal(stale.rules[0].status,'active');
  assert.equal(stale.validUntil,0);
  data.state.slot=3;
  assert.equal((await check('phoenix',fetcher)).dailyComplete,false);
});

test('Phoenix keeps a confirmed crossing before a missing position in the same millisecond', async () => {
  const {createGuardService} = await import('../extension/guard-evidence.js');
  for (const endpoint of ['events','trades']) {
    const fixture = twoPhoenixLifecycles(), next = fixture.records[1];
    const tied = fixture.records[0].p.closedAt;
    next.p.openedAt = next.trades[0].timestamp = next.events[0].timestamp = tied;
    next[endpoint] = [];
    const result = await createGuardService({fetcher:fixture.fetcher,clock:() => now})('phoenix',{
      account,timeZone:'UTC',dailyBasis:'posted-cashflows',dailyLimit:'1',
    });
    assert.deepEqual([result.rules[0].status,result.rules[0].time,result.daily.net],['active',start+2000,null]);
  }
});

test('a later indexed Phoenix gap preserves earlier losses even with unindexed funding in the slot', async () => {
  const {createGuardService} = await import('../extension/guard-evidence.js');
  const {records:[a,b]} = twoPhoenixLifecycles(), btc = phoenixLifecycle('btc',true);
  btc.record.marketSymbol = 'BTC';
  btc.state.snapshot.subaccounts[0].positions = [{symbol:'BTC',basePositionLots:'1'}];
  const tied = a.p.closedAt;
  a.trades[1].slot = a.events[1].slot = a.p.closeKey.slot = 3;
  b.p.openedAt = b.trades[0].timestamp = b.events[0].timestamp = btc.events.at(-1).timestamp = tied;
  b.p.openKey.slotIndex = b.trades[0].slotIndex = 3;
  b.events = [];
  const fetcher = async url => {
    const {pathname,searchParams} = new URL(url);
    if (pathname.includes('/trader/state/')) return Response.json(btc.state);
    if (pathname.endsWith('/exchange/markets')) return Response.json([{symbol:'BTC',baseLotsDecimals:0}]);
    if (pathname.endsWith('/positions')) return page(searchParams.has('status') ? [a.p,b.p] : [a.p,b.p,btc.record]);
    const position = pathname.includes('/p0/') ? a : pathname.includes('/p1/') ? b : btc;
    return page(pathname.endsWith('/trades') ? position.trades : position.events);
  };
  const args = {account,timeZone:'UTC',dailyBasis:'posted-cashflows',dailyLimit:'1'};
  for (const [funding,status] of [[-2,'active'],[0,'active'],[1,'active'],[3,'unknown']]) {
    btc.events.at(-1).fundingPayment = btc.trades.at(-1).funding = btc.record.fundingPayment = String(funding);
    btc.record.netPnl = String(-3+funding);
    const result = await createGuardService({fetcher,clock:() => now})('phoenix',args);
    assert.deepEqual([result.rules[0].status,result.rules[0].time,result.daily.net],
      [status,status === 'active' ? start+2000 : undefined,null]);
  }
});

test('Phoenix locates an empty detail history only when the other endpoint verifies the position boundary', async () => {
  const {createGuardService} = await import('../extension/guard-evidence.js');
  const args = {account,timeZone:'UTC',dailyBasis:'posted-cashflows',dailyLimit:'1'};
  async function outcome(recordsAt, missing, conflict = false) {
    const fixture = twoPhoenixLifecycles(), p = fixture.records[recordsAt];
    for (const endpoint of missing) p[endpoint] = [];
    if (conflict) p.p.openedAt = iso(start + 3500);
    const result = await createGuardService({fetcher:fixture.fetcher,clock:() => now})('phoenix',args);
    return [result.rules[0].status,result.rules[0].time,result.daily.net];
  }
  for (const endpoint of ['events','trades']) {
    assert.deepEqual(await outcome(1,[endpoint]),['active',start+2000,null]);
    assert.deepEqual(await outcome(0,[endpoint]),['unknown',undefined,null]);
    assert.deepEqual(await outcome(1,[endpoint],true),['unknown',undefined,null]);
  }
  assert.deepEqual(await outcome(1,['events','trades']),['unknown',undefined,null]);
});

test('Phoenix quarantines conflicting account snapshots at one coordinate across market tabs', async () => {
  for (const variant of ['order leg','other subaccount','inventory snapshots']) {
    const data = phoenixLifecycle('sol',true);
    Object.assign(data.state.snapshot.subaccounts[0].positions[0],{takeProfitTriggers:[],stopLossTriggers:[],
      conditionalTakeProfitTriggers:[],conditionalStopLossTriggers:[]});
    const query = phoenix(data);
    let reads = 0, now = start-4000, conflict = true;
    const fetcher = url => {
      const path = new URL(url).pathname;
      if (path.includes('/trader/state/')) {
        const value = structuredClone(data.state);
        reads++;
        if (conflict && reads === (variant === 'inventory snapshots' ? 2 : 3)) {
          if (variant === 'order leg') value.snapshot.subaccounts[0].positions=[];
          else value.snapshot.subaccounts.push({subaccountIndex:1,orders:[],positions:[],triggers:[],splines:[]});
        }
        return Response.json(value);
      }
      if (path.endsWith('/exchange/markets')) return Response.json([{marketStatus:'active',symbol:'SOL',baseLotsDecimals:3}]);
      return query(url);
    };
    const guard = createGuardService({clock:()=>now,fetcher,
      freshnessPolicies:{phoenix:{ttlMs:5000,calibration:'loopback',route:'phoenix'}}});
    const args = {account,timeZone:'UTC',dailyBasis:'posted-cashflows',dailyLimit:'1',symbol:'SOL'};
    now = start+1001;
    const result = await guard('phoenix',args);
    assert.deepEqual([result.validUntil,result.position,result.pdaConflicted],[0,null,true],variant);
    conflict = false;
    const otherTab = await guard('phoenix',{...args,symbol:'ETH'});
    assert.deepEqual([otherTab.validUntil,otherTab.position,otherTab.pdaConflicted],[0,null,true],variant);
    // A genuinely newer source and PDA state can establish a clean version.
    data.state.slot++;
    data.events.at(-1).timestamp = iso(start+8000);
    now = start+8001;
    const restored = await guard('phoenix',args);
    assert.deepEqual([restored.position,restored.validUntil>now,restored.rules[0].status],['1',true,'active'],variant);
  }
});
