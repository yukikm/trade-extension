import test from 'node:test';
import assert from 'node:assert/strict';
import { assessGuardFreshness, guardRoutePolicies } from '../extension/guard-freshness.js';
import { createGuardService } from '../extension/guard-evidence.js';
import { retireGuardObservations, withGuardHistoryRead, withGuardObservation } from '../extension/guard-history-update.js';
import { evaluateOrder } from '../extension/order-control.js';

import { account, guardFixtures } from './venue-guard-fixtures.js';
const closeAt = Date.parse('2026-12-08T23:50:00Z'), midnight = Date.parse('2026-12-09T00:00:00Z');
const waitEnd = closeAt + 30 * 60_000;
const config = { account, timeZone:'UTC', dailyLimit:'3', dailyBasis:'posted-cashflows', lossThreshold:'3',
  cooldownMs:30*60_000, ruleVersion:2, ruleRevision:'r2' };
const marker = (sourceAt, sequence = '100') => ({ sourceAt, sequence, verified:true });
const calibrated = venue => ({ [venue]:{...guardRoutePolicies[venue],ttlMs:5000,calibration:'loopback-freshness-v1'} });
function click(e, now) {
  return evaluateOrder({ now, position:e.position, mode:'net', side:'buy', operation:'order',
    quantity:'1', routeVerified:true, positionFresh:now < e.validUntil, rules:e.rules }).decision;
}

test('all five routes separate measured source, request latency, saved rule and uncalibrated release TTL', () => {
  for (const [venue, policy] of Object.entries(guardRoutePolicies)) {
    const observation = { history:marker(closeAt), state:marker(closeAt + 500), historyStartedAt:closeAt,
      historyReceivedAt:closeAt+400, startedAt:closeAt, stateStartedAt:closeAt+400, receivedAt:closeAt+1000,
      localUntil:closeAt+30_000, ruleVersion:2, ruleRevision:'r2' };
    const unmeasured = assessGuardFreshness({ policy, ...observation });
    assert.deepEqual([unmeasured.route,unmeasured.ttlMs, unmeasured.validUntil,unmeasured.reason],
      [policy.route,null,0,'unmeasured_policy']);
    const check = fields => assessGuardFreshness({ policy:calibrated(venue)[venue], ...observation, ...fields });
    const valid = check({});
    assert.deepEqual([valid.historyLatencyMs,valid.stateLatencyMs,valid.latencyMs,valid.validUntil,valid.ruleRevision],
      [400,600,1000,closeAt+5000,'r2']);
    assert.equal(check({ receivedAt:closeAt+5000 }).reason,'expired');
    assert.equal(check({ history:marker(closeAt-5000) }).reason,'expired');
    assert.equal(check({ state:marker(closeAt+1001) }).reason,'future_source');
    assert.equal(check({ history:marker(closeAt+401) }).reason,'future_source');
    assert.equal(check({ stateReceivedAt:closeAt+499 }).reason,'future_source');
    assert.equal(check({ state:{sourceAt:closeAt,sequence:'5',verified:false} }).reason,'missing_source_clock');
    assert.equal(check({ history:null }).reason,'missing_source_clock');
    assert.equal(check({ receivedAt:closeAt-1 }).reason,'clock_changed');
    assert.equal(check({ invalidatedAt:closeAt }).reason,'awaiting_new_source');
    assert.equal(check({ policy:{...policy,ttlMs:5000} }).reason,'unmeasured_policy');
  }
});

