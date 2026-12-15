import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from '../extension/analysis.js';
import { compareDirections } from '../extension/direction-comparison.js';
import { createLiveService } from '../extension/live-worker.js';
import { reproducePlan } from '../extension/plan-evidence.js';
import { historyExplanation, matchesOrderView, sizeExplanation } from '../extension/pretrade-explanations.js';
import { presetDraft } from '../extension/presets.js';

const BAR = 300_000, HOUR = 12 * BAR, until = Date.UTC(2026, 11, 7, 12);
const terms = {
  side: 'long', signalMode: 'hourly', holdMinutes: 15, exitMode: 'time', targetPct: 2, stopPct: 1,
  notional: 200, compareNotional: 100, slippageBps: 0, feeBps: 0, carryBpsPerHour: 0,
};
function market() {
  const perp = Array.from({ length: 72 * 12 }, (_, i) => {
    // The target is hit in the first bar. Time exits occur 15 minutes later.
    const price = i % 12 === 1 ? 102 : i % 12 === 3 ? 101 : 100;
    return { time: until - 72 * HOUR + i * BAR, open: price, high: 102, low: 100, close: price, volume: 1 };
  });
  const spot = [{ ...perp.at(-1), volume: null }];
  return { exchange: 'bulk', symbol: 'ZEC', mode: 'live', priceBasis: 'trade', spot, perp, until };
}

test('hourly entries use the trailing 72 UTC hours even with sparse spot data and no volume reference', () => {
  const options = { ...market(), ...terms, asOf: until, thresholdPct: NaN };
  const sim = replay(options);
  assert.equal(sim.reference, null);
  assert.equal(sim.signalMode, 'hourly');
  assert.deepEqual([sim.slots, sim.signals, sim.evaluated, sim.missingSpot], [72, 72, 72, 0]);
  assert.deepEqual([sim.training.count, sim.holdout.count], [50, 22]);
  assert.deepEqual([sim.current.mean, sim.comparison.mean], [2, 1]);
  assert.deepEqual(sim.cases.map(c => c.entryTime), Array.from({ length:72 }, (_, i) => until - (72 - i) * HOUR));
  for (const row of sim.cases) {
    assert.equal(row.time + BAR, row.entryTime);
    assert.equal(row.exitTime, row.entryTime + 3 * BAR);
    assert.equal(row.changePct, undefined);
    assert.equal(row.volumeRatio, undefined);
  }
  assert.match(sim.assumptions.join(' '), /72時間.*毎時00分.*現物/);
  assert.equal(replay({ ...options, signalMode:'similar' }).evaluated, 0);
  assert.equal(replay({ ...options, signalMode:'threshold', thresholdPct:0 }).evaluated, 0);
  assert.equal(replay({ ...options, side:'short' }).current.mean, -2);
  const bracket = replay({ ...options, exitMode:'bracket' });
  assert.equal(bracket.cases[0].exitReason, 'target');
  assert.equal(bracket.cases[0].exitTime, bracket.cases[0].entryTime + BAR);
  assert.deepEqual([bracket.current.mean, bracket.comparison.mean], [4, 2]);
});

test('sparse fills, late revisions and unresolved exits never change the hourly schedule or split', () => {
  const options = { ...market(), ...terms, asOf: until, exitMode:'bracket' };
  const original = replay(options);
  const bars = options.perp;
  bars[0].volume = 0;
  bars[12].availableAt = bars[12].time + BAR + 1;
  bars[24].low = 98;
  bars.push({ ...bars[36], low:98, availableAt:until });
  const sim = replay(options);
  assert.deepEqual(sim.period, original.period);
  assert.deepEqual([sim.signals, sim.missingPerp, sim.exclusions.ambiguous], [72, 3, 1]);
  assert.deepEqual([sim.current.count, sim.comparison.count], [69, 69]);
  assert.equal(sim.cases[0].entryTime, bars[36].time);
  const open = replay({ ...options, asOf: until + BAR, perp:[...bars, { ...bars[36], time:until }] });
  assert.equal(open.pending, 1);
  assert.equal(open.signals, 72);
  assert.equal(open.period.start, original.period.start + HOUR);
  assert.equal(open.cases.at(-1).entryTime, until - HOUR);
  const sparse = replay({ ...options, perp:[{ ...bars[36], time:0 }, ...bars.slice(-1)] });
  assert.equal(sparse.decisions.length, 72);
  assert.equal(sparse.missingPerp, 72);
  assert.equal(sparse.current.mean, null);
  assert.equal(replay({ ...options, asOf:0 }).slots, 0);
});

