import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyOpeningTails, dailyOrderChanges, dailyProjection, dayBounds } from '../extension/daily-pnl.js';
import { createLiveService } from '../extension/live-worker.js';
import { demoMarket } from '../extension/market.js';
import { presetDraft } from '../extension/presets.js';

const asOf = Date.UTC(2026, 11, 7, 12);
const legs = (a,b) => [a,b].map(cash => ({cash,future:true}));
const base = { asOf, holdMinutes: 15, timeZone: 'Asia/Tokyo', baseline: 50, changes:legs(-30,-60) };

test('daily downside compares each size with the same declared balance and distinguishes zero from missing', () => {
  const projection = dailyProjection(base);
  assert.equal(projection.current, 20);
  assert.equal(projection.comparison, -10);
  assert.equal(projection.reason, null);
  assert.equal(dailyProjection({ ...base, baseline: 0 }).comparison, -60);
  assert.equal(dailyProjection({ ...base, baseline: -0.1, changes:legs(0.3,0) }).current, 0.2);
  assert.equal(dailyProjection({ ...base, baseline: null }), null);
  assert.equal(dailyProjection({}), null);
  {
    const held = dailyProjection({ ...base, changes:undefined });
    assert.equal(held.current, null);
    assert.equal(held.comparison, null);
    assert.match(held.reason, /独立評価/);
  }
  for (const baseline of ['', '12', NaN, Infinity, -1e10]) assert.throws(() => dailyProjection({ ...base, baseline }));
  assert.throws(() => dailyProjection({ ...base, timeZone: 'invalid/zone' }));
});

test('daily downside observes local midnight, DST and the exact holding cutoff', () => {
  const midnight = Date.UTC(2026, 11, 7, 15);
  const cutoff = midnight - 15 * 60_000;
  const justBefore = dailyProjection({ ...base, asOf: cutoff - 1 });
  assert.equal(justBefore.validUntil, cutoff);
  assert.equal(justBefore.current, 20);
  const atCutoff = dailyProjection({ ...base, asOf: cutoff });
  assert.equal(atCutoff.validUntil, midnight);
  assert.match(atCutoff.reason, /翌日/);
  assert.equal(atCutoff.current, null);
  assert.equal(dailyProjection({ ...base, asOf: cutoff, timeZone: 'UTC' }).current, 20);
  assert.throws(() => dailyProjection({ ...base, asOf: midnight, enteredAt: midnight - 1 }), /日付/);
  for (const [start, hours] of [['2026-03-08T05:00Z', 23], ['2026-11-01T04:00Z', 25]]) {
    const asOf = Date.parse(start);
    const result = dailyProjection({ ...base, asOf, timeZone: 'America/New_York' });
    assert.equal(result.validUntil, asOf + (hours * 60 - 15) * 60_000);
  }
});

test('manual save cannot record an expired quote or declaration if the clock advances during the read', async () => {
  const midnight = Date.UTC(2026, 11, 8);
  for (const remaining of [30_000, 15 * 60_000 + 30_000, 60 * 60_000]) {
    let now = midnight - remaining;
    const stored = [];
    const service = createLiveService({ clock: () => now++, savePlan: async p => stored.push(p) });
    const { estimate } = await service.estimate('bulk', 'tab', {
      side: 'long', unit: 'SOL', value: 2, entryPrice: 100, holdMinutes: 15,
      dailyPnl: 10, dailyTimeZone: 'UTC', dailyEnteredAt: now,
    });
    now = estimate.validUntil - 1;
    await assert.rejects(service.save('tab', estimate.id), /試算を更新/);
    assert.equal(stored.length, 0);
  }
});

test('live declarations stay out of presets and expire even if the underlying price remains valid', async () => {
  const midnight = Date.UTC(2026, 11, 7, 15);
  const cutoff = midnight - 15 * 60_000;
  let now = cutoff - 1000;
  const stored = [];
  const service = createLiveService({
    clock: () => now, savePlan: async plan => stored.push(plan),
    fetcher: async () => { throw Error('offline'); },
    load: async () => {
      const source = demoMarket();
      const until = Math.floor(now / 300_000) * 300_000;
      const past = bar => bar.time < until && bar.time >= until - 3 * 86400000;
      return { ...source, until, spot: source.spot.filter(past), perp: source.perp.filter(past) };
    },
  });
  const draft = { side: 'long', unit: 'SOL', value: 2, entryPrice: 100, thresholdPct: 0,
    dailyPnl: 50, dailyTimeZone: 'Asia/Tokyo', dailyEnteredAt: now };
  await service.refresh('bulk', 'tab');
  const { estimate } = await service.estimate('bulk', 'tab', draft);
  assert.ok(estimate.evaluated > 0);
  assert.ok(estimate.current.lossMean < 0);
  assert.equal(estimate.comparison.lossMean, estimate.current.lossMean / 2);
  assert.deepEqual([estimate.dailyProjection.current,estimate.dailyProjection.comparison],[null,null]);
  assert.match(estimate.dailyProjection.reason,/独立評価/);
  assert.equal(estimate.validUntil, cutoff);
  await service.save('tab', estimate.id);
  assert.deepEqual(stored[0].dailyProjection, estimate.dailyProjection);
  assert.ok(stored[0].quote.validUntil > cutoff);
  assert.ok(!Object.keys(presetDraft(stored[0])).some(key => key.startsWith('daily')));
  now = cutoff;
  await assert.rejects(service.save('tab', estimate.id));
  const held = (await service.estimate('bulk', 'tab', draft)).estimate;
  assert.match(held.dailyProjection.reason, /翌日/);
  now = midnight - 1000;
  const last = (await service.estimate('bulk', 'tab', draft)).estimate;
  assert.equal(last.validUntil, midnight);
  now = midnight;
  await assert.rejects(service.save('tab', last.id));
  await assert.rejects(service.estimate('bulk', 'tab', draft), /日付/);
  assert.equal((await service.estimate('bulk', 'tab', { ...draft, dailyPnl: null })).estimate.dailyProjection, null);
});