test('Pacifica verified API fixtures reproduce 23:50, local midnight, 00:20 and a restarted worker', async () => {
  // The carry leg remains open. A dated zero-fee increase witnesses a new
  // exchange revision; the prior losing close remains in immutable history.
  let now = closeAt-1000, rows = [], seq = 100;
  const trade = (id, symbol, t, side, amount, price, pnl) =>
    ({account,history_id:id,symbol,created_at:t,side,amount,price,pnl,fee:'0'});
  const first = trade(1,'BTC',closeAt-3000,'open_long','1','100','0');
  const close = trade(2,'BTC',closeAt,'close_long','1','96','-4');
  function update(t) {
    seq++;
    rows.push(trade(seq,'SOL',t,'open_long','1','100','0'));
    now=t+1;
  }
  let wrongNonce=false;
  const fetcher = async raw => {
    const path = new URL(raw).pathname, page = data => Response.json({success:true,data,has_more:false,next_cursor:null,
      last_order_id:String(seq - Number(wrongNonce && path.endsWith('/orders')))});
    if (path.endsWith('/info')) return page(['SOL','BTC'].map(symbol=>({symbol,instrument_type:'perpetual'})));
    if (path.endsWith('/trades/history')) return page([first,close,...rows]);
    if (path.endsWith('/funding/history') || path.endsWith('/orders')) return page([]);
    if (path.endsWith('/positions')) return page([{account,symbol:'SOL',side:'bid',amount:String(rows.length),
      updated_at:rows.at(-1).created_at}]);
    throw Error('unexpected '+path);
  };
  const service = policies => createGuardService({clock:()=>now,fetcher,freshnessPolicies:policies});
  const live=service(calibrated('pacifica')), production=service();
  update(closeAt+1);
  const firstHit = await live('pacifica',config);
  assert.deepEqual(firstHit.rules.map(r=>[r.status,r.until]),[['active',midnight],['active',waitEnd]]);
  assert.equal(click(firstHit,now),'pause');
  assert.deepEqual([firstHit.freshness.history.sourceAt,firstHit.freshness.state.sequence,firstHit.freshness.ruleVersion],
    [closeAt+1,String(seq),2]);
  const held = await production('pacifica',config);
  assert.equal(click(held,now),'unknown');
  assert.equal(held.freshness.reason,'unmeasured_policy');
  const restarted = service(calibrated('pacifica'));
  const delayed = await restarted('pacifica',config);
  assert.equal(delayed.freshness.reason,'awaiting_new_source');
  update(midnight);
  const waiting = await restarted('pacifica',config);
  assert.deepEqual(waiting.rules.map(r=>r.status),['inactive','active']);
  assert.equal(click(waiting,now),'pause');
  assert.equal(waiting.rules[1].until, waitEnd);
  wrongNonce=true;
  const unbound = await restarted('pacifica',config);
  assert.equal(unbound.validUntil,0);
  assert.equal(unbound.freshness.state.verified,false);
  wrongNonce=false;
  update(waitEnd);
  const after = await restarted('pacifica',config);
  assert.deepEqual(after.rules.map(r=>r.status),['inactive','inactive']);
  assert.equal(click(after,now),'pass');
});

test('invalidation rejects old account states received afterwards and a delayed completion cannot replace a later read', async () => {
  let now = closeAt-100, sourceAt = closeAt, nonce='105', release;
  const guard=createGuardService({clock:()=>now,freshnessPolicies:calibrated('pacifica'),
    readHistory:async()=>({closes:[],closesComplete:true,historySource:marker(sourceAt)}),
    readPosition:async()=>{
      const stateSource=marker(sourceAt,nonce);
      if (release === null) await new Promise(resolve=>{release=resolve;});
      return {position:'0',stateSource};
    }});
  now=closeAt+1;
  const initial=await guard('pacifica',config);
  assert.ok(initial.validUntil>now);
  guard.invalidate('pacifica',config);
  assert.equal(guard.deliveryIsCurrent(initial),false);
  assert.equal((await guard('pacifica',config)).freshness.reason,'awaiting_new_source');
  sourceAt=closeAt+15;now=sourceAt+1;nonce='106';
  guard.invalidate('pacifica',config);
  sourceAt=now+1;now=sourceAt+1;
  assert.ok((await guard('pacifica',config)).validUntil>now);
  nonce='104';
  assert.equal((await guard('pacifica',config)).freshness.reason,'source_regressed');
  nonce='107';release=null;
  const older=guard('pacifica',config);
  while (!release) await new Promise(resolve=>setImmediate(resolve));
  const latest=await guard('pacifica',config);
  release();
  const late=await older;
  assert.equal(late.freshness.reason,'invalidated');
  assert.equal(guard.deliveryIsCurrent(late),false);
  assert.equal(guard.deliveryIsCurrent(latest),true);
});