test('hourly never substitutes for the matched-spot strategy in direction or personal AI evidence', () => {
  const options = { ...market(), ...terms, asOf:until };
  assert.equal(compareDirections(options).reason, 'unsupported');
  const sim = replay(options);
  const receipt = { values:terms, evaluated:sim.evaluated, mean:sim.current.mean,
    comparisonMean:sim.comparison.mean, reference:null };
  assert.equal(matchesOrderView(receipt, sim), true);
  assert.equal(matchesOrderView({ ...receipt, values:{ signalMode:'threshold' } }, sim), false);
  const context = { symbol:'ZEC', side:'long', cutoff:until };
  const snapshot = { ...context, demo:false, stats:{ count:20, exact:{ mean:'2' } } };
  assert.equal(historyExplanation({ ...context, snapshot, sim, replay:false }).input, null);
  const sparse = replay({ ...options, perp:options.perp.slice(-48) });
  assert.equal(sizeExplanation({ sim:sparse, replay:false }).input, null);
});

test('hourly survives saved rules, native captures and frozen replay, while stale or failed feeds stay blocked', async () => {
  let data = market();
  const rule = { id:'["bulk","live","clock",1]', name:'clock', venue:'bulk', mode:'live', version:1,
    draft:presetDraft({ ...terms, thresholdPct:NaN }) };
  assert.equal(rule.draft.signalMode, 'hourly');
  assert.equal(rule.draft.thresholdPct, 0.5);
  const plans = [], scope = '1:doc';
  let now = until + 1000;
  const service = createLiveService({
    clock:() => now, load:async () => data, fetcher:async () => new Response('', { status:503 }),
    readPreset:async () => rule, savePlan:async plan => plans.push(plan),
  });
  const refresh = () => service.refresh('bulk', scope, 'ZEC');
  const calculate = async overrides => (await service.estimate('bulk', scope, {
    ...terms, ruleId:rule.id, thresholdPct:null, unit:'USD', value:200, entryPrice:100, ...overrides,
  }, 'ZEC')).estimate;
  await refresh();
  const sim = await calculate({ manualSize:true });
  assert.equal(sim.terms.thresholdPct, 0.5);
  assert.equal(sim.preset.conditions.signalMode, 'hourly');
  assert.equal(sim.evaluated, 72);
  await service.save(scope, sim.id);
  const linked = await calculate();
  const action = { account:'1'.repeat(32), pdaIndex:0, subaccount:0, side:'long', symbol:'ZEC', unit:'USD',
    value:200, purpose:'open', estimateId:linked.id, clickedAt:now };
  for (const signalMode of ['hourly','similar']) {
    const result = await service.capture('bulk', scope, { ...action, signalMode, eventId:crypto.randomUUID() });
    assert.equal(result.estimated, signalMode === 'hourly');
  }
  assert.equal(plans.length, 3);
  for (const plan of plans.slice(0, 2)) {
    assert.equal(plan.signalMode, 'hourly');
    const verified = await reproducePlan(plan);
    assert.equal(verified.state, 'matched');
    assert.equal(verified.original.evaluated, 72);
    assert.equal(verified.original.current.mean, 2);
  }
  assert.equal((await calculate({ signalMode:'similar' })).preset, null);
  now += BAR;
  assert.equal((await calculate()).results, null);
  data = { ...data, until:until + BAR, historyError:'fixture: no overlap',
    spot:[], perp:[...data.perp, { ...data.perp.at(-1), time:until }] };
  await refresh();
  const held = await calculate();
  assert.equal(held.historyReason, data.historyError);
  assert.equal(held.results, null);
  assert.equal(held.current.wins, null);
});
