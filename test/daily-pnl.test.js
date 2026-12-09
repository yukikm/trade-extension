import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyProjection } from '../extension/daily-pnl.js';
import { createLiveService } from '../extension/live-worker.js';
import { demoMarket } from '../extension/market.js';
import { presetDraft } from '../extension/presets.js';

const asOf = Date.UTC(2026, 11, 7, 12);
const base = { asOf, holdMinutes: 15, timeZone: 'Asia/Tokyo', baseline: 50, current: -30, comparison: -60 };

test('daily downside compares each size with the same declared balance and distinguishes zero from missing', () => {
  const projection = dailyProjection(base);
  assert.equal(projection.current, 20);
  assert.equal(projection.comparison, -10);
  assert.equal(projection.reason, null);
  assert.equal(dailyProjection({ ...base, baseline: 0 }).comparison, -60);
  assert.equal(dailyProjection({ ...base, baseline: -0.1, current: 0.3 }).current, 0.2);
  assert.equal(dailyProjection({ ...base, baseline: null }), null);
  assert.equal(dailyProjection({}), null);
  for (const field of ['current', 'comparison']) {
    const held = dailyProjection({ ...base, [field]: null });
    assert.equal(held.current, null);
    assert.equal(held.comparison, null);
    assert.match(held.reason, /過去の局面/);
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
  assert.ok(Math.abs(estimate.dailyProjection.current - (50 + estimate.current.worstDecileMean)) < 1e-10);
  assert.ok(Math.abs(estimate.dailyProjection.comparison - (50 + estimate.comparison.worstDecileMean)) < 1e-10);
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