test('a partial fill or cancellation on a different market invalidates cached evidence for the whole account', async () => {
  for (const venue of ['bulk','pacifica']) {
    let orders = [], now=closeAt;
    const guard = createGuardService({ clock:()=>now, readHistory:async()=>({closes:[],closesComplete:true}), fetcher:async raw => {
      if (venue === 'bulk') return Response.json([{fullAccount:{owner:account,kind:'MasterEOA',positions:[],openOrders:orders}}]);
      return Response.json({success:true,data:new URL(raw).pathname.endsWith('/orders') ? orders : []});
    }});
    const start = await guard(venue,{...config,symbol:'SOL'});
    const read = () => guard(venue,{...config,symbol:'BTC'});
    now++;
    orders = [{symbol:'ETH', orderId:'8',order_id:8,initial_amount:'3',originalSize:'3',filledSize:'0',filled_amount:'0'}];
    assert.equal((await read()).positionsChanged,true);
    assert.equal(guard.deliveryIsCurrent(start),false);
    assert.notEqual((await read()).positionsChanged,true);
    orders[0].filledSize=orders[0].filled_amount='1';
    assert.equal((await read()).positionsChanged,true);
    orders=[];
    assert.equal((await read()).positionsChanged,true);
  }
});

test('Pacifica rejects lower and contradictory account generations across market tabs', async () => {
  let now=closeAt-1000, sourceAt=closeAt, nonce=110, btc='2', changeDuringRead=false;
  const fetcher = async url => {
    const orders = new URL(url).pathname.endsWith('/orders');
    const positions = [{account,symbol:'SOL',side:'bid',amount:'1',updated_at:sourceAt},
      {account,symbol:'BTC',side:'ask',amount:btc,updated_at:sourceAt}];
    if (!orders && changeDuringRead) btc=btc==='3' ? '4' : '3';
    return Response.json({success:true,data:orders ? [] : positions,last_order_id:String(nonce)});
  };
  const guard = createGuardService({clock:()=>now,fetcher,freshnessPolicies:calibrated('pacifica'),
    readHistory:async()=>({closes:[],closesComplete:true,historySource:marker(sourceAt)})});
  const read = symbol => guard('pacifica',{...config,symbol});
  now=closeAt+1;
  const first=await read('SOL');
  assert.ok(first.validUntil>now);
  nonce=109;sourceAt--;btc='1';
  assert.equal((await read('BTC')).freshness.reason,'source_regressed');
  nonce=110;sourceAt++;btc='2.00';
  assert.ok((await read('BTC')).validUntil>now);
  btc='1';
  const conflict=await read('BTC');
  assert.equal(conflict.validUntil,0);
  assert.equal(conflict.positionsChanged,true);
  assert.equal(guard.deliveryIsCurrent(first),false);
  btc='2';
  assert.equal((await read('SOL')).freshness.reason,'source_regressed');
  now+=6000;sourceAt=now-1;nonce++;
  assert.ok((await read('BTC')).validUntil>now);
  // The two position endpoints change mid-read while claiming the same nonce.
  changeDuringRead=true;btc='3';
  assert.equal((await read('SOL')).positionsChanged,true);
  changeDuringRead=false;
  assert.equal((await read('BTC')).validUntil,0);
  now+=6000;sourceAt=now-1;nonce++;
  assert.ok((await read('SOL')).validUntil>now);
  nonce++;sourceAt--;
  assert.equal((await read('BTC')).freshness.reason,'source_regressed');
});

test('calibrated routes re-read history when the source age expires ahead of the 30 second cache', async () => {
  let now=closeAt-2000, sourceAt=closeAt-1000, reads=0;
  const guard=createGuardService({clock:()=>now,freshnessPolicies:calibrated('pacifica'),
    readHistory:async()=>{reads++;return {closes:[],closesComplete:true,historySource:marker(sourceAt)};},
    readPosition:async()=>({position:'1',stateSource:marker(sourceAt)})});
  now=closeAt;
  const first=await guard('pacifica',config);
  assert.equal(first.validUntil,closeAt+4000);
  now+=3999;
  assert.equal((await guard('pacifica',config)).validUntil,first.validUntil);
  assert.equal(reads,1);
  now++;sourceAt=now-1;
  const renewed=await guard('pacifica',config);
  assert.equal(reads,2);
  assert.ok(renewed.validUntil>now);
  assert.equal(renewed.freshness.history.sourceAt,sourceAt);
});


