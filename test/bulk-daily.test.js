import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuardService } from '../extension/guard-evidence.js';
import { createLiveService } from '../extension/live-worker.js';
import { evaluateOrder } from '../extension/order-control.js';
import { dailyProjection } from '../extension/daily-pnl.js';

const account = '11111111111111111111111111111111';
const sol = 'SOL-USD', btc = 'BTC-USD';
const midnight = Date.parse('2026-12-08T15:00:00Z');
const ns = ms => String(BigInt(midnight + ms) * 1_000_000n);
const config = { account, timeZone: 'Asia/Tokyo', dailyLimit: '100' };
const fill = (slot, ms, isBuy, amount, price, fee = '0', symbol = sol) => ({
  slot, sequence: 1, iso: false, timestamp: ns(ms), symbol, maker: null, taker: account,
  isBuy, amount, price, fee, orderIdTaker: 't-' + slot, reasonCode: 0,
});
const funding = (slot, ms, payment, size = '1') => ({
  slot, sequence: 1, iso: false, owner: account, timestamp: ns(ms), symbol: sol, payment, size,
});
const settlement = (first, last, quantity, totalVolume, avgOpenPrice, avgClosePrice, realizedPnl, fees, funding = 0) => ({
  symbol: first.symbol, owner: account, iso: false, openTime: first.timestamp, closeTime: last.timestamp,
  closeSlot: last.slot, sequence: last.sequence, quantity, totalVolume, avgOpenPrice, avgClosePrice,
  realizedPnl, fees, funding, closeReason: 'normal',
});
function fixture({ fills = [], payments = [], positions = [], live = [], pages = () => ({}),
    clock = () => midnight + 60_000, snapshots, margins, paginate = false } = {}) {
  let reads = 0;
  const requests = [];
  const fetcher = async (url, init) => {
    if (String(url).endsWith('/exchangeInfo')) return Response.json([sol, btc].map(symbol =>
      ({ symbol, sizeDecimals: 3, sizeIncrement: '0.001' })));
    const query = JSON.parse(init.body);
    assert.equal(query.user, account);
    requests.push(query);
    if (query.type === 'fullAccount') {
      const index = reads++;
      const positions = snapshots ? snapshots[index] : live;
      const margin = margins?.[index];
      return Response.json([{ fullAccount: { kind: 'MasterEOA', owner: account, positions, margin, openOrders: [] } }]);
    }
    const rows = { fills, positions, fundingHistory: payments }[query.type].slice().reverse();
    const hasMore = paginate && rows.length > 1 && !query.cursor;
    const data = hasMore ? rows.slice(0, 1) : query.cursor ? rows.slice(1) : rows;
    const page = { coverage: 'complete', startSlot: 0, endSlot: 100, asOfSlot: 100, hasMore,
      nextCursor: hasMore ? 'next' : null, ...pages(query.type, query.cursor) };
    return new Response(JSON.stringify({ data, page }).replaceAll('"exact"', '-0.100000000000000001'));
  };
  const guard = createGuardService({ fetcher, clock });
  return { read: (options = {}) => guard('bulk', { ...config, ...options }), guard, requests };
}

function recovered() {
  const fills = [fill(1, -8000, true, 2, 150, '-1'), fill(2, -5000, false, 1, 147),
    fill(4, 2000, false, 1, 51, '-0.5'), fill(5, 3000, false, 1, 100, '0.1', btc),
    fill(6, 4000, true, 1, 20, '-0.1', btc)];
  const payments = [funding(3, 0, '-0.5')];
  const positions = [settlement(fills[0], fills[2], 2, 4, 150, 99, -102, '-1.5', '-0.5'),
    settlement(fills[3], fills[4], -1, 2, 100, 20, 80, 0)];
  return { fills, payments, positions };
}

