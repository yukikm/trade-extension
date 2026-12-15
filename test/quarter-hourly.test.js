import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from '../extension/analysis.js';
import { freezePlanEvidence, reproducePlan } from '../extension/plan-evidence.js';
import { isScheduledSignal } from '../extension/replay-signal.js';
import { searchStrategies } from '../extension/strategy-search.js';

const BAR = 300_000, QUARTER = 3 * BAR;
const asOf = Date.UTC(2026, 11, 7, 12), from = asOf - 72 * 3_600_000;
const terms = {
  signalMode:'quarterHourly', side:'long', notional:200, compareNotional:100,
  exitMode:'bracket', holdMinutes:15, targetPct:2, stopPct:1,
  feeBps:0, slippageBps:0, carryBpsPerHour:0,
};
function market() {
  const perp = Array.from({length:864}, (_, i) => ({
    time:from + i * BAR, open:i % 3 === 1 ? 102 : 100, high:102, low:100,
    close:i % 3 === 0 ? 102 : 100, volume:1, availableAt:from + (i + 1) * BAR,
  }));
  return { exchange:'bulk', symbol:'SOL', mode:'live', priceBasis:'trade', perp, until:asOf };
}

test('15-minute entries use 72 UTC hours of perp opens, independent of spot or threshold', () => {
  const options = { ...market(), ...terms, asOf, thresholdPct:NaN };
  const sim = replay(options);
  assert.ok(isScheduledSignal(sim.signalMode) && isScheduledSignal('hourly'));
  assert.ok(!isScheduledSignal('similar') && !isScheduledSignal('threshold'));
  assert.deepEqual([sim.slots, sim.signals, sim.evaluated, sim.missingSpot], [288, 288, 288, 0]);
  assert.deepEqual([sim.training.count, sim.holdout.count], [201, 87]);
  assert.deepEqual([sim.current.mean, sim.comparison.mean], [4, 2]);
  assert.equal(sim.reference, null);
  assert.match(sim.assumptions.join(' '), /72時間.*00・15・30・45分.*現物/);
  sim.cases.forEach((c, i) => {
    assert.equal(c.entryTime, from + i * QUARTER);
    assert.equal(c.time, c.entryTime - BAR);
    assert.equal(c.exitTime, c.entryTime + BAR);
    assert.equal(c.exitReason, 'target');
    assert.ok(!('changePct' in c) && !('volumeRatio' in c));
  });
  assert.deepEqual(replay({ ...options, spot:options.perp }), sim);
  assert.equal(replay({ ...options, asOf:0 }).slots, 0);
  const advanced = replay({ ...options, asOf:asOf + BAR, perp:[...options.perp,
    { ...options.perp[0], time:asOf, availableAt:asOf + BAR }] });
  assert.equal(advanced.period.start, sim.period.start + QUARTER);
  assert.equal(advanced.orderSignals.at(-1).entryTime, asOf);
  assert.deepEqual([advanced.slots, advanced.evaluated, advanced.pending], [288, 287, 1]);
});

test('a sparse market with no fills at the top of the hour only uses verified quarter-hour trades', () => {
  const { perp } = market();
  const options = { ...terms, holdMinutes:30, asOf, perp:perp.filter((_, i) => [3, 4].includes(i % 12)) };
  assert.equal(replay({ ...options, signalMode:'hourly' }).evaluated, 0);
  const sim = replay(options);
  assert.deepEqual([sim.slots, sim.evaluated, sim.missingPerp, sim.missingSpot], [288, 72, 216, 0]);
  assert.ok(sim.cases.every(c => new Date(c.entryTime).getUTCMinutes() === 15));
  assert.match(sim.assumptions.join(' '), /保有期間が重なる/);
});

test('missing trades, late publications and uncertain exits keep the same split and reproduce offline', async () => {
  const data = market(), { perp } = data;
  const before = replay({ ...terms, ...data, asOf });
  perp[0].volume = 0;
  perp[3].availableAt++;
  perp[6].low = 98;
  perp[9].high = perp[9].close = 100;
  perp[10].open = perp[10].high = 103;
  const sim = replay({ ...terms, ...data, asOf });
  assert.deepEqual(sim.period, before.period);
  assert.deepEqual(sim.exclusions, { missingBar:2, ambiguous:1, gap:1 });
  assert.deepEqual([sim.missingPerp, sim.evaluated], [4, 284]);
  const reproduction = await freezePlanEvidence(data, sim, terms, asOf);
  const plan = { venue:data.exchange, symbol:data.symbol, reproduction };
  const saved = await reproducePlan(plan);
  assert.equal(saved.state, 'matched');
  assert.deepEqual(saved.market.spot, []);
  assert.deepEqual(saved.original.decisions.map(r => [r.reason, (r.last - r.first) / QUARTER + 1]),
    [['missingBar', 2], ['ambiguous', 1], ['gap', 1], ['evaluated', 284]]);
  assert.equal((await reproducePlan({ ...plan, reproduction:{ ...reproduction,
    inputs:{ ...terms, signalMode:'hourly' } } })).state, 'mismatch');
});

test('strategy search compares delayed fills from each original 15-minute signal', () => {
  const options = { ...market(), ...terms, asOf };
  const report = searchStrategies(options);
  assert.equal(report.signals, 288);
  assert.deepEqual(report.delays, [0, 5, 15, 30]);
  const original = report.rows.filter(row => row.side === terms.side && row.holdMinutes === terms.holdMinutes &&
    row.targetPct === terms.targetPct && row.stopPct === terms.stopPct);
  // Ranking waits for the full holding horizon, even after an early target.
  assert.deepEqual(original.map(row => [row.delayMinutes, row.all.count]), [[0, 287], [5, 287], [15, 286], [30, 285]]);
  assert.ok(report.eligible.includes(report.current));
});