test('Phoenix requires the state to cover the final fill when opening and closing share a timestamp', async () => {
  for (const [openKey,closeKey] of [
    [{slot:1,slotIndex:2,eventIndex:0},{slot:2,slotIndex:2,eventIndex:0}],
    [{slot:2,slotIndex:2,eventIndex:0},{slot:2,slotIndex:10,eventIndex:0}],
    [{slot:2,slotIndex:2,eventIndex:1},{slot:2,slotIndex:2,eventIndex:10}],
  ]) {
    const {summary,fills,state} = guardFixtures(closeAt);
    Object.assign(summary,{openedAt:new Date(closeAt).toISOString(),closedAt:new Date(closeAt).toISOString(),openKey,closeKey});
    Object.assign(fills[0],openKey,{timestamp:summary.openedAt});
    Object.assign(fills[1],closeKey,{timestamp:summary.closedAt});
    const fetcher = async url => {
      const path = new URL(url).pathname;
      if (path.includes('/trader/state/')) return Response.json(state);
      assert.ok(path.endsWith('/positions') || path.endsWith('/trades'));
      return Response.json({data:path.endsWith('/positions') ? [summary] : fills,hasMore:false,nextCursor:null});
    };
    for (const daily of [false,true]) {
      let now = closeAt - 1;
      const service = createGuardService({clock:()=>now,fetcher,freshnessPolicies:calibrated('phoenix')});
      const args = {account,symbol:'SOL',timeZone:'UTC',lossThreshold:'1',cooldownMs:60_000,
        ...(daily && {dailyLimit:'1',dailyBasis:'closed-positions'})};
      now = closeAt + 1;
      for (const [slot,slotIndex,covered] of [
        [closeKey.slot-1,closeKey.slotIndex,false], [closeKey.slot,closeKey.slotIndex-1,false],
        [closeKey.slot,closeKey.slotIndex,true], [closeKey.slot+1,0,true],
      ]) {
        if (!slot) continue;
        Object.assign(state,{slot,slotIndex});
        const evidence = await service('phoenix',args);
        assert.equal(evidence.rules.at(-1).status,'active');
        assert.deepEqual(evidence.freshness.history,{verified:true,sourceAt:closeAt,
          sequence:[closeKey.slot,closeKey.slotIndex,closeKey.eventIndex].join('/')});
        assert.equal(evidence.validUntil>now,covered);
        assert.equal(click(evidence,now),covered ? 'pause' : 'unknown');
      }
    }
  }
});

test('a Phoenix cooldown checks later non-loss closes before trusting the current position', async () => {
  const key = slot => ({slot,slotIndex:2,eventIndex:0});
  const iso = delta => new Date(closeAt+delta).toISOString();
  const msg = {account,symbol:'SOL',timeZone:'UTC',lossThreshold:'1',cooldownMs:60_000};
  for (const [price,gross,net] of [['102','2','1.8'],['100.2','0.2','0']]) {
    const {summary,fills,state} = guardFixtures(closeAt);
    const loss = {...summary,openedAt:iso(-1000),closedAt:iso(0)};
    const next = {...summary,positionId:'next',openedAt:iso(1),closedAt:iso(2),openKey:key(3),closeKey:key(4),
      avgExitPrice:price,realizedPnl:gross,netPnl:net};
    let missing = false;
    const fetcher = async raw => {
      const path = new URL(raw).pathname;
      if (path.includes('/trader/state/')) return Response.json(state);
      if (path.endsWith('/exchange/markets')) return Response.json([{symbol:'SOL',marketStatus:'active',baseLotsDecimals:2}]);
      const later = path.includes('/next/');
      if (later && missing) return new Response(null,{status:503});
      const p = later ? next : loss;
      const data = path.endsWith('/positions') ? [next,loss] : [
        {...fills[0],...p.openKey,timestamp:p.openedAt},
        {...fills[1],...p.closeKey,timestamp:p.closedAt,price:p.avgExitPrice,realizedPnl:p.realizedPnl},
      ];
      return Response.json({data,hasMore:false,nextCursor:null});
    };
    for (missing of [false,true]) for (const slot of [3,4]) {
      let now = closeAt-100;
      const guard = createGuardService({clock:()=>now,fetcher,freshnessPolicies:calibrated('phoenix')});
      now = closeAt+10;
      state.slot = slot;
      state.slotIndex = 2;
      state.snapshot.subaccounts[0].positions = slot===4 ? [] : [{symbol:'SOL',basePositionLots:'100',basePositionUnits:'1',
        takeProfitTriggers:[],stopLossTriggers:[],conditionalTakeProfitTriggers:[],conditionalStopLossTriggers:[]}];
      const result = await guard('phoenix',msg);
      assert.equal(result.rules[0].time,closeAt);
      assert.equal(result.freshness.history.sequence,missing ? '2/2/0' : '4/2/0');
      assert.equal(result.validUntil>now,slot===4);
      assert.equal(evaluateOrder({now,position:result.position,mode:'net',side:'sell',operation:'order',quantity:'1',
        routeVerified:true,positionFresh:result.validUntil>now,rules:result.rules}).decision,slot===4 ? 'pause' : 'unknown');
    }
  }
});