test('BULK posts each fee, partial realization and funding once, across markets and local days', async () => {
  const input = recovered();
  const api = fixture({ ...input, paginate: true });
  const r = await api.read();
  assert.equal(r.daily.status, 'verified');
  assert.equal(r.daily.net, '-20');
  assert.equal(r.daily.start, midnight);
  assert.equal(r.daily.end, midnight + 86400000);
  assert.equal(r.rules[0].time, midnight + 2000);
  assert.equal(r.rules[0].status, 'active');
  assert.equal(r.rules[0].until, r.daily.end);
  assert.ok(api.requests.some(q => q.type === 'fills' && q.cursor));
  assert.ok(api.requests.some(q => q.type === 'positions' && q.cursor));
  assert.equal((await api.read({dailyLimit:'100.000000000000000001'})).rules[0].status, 'inactive');
  assert.equal((await api.read({timeZone:'UTC'})).daily.net, '-24');
  assert.equal((await fixture(input).read()).rules[0].status, 'active', 'restart replays the earlier breach');
  const order = { now: midnight + 60000, routeVerified: true, positionFresh: true, mode:'net',
    position:'2', side:'buy', quantity:'2', operation:'order', rules:r.rules };
  assert.equal(evaluateOrder(order).decision, 'pause');
  assert.equal(evaluateOrder({...order, side:'sell'}).decision, 'pass');
  assert.equal(evaluateOrder({...order, operation:'cancel'}).decision, 'pass');
});

test('reopening a market does not erase a settled loss from the independent cooldown', async () => {
  const base = recovered();
  base.fills.push(fill(8, 6000, true, 1, 100));
  const live = [{symbol:sol, size:1, price:100}];
  for (const coverage of ['complete', 'partial']) {
    const pages = type => type === 'fundingHistory' ? {coverage} : {};
    const api = fixture({...base, live, pages});
    const read = lossThreshold => api.read({dailyLimit:'200', lossThreshold, cooldownMs:120000});
    const r = await read('104');
    assert.equal(r.rules[0].status, coverage === 'complete' ? 'inactive' : 'unknown');
    assert.equal(r.rules[1].status, 'active');
    assert.equal(r.rules[1].time, midnight + 2000);
    assert.equal((await read('104.000000000000000001')).rules[1].status,
      coverage === 'complete' ? 'inactive' : 'unknown');
  }
});

test('zones sharing a start but not an end on a DST transition expire independently', async () => {
  const end = Date.parse('2026-03-09T06:00:00Z');
  const api = fixture({clock:() => end - 1000});
  const phoenix = await api.read({timeZone:'America/Phoenix'});
  const denver = await api.read({timeZone:'America/Denver'});
  assert.equal(phoenix.daily.start, denver.daily.start);
  assert.equal(phoenix.daily.end, end + 3600000);
  assert.equal(denver.daily.end, end);
  assert.equal(denver.daily.validUntil, end);
  assert.equal(denver.validUntil, 0); // The displayed amount has a date boundary; fullAccount cannot date the order state.
});

test('remaining basis survives reductions and increases on a still-open master position', async () => {
  const fills = [fill(1, -2000, true, 3, 100, '-2'), fill(2, 0, false, 2, 90, '-1'),
    fill(3, 10, true, 1, 120, '0.05'), fill(5, 20, false, 1, 115, '-0.2')];
  const live = [{symbol:sol, size:'1', price:'110'}];
  const payments = [funding(4, 15, '0.25', '2')];
  const r = await fixture({fills, live, payments}).read({dailyLimit:'21'});
  assert.equal(r.daily.net, '-15.9');
  assert.equal(r.rules[0].status, 'active');
  assert.equal(r.rules[0].time, midnight);
  for (const bad of [{ price:'109' }, { size:'-1' }]) {
    const result = await fixture({fills, payments, snapshots:[live, [{...live[0], ...bad}], live]}).read();
    assert.equal(result.daily.net, null);
    assert.equal(result.rules[0].status, 'unknown');
  }
});

test('flip resets the entry basis and the two lifecycle fee allocations consume one fill fee', async () => {
  const fills = [fill(1, -1, true, 1, 110, '-0.02'), fill(2, 0, false, 2, 100, '-0.02'),
    fill(3, 1, true, 1, 99, '-0.02')];
  const positions = [settlement(fills[0], fills[1], 1, 2, 110, 100, -10, '-0.031'),
    settlement(fills[1], fills[2], -1, 2, 100, 99, 1, '-0.029')];
  const r = await fixture({fills, positions}).read({ dailyLimit:'10.02' });
  assert.equal(r.daily.net, '-9.04');
  assert.equal(r.rules[0].status, 'active');
});