test('all five account-wide baselines retain source and local dates and only add the new order cash', () => {
  const account = '11111111111111111111111111111111', [start,end] = dayBounds(asOf,base.timeZone);
  for (const venue of ['bulk','pacifica','phoenix','jupiter','gmtrade']) {
    const evidence = {venue,account,pdaIndex:0,subaccount:venue==='phoenix'?2:0,status:'verified',basis:'posted-cashflows',
      source:venue+' all markets',validUntil:asOf+30000,net:'50',asOf,start,end,timeZone:base.timeZone};
    const evaluate = extra => dailyProjection({...base,venue,account,evidence,...extra});
    const clean = evaluate();
    assert.deepEqual([clean.current,clean.comparison,clean.start,clean.end,clean.coverage,clean.checkedAt,clean.account],
      [20,-10,start,end,evidence.source,asOf,account]);
    assert.throws(()=>evaluate({account:'other'}));
    assert.throws(()=>evaluate({evidence:{...evidence,end:end-1}}));
    assert.throws(()=>evaluate({evidence:{...evidence,status:'unknown'}}));
    assert.throws(()=>evaluate({asOf:evidence.validUntil}));
    assert.equal(evaluate({scopeMismatch:true}).current,null);
    const changes = dailyOrderChanges({quote:venue==='phoenix'||venue==='pacifica'?'USDC':'USD',
      current:{purpose:'close',realized:'10',closingFee:'1',added:'0',openingNotional:'0'},
      comparison:{purpose:'reverse',realized:'10',closingFee:'1',added:'1',openingNotional:'100'},
    }, null);
    const altered = evaluate({changes});
    assert.deepEqual([altered.current,altered.comparison],[null,null]);
    assert.match(altered.reason,/借入料・資金調達/);
    assert.equal(changes[0].closing,'10');
    if (changes[0].quote === 'USDC') assert.match(altered.reason,/USDCからUSD/);
  }
});

test('bottom receipts use the same matched population and each size’s own ordered tail and timing',()=>{
  const row = (i,a,b,delayA,delayB) => ({time:i,entryTime:i,net:[a,b],cashBy:[i+delayA,i+delayB],
    cash:[a,b].map(n=>({grossUsd:n,feeUsd:'0',currency:'USD'}))});
  const rows = [row(0,'-30','8',30,2),row(1,'5','-60',2,60),row(2,'4','8',900,900)];
  const period = part => ({rows:part,count:part.length,signals:part.length,universe:part.length,unknown:0});
  const a = {status:'eligible',count:3,universe:3,periods:[period(rows.slice(0,1)),period(rows.slice(1))],
    rule:{notionals:['100','200'],minCount:2,maxMissingPct:'0',settlementSource:'position'},orderSource:'orders',asOf};
  const tails = dailyOpeningTails(a,[100,200]);
  assert.deepEqual(tails.map(x => [x.amount,x.maxDelay,x.caseTimes]),[['-30',30,[0]],['-60',60,[1]]]);
  const leg={purpose:'open'},changes=dailyOrderChanges({quote:'USD',current:leg,comparison:leg},tails);
  const [,end]=dayBounds(asOf,'UTC');
  const evalAt=t=>dailyProjection({...base,asOf:t,timeZone:'UTC',changes});
  assert.deepEqual([evalAt(end-61).current,evalAt(end-61).comparison],[20,-10]);
  assert.deepEqual([evalAt(end-60).current,evalAt(end-60).comparison],[20,null]);
  assert.equal(evalAt(end-30).current,null);
  assert.equal(dailyOpeningTails({...a,universe:4},[100,200]),null);
  assert.equal(dailyOpeningTails(a,[200,100]),null);
  rows[0].cash[1].feeUsd=null;
  assert.equal(dailyOpeningTails(a,[100,200]),null);
});