test('competing tabs finish independent native identity checks while daily tracking proceeds separately', async () => {
  let now = closeAt - 10, positionReads = 0;
  const guard = createGuardService({ clock: () => now, freshnessPolicies: calibrated('bulk'),
    readHistory: async () => ({ historySource: marker(now), dailyComplete: true, cashflows: [], closesComplete: true, closes: [] }),
    readPosition: async () => { positionReads++; return { position: '0', stateSource: marker(now) }; },
  });
  const scope = { venue: 'bulk', account, pdaIndex: 0, subaccount: 0, symbol: 'SOL' };
  const doc = id => ({ tab: { id }, documentId: 'doc-' + id });
  now = closeAt;
  const entered = Promise.withResolvers(), identity = Promise.withResolvers(), delivered = [];
  const poll = (id, msg, operation) => withGuardObservation({...scope, dailyOnly:msg.dailyOnly}, doc(id), async () => {
    const result = await guard(scope.venue, { ...msg, account, symbol: scope.symbol });
    if (operation) await operation(result);
    delivered.push(id);
    return result;
  });
  const first = poll(1, config, async evidence => {
    entered.resolve();
    await identity.promise;
    assert.equal(guard.deliveryIsCurrent(evidence), true);
    evidence.identityChannel = 'first tab only';
  });
  await entered.promise;
  const peer = poll(2, config, evidence => {
    assert.equal(guard.deliveryIsCurrent(evidence), true);
    assert.equal(evidence.identityChannel, undefined);
  });
  const daily = poll(3, { dailyOnly: true, timeZone: 'UTC' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(positionReads, 1);
  assert.deepEqual(delivered, [3]);
  identity.resolve();
  const [a, b, c] = await Promise.all([first, peer, daily]);
  assert.deepEqual(delivered, [3, 1, 2]);
  assert.notEqual(a, b);
  assert.equal(positionReads, 2);
  assert.ok(a.validUntil > now && b.validUntil > now && c.daily.validUntil > now);

  // Native invalidation can retire a document during its identity handshake.
  // A waiting document observes the new source, even when the first one fails.
  const held = Promise.withResolvers(), resume = Promise.withResolvers();
  const stale = poll(1, config, async evidence => {
    held.resolve();
    await resume.promise;
    assert.equal(guard.deliveryIsCurrent(evidence), false);
    throw Error('document navigated');
  });
  await held.promise;
  const renewed = poll(2, config);
  guard.invalidate(scope.venue, config);
  now++;
  resume.resolve();
  await assert.rejects(stale, /document navigated/);
  assert.ok((await renewed).validUntil > now);
});

test('guard delivery coordinates only competing documents on the same account leg', async () => {
  const scope = { venue: 'phoenix', account, pdaIndex: 0, subaccount: 0, symbol: 'SOL' };
  const sender = { tab: { id: 1 }, documentId: 'first' };
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  const active = withGuardObservation(scope, sender, async () => { started.resolve(); await done.promise; });
  await started.promise;
  assert.equal(await withGuardObservation(scope, sender, () => 'newer in same document'), 'newer in same document');
  const peer = { tab: { id: 2 }, documentId: 'peer' };
  for (const change of [{ symbol: 'BTC' }, { account: 'other' }, { venue: 'bulk' }, { pdaIndex: 1 }, { subaccount: 1 }]) {
    assert.equal(await withGuardObservation({ ...scope, ...change }, peer, () => 'independent'), 'independent');
  }
  let ran = false;
  const navigated = withGuardObservation(scope, { ...sender, documentId: 'new' }, () => { ran = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ran, false);
  done.resolve();
  await Promise.all([active, navigated]);
  assert.equal(ran, true);
});

test('a frozen history, position or document releases its delivery and account lock before a late answer', async t => {
  for (const stage of ['history', 'position', 'identity', 'notification']) await t.test(stage, async () => {
    const scope = { venue:'bulk', account, symbol:'SOL' };
    const waiting = Promise.withResolvers(), held = Promise.withResolvers();
    let block = true, now = closeAt, readers = 0, oldEvidence;
    async function hold(at) {
      if (block && stage === at) {
        block = false;
        waiting.resolve();
        await held.promise;
      }
    }
    const guard = createGuardService({ clock:() => now, freshnessPolicies:calibrated('bulk'),
      readHistory: async () => {
        await hold('history');
        return { historySource:marker(now), dailyComplete:true, cashflows:[], closesComplete:true, closes:[] };
      },
      readPosition: async () => {
        const old = block && stage === 'position';
        await hold('position');
        return { position:old ? '7' : '0', orderWitness:old ? 'retired' : 'current', stateSource:marker(now) };
      },
    });
    const locks = { async request(_key, _options, work) {
      readers++;
      try { return await work({}); } finally { readers--; }
    } };
    const deadline = new AbortController();
    const sender = id => ({ tab:{id}, documentId:'doc-' + id });
    const first = withGuardObservation(scope, sender(1), signal => withGuardHistoryRead('bulk', account, async () => {
      oldEvidence = await guard('bulk', config, signal);
      await hold('notification');
      await hold('identity');
      signal.throwIfAborted();
      return oldEvidence;
    }, locks, signal), ms => { assert.equal(ms, 5000); return deadline.signal; });
    now++;
    await waiting.promise;
    assert.equal(readers, 1);
    const fresh = withGuardObservation(scope, sender(2), signal => withGuardHistoryRead('bulk', account,
      () => guard('bulk', config, signal), locks, signal));
    const rejected = assert.rejects(first, { name:'TimeoutError' });
    now += 5000;
    deadline.abort(new DOMException('Guard deadline', 'TimeoutError'));
    await rejected;
    const peer = await fresh;
    assert.equal(readers, 0);
    assert.ok(peer.validUntil > now);
    assert.equal(peer.position, '0');
    assert.ok(!oldEvidence || !guard.deliveryIsCurrent(oldEvidence));
    held.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(guard.deliveryIsCurrent(peer), true);
    assert.equal((await guard('bulk', config)).positionsChanged, undefined);
  });
});

test('native invalidation retires active and queued polls without replaying them ahead of a fresh daily read', async () => {
  const scope = { venue:'bulk', account, symbol:'SOL' };
  const doc = id => ({ tab:{id}, documentId:'doc-' + id });
  const entered = Promise.withResolvers(), frozen = Promise.withResolvers();
  const active = withGuardObservation(scope, doc(1), async () => { entered.resolve(); await frozen.promise; });
  await entered.promise;
  let replayed = false;
  const oldPeer = withGuardObservation(scope, doc(2), () => { replayed = true; });
  const oldGuard = withGuardObservation(scope, doc(3), () => { replayed = true; });
  retireGuardObservations('bulk', account, 0, 0);
  const rejected = [active, oldPeer, oldGuard].map(request => assert.rejects(request, { name:'AbortError' }));
  let now = closeAt;
  const guard = createGuardService({ clock:() => now,
    readHistory:async () => {
      now += 8000;
      return { dailyComplete:true, cashflows:[], closesComplete:true, closes:[] };
    } });
  guard.invalidate('bulk', config);
  now++;
  const daily = await withGuardObservation({...scope, dailyOnly:true}, doc(4), signal =>
    guard('bulk', { account, dailyOnly:true, timeZone:'UTC' }, signal), ms => {
    assert.equal(ms, 30_000);
    return new AbortController().signal;
  });
  assert.equal(daily.daily.status, 'verified');
  assert.ok(daily.daily.validUntil > now);
  await Promise.all(rejected);
  frozen.resolve();
  assert.equal(replayed, false);
});