test('BULK keeps sub-millisecond source order and exact fee literals when a loss is recovered immediately', async () => {
  const fills = [fill(1, 0, true, 1, 100, 'exact'), { ...fill(2, 0, false, 1, 101), timestamp:String(BigInt(ns(0)) + 1n) }];
  const positions = [settlement(fills[0], fills[1], 1, 2, 100, 101, 1, 'exact')];
  const r = await fixture({fills, positions}).read({dailyLimit:'0.100000000000000001'});
  assert.equal(r.daily.net, '0.899999999999999999');
  assert.equal(r.rules[0].status, 'active');
  assert.equal(r.rules[0].time, midnight);
});

test('incomplete windows, future events, off-grid sizes, unsupported and mismatched costs never establish a total', async () => {
  const base = recovered();
  const replace = (rows, fields) => [{ ...rows[0], ...fields }, ...rows.slice(1)];
  for (const patch of [
    {pages:type => type === 'positions' ? {coverage:'partial'} : {}},
    {pages:type => type === 'fundingHistory' ? {coverage:'unknown'} : {}},
    {pages:() => ({endSlot:90})},
    {fills:replace(base.fills,{amount:'2.0013'})}, {fills:replace(base.fills,{reasonCode:1})},
    {positions:replace(base.positions,{realizedPnl:-101})}, {positions:replace(base.positions,{fees:0})},
    {payments:replace(base.payments,{size:'2'})}, {payments:[]}, {clock:()=>midnight + 3000},
    {positions:[]}, {snapshots:[null, [], []]},
  ]) {
    const r = await fixture({...base,...patch}).read();
    assert.equal(r.daily.status, 'unknown', JSON.stringify(patch));
    assert.equal(r.daily.net, null);
    assert.ok(r.daily.reason);
    assert.equal(r.rules[0].status, 'unknown');
  }
  const p = await fixture({...base, pages:type => type === 'fundingHistory' ? {coverage:'partial'} : {}})
    .read({lossThreshold:'99',cooldownMs:120000});
  assert.deepEqual(p.rules.map(r => r.status), ['unknown','active']);
});

test('bounded slot windows require proof of the start of the local day, not identical moving tips', async () => {
  const pages = type => ({startSlot:1, endSlot:type === 'fills' ? 99 : 100, asOfSlot:type === 'fills' ? 99 : 100});
  const api = fixture({...recovered(), pages});
  assert.equal((await api.read()).daily.net, '-20');
  assert.equal((await api.read({timeZone:'UTC'})).daily.status, 'unknown');
  assert.equal((await fixture({pages}).read()).daily.net, null);
  assert.equal((await fixture().read()).daily.net, '0');
});

test('master account excludes isolated fills and funding and never accepts manual P&L as evidence', async () => {
  const isoPubkey = 'So11111111111111111111111111111111111111112';
  const iso = {iso:true, isoPubkey};
  const fills = [{...fill(1, 1, true, 1, 100, '-110'), ...iso}];
  const payments = [{...funding(2, 2, '-500'), ...iso}];
  const live = [{...iso,symbol:sol,price:100,size:1}];
  const api = fixture({fills,payments,live});
  const result = await api.read({dailyPnl:-500});
  assert.equal(result.daily.net, '0');
  assert.equal(result.rules[0].status, 'inactive');
  await assert.rejects(api.read({subaccount:1}));
  await assert.rejects(api.read({dailyOnly:true}));
  await assert.rejects(api.guard('bulk', { account, subaccount:1, timeZone:'UTC', dailyOnly:true }));
});

test('read-only mode expires at local midnight and never activates order rules', async () => {
  let now = midnight - 1;
  const {read, requests} = fixture({clock:()=>now});
  const options = {dailyOnly:true, dailyLimit:''};
  const a = await read(options);
  assert.equal(a.daily.net, '0');
  assert.equal(a.daily.validUntil, midnight);
  assert.deepEqual(a.rules, []);
  assert.equal(a.position, null);
  assert.equal(requests.filter(q=>q.type==='fullAccount').length, 2);
  now++;
  const b = await read(options);
  assert.equal(b.daily.start, midnight);
  assert.equal(b.daily.validUntil, midnight + 30000);
  assert.equal(requests.filter(q=>q.type==='fills').length, 2);
});

test('invalidating an in-flight history prevents the old net from returning to the panel', async () => {
  let release;
  const guard = createGuardService({clock:()=>midnight+1, readHistory:async () => {
    await new Promise(resolve=>{release = resolve;});
    return {dailyComplete:true, cashflows:[{time:midnight,amount:'-100'}]};
  }, readPosition:async ()=>'0'});
  const request = guard('bulk',config);
  guard.invalidate('bulk',config);
  release();
  const reply = await request;
  assert.equal(reply.daily.net,null);
  assert.equal(reply.daily.validUntil,0);
  assert.equal(reply.rules[0].status,'unknown');
});

test('automatic downside uses exact BULK net, labels saved plans and expires with history', async () => {
  let now = midnight + 60000;
  const bulk = {net:'1.000000000000000001', validUntil:now+30000};
  const projection = dailyProjection({bulk, baseline:1, timeZone:'UTC', asOf:now, holdMinutes:15, changes:[{cash:'-1',future:true},{cash:'0',future:true}]});
  assert.equal(projection.current, 1e-18);
  const saved = [];
  const service = createLiveService({clock:()=>now, savePlan:async plan=>saved.push(plan)});
  const draft = {side:'long', unit:'SOL', value:1, entryPrice:100, dailyPnl:1, dailySource:'bulk', dailyAccount:'11111111111111111111111111111112',
    dailyNetExact:bulk.net, dailyTimeZone:'UTC', dailyEnteredAt:now, dailyValidUntil:bulk.validUntil};
  const {estimate} = await service.estimate('bulk','tab',draft);
  assert.equal(estimate.validUntil,bulk.validUntil);
  await service.save('tab',estimate.id);
  assert.equal(saved[0].dailyAccount, draft.dailyAccount);
  assert.equal(saved[0].dailyProjection.source,'bulk');
  await assert.rejects(service.estimate('bulk','tab',{...draft,dailyAccount:undefined}));
  assert.equal(saved[0].dailyProjection.baselineExact,bulk.net);
  await assert.rejects(service.estimate('bulk','tab',{...draft,dailyPnl:2}));
  now = bulk.validUntil;
  await assert.rejects(service.estimate('bulk','tab',draft));
});

test('an open flip rejects impossible fee allocations and checks all reported open-position receipts', async () => {
  const fills = [fill(1, -10, true, 1, 100, '-0.02'), fill(2, 10, false, 2, 102, '-0.02')];
  const position = settlement(fills[0],fills[1],1,2,100,102,2,'-0.031');
  const current = {symbol:sol, price:102, size:-1, fees:'-0.009', funding:0, realizedPnl:0};
  const check = async (change, bad = {}) => (await fixture({
    fills, positions:[{...position,...change}], live:[{...current,...bad}],
  }).read()).daily.net;
  assert.equal(await check({}), '1.98');
  for (const fees of ['-100', '-0.019', '1']) assert.equal(await check({fees}), null);
  for (const bad of [{realizedPnl:1},{fees:'-0.01'},{funding:-1}]) assert.equal(await check({}, bad), null);
});

test('a complete day does not imply full coverage for a cooldown spanning midnight', async () => {
  const pages = () => ({startSlot:1});
  const api = fixture({...recovered(), pages});
  const read = (cooldownMs, lossThreshold = '200') => api.read({cooldownMs, lossThreshold});
  assert.equal((await read(60000)).rules[1].status, 'inactive');
  assert.equal((await read(120000)).rules[1].status, 'unknown');
  assert.equal((await read(120000, '104')).rules[1].status, 'active');
  assert.equal(api.requests.filter(q => q.type === 'positions').length, 1);
  const empty = await fixture({pages}).read({lossThreshold:'1', cooldownMs:60000});
  assert.equal(empty.rules[1].status, 'unknown');
});

test('separate settlements within a millisecond keep their exact close boundaries', async () => {
  const fills = [100, 90, 90, 100].map((price, i) => ({
    ...fill(i + 1, 10, i % 2 === 0, 1, price), timestamp:String(BigInt(ns(10)) + BigInt(i)),
  }));
  const positions = [settlement(fills[0], fills[1], 1, 2, 100, 90, -10, 0),
    settlement(fills[2], fills[3], 1, 2, 90, 100, 10, 0)];
  const r = await fixture({fills, positions}).read({dailyLimit:'10'});
  assert.equal(r.daily.net, '0');
  assert.equal(r.rules[0].status, 'active');
});

test('the cooldown does not expire on the millisecond just before its exact deadline', async () => {
  const fills = [fill(1, -1, true, 1, 100), {...fill(2, 0, false, 1, 90), timestamp:String(BigInt(ns(0)) + 1n)}];
  const positions = [settlement(fills[0], fills[1], 1, 2, 100, 90, -10, 0)];
  let now = midnight + 60000;
  const api = fixture({fills, positions, clock:() => now});
  const read = () => api.read({lossThreshold:'10', cooldownMs:60000});
  const r = await read();
  assert.equal(r.rules[1].status, 'active');
  assert.equal(r.rules[1].until, now + 1);
  now++;
  assert.equal((await read()).rules[1].status, 'inactive');
});

test('impossible settlement quantities, sub-ms discrepancies and missing evidence cannot certify a pause', async () => {
  for (const [key, patch] of [
    ['positions', {quantity:'4000000'}], ['positions', {iso:undefined}],
    ['positions', {openTime:String(BigInt(ns(-8000)) + 1n)}],
    ['positions', {closeTime:String(BigInt(ns(2000)) + 1n)}],
    ['fills', {reasonCode:undefined}], ['fills', {reason:false}], ['payments', {size:undefined}],
  ]) {
    const base = recovered();
    Object.assign(base[key][0], patch);
    const r = await fixture(base).read();
    assert.equal(r.daily.net, null, key + ' ' + Object.keys(patch));
    assert.equal(r.rules[0].status, 'unknown');
  }
});

test('a change in another market invalidates cached P&L and forces new history before the next decision', async () => {
  const moved = [{symbol:btc,price:100,size:1}];
  const api = fixture({...recovered(),snapshots:[[], [], [], moved, [], [], []]});
  assert.equal((await api.read()).daily.net,'-20');
  const stale = await api.read();
  assert.equal(stale.daily.net, null);
  assert.equal(stale.rules[0].status, 'unknown');
  assert.equal(stale.validUntil, 0);
  assert.equal((await api.read()).daily.net,'-20');
  assert.equal(api.requests.filter(q=>q.type==='fills').length,2);
});

test('a liquidation closed before today at a confirmed flat boundary does not poison today’s trading', async () => {
  const fills = [fill(1,-2000,true,1,100),{...fill(2,-1000,false,1,90),reasonCode:1},
    fill(3,0,false,1,110,'-0.1')];
  const positions = [{...settlement(fills[0],fills[1],1,2,100,90,-10,0),closeReason:'liquidation'}];
  const api = fixture({fills,positions,live:[{symbol:sol,size:-1,price:110}]});
  assert.equal((await api.read()).daily.net, '-0.1');
  assert.equal((await api.read({timeZone:'UTC'})).daily.net,null);
});

test('the design example counts today’s USD 10 close and USD 2 funding payment, excluding yesterday’s USD 3 loss', async () => {
  const fills = [fill(1,-5000,true,2,100), fill(2,-1,false,1,97), fill(4,1000,false,1,111,-1)];
  const payments = [funding(3,0,'-2.00000000000000000001')];
  const positions = [settlement(fills[0],fills[2],2,4,100,104,8,-1,'-2.00000000000000000001')];
  const api = fixture({fills,payments,positions});
  assert.equal((await api.read()).daily.net,'8');
  assert.equal((await api.read({timeZone:'UTC'})).daily.net,'5');
});

test('daily guards reject non-normal settlement reasons and empty uninitialized slot ranges', async () => {
  const base = recovered();
  base.positions[0].closeReason = 'adl';
  assert.equal((await fixture(base).read()).daily.net, null);
  assert.equal((await fixture({pages:()=>({endSlot:0,asOfSlot:0})}).read()).daily.net, null);
});

test('BULK rejects contradictory master and isolated identities in every history stream', async () => {
  const isoPubkey = 'So11111111111111111111111111111111111111112';
  for (const stream of ['fills', 'payments', 'positions']) {
    for (const patch of [{iso:true, isoPubkey:account}, {iso:false, isoPubkey}, {iso:0}]) {
      const base = recovered();
      Object.assign(base[stream][0], patch);
      await assert.rejects(fixture(base).read(), /口座区分|account type/);
    }
  }
});

test('invalid isolated snapshot flags cannot certify master exposure or daily P&L', async () => {
  const isoPubkey = 'So11111111111111111111111111111111111111112';
  for (const patch of [{iso:true, isoPubkey:account}, {iso:false, isoPubkey}, {iso:0},
    {iso:true, isoPubkey, owner:'other'}]) {
    const fills = [fill(1,0,true,1,100)];
    const live = [{symbol:sol, size:1, price:100, ...patch}];
    const r = await fixture({fills, live}).read();
    assert.equal(r.daily.net, null);
    assert.equal(r.position, null);
    assert.equal(r.rules[0].status, 'unknown');
  }
});

test('unknown or malformed closing reasons never certify the daily result', async () => {
  for (const closeReason of [1, undefined, null, '不明', '']) {
    const base = recovered();
    base.positions[0].closeReason = closeReason;
    const r = await fixture(base).read();
    assert.equal(r.daily.net, null);
    assert.equal(r.rules[0].status, 'unknown');
  }
});

test('a round trip during the history read invalidates a flat snapshot when local receipts change', async () => {
  for (const field of ['realizedPnl', 'fees', 'funding']) {
    const first = {[field]:0}, changed = {[field]:-160};
    const result = await fixture({margins:[first, changed, changed]}).read();
    assert.equal(result.daily.net, null, field);
    assert.equal(result.rules[0].status, 'unknown');
  }
});

test('polls compare only master receipts and never add lifetime balances to daily P&L', async () => {
  const first = {realizedPnl:100, fees:-20, funding:4};
  const stable = {...first, aggRealizedPnl:-30, aggFees:-21, aggFunding:2, unrealizedPnl:-300};
  const changed = {...stable, fees:'-20.000000000000000001'};
  const api = fixture({margins:[first, stable, first, changed, changed, changed, changed]});
  assert.equal((await api.read()).daily.net, '0');
  const stale = await api.read();
  assert.equal(stale.positionsChanged, true);
  assert.equal(stale.validUntil, 0);
  assert.equal(stale.daily.net, null);
  assert.equal(stale.rules[0].status, 'unknown');
  assert.equal((await api.read()).daily.net, '0');
  assert.equal(api.requests.filter(q=>q.type === 'fills').length, 2);
});

test('the explicitly selected posted daily limit includes every paginated BULK market and retains a recovered crossing', async () => {
  const api = fixture({ ...recovered(), paginate: true });
  const evidence = await api.read({ dailyBasis: 'posted-cashflows' });
  assert.deepEqual([evidence.daily.basis, evidence.daily.net, evidence.rules[0].status], ['posted-cashflows','-20','active']);
  assert.ok(api.requests.some(req => req.type === 'fills' && req.cursor));
  const cutoff = fixture({ ...recovered(), pages: () => ({ coverage:'partial' }) });
  const held = await cutoff.read({ dailyBasis:'posted-cashflows' });
  assert.deepEqual([held.daily.status, held.rules[0].status], ['unknown','unknown']);
});
