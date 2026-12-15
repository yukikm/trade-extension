import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from '../extension/analysis.js';
import { parseCostSchedule } from '../extension/historical-costs.js';
import { searchStrategies } from '../extension/strategy-search.js';

const BAR = 300_000, HOUR = 12 * BAR;
const candle = (time, open) => ({ time, open, high: open, low: open, close: open, volume: 10 });
const options = {
  signalMode: 'hourly', side: 'long', holdMinutes: 15, exitMode: 'bracket', targetPct: 2, stopPct: 1,
  asOf: 21 * HOUR, notional: 100, feeBps: 0, slippageBps: 0, carryBpsPerHour: 0,
};
function market() {
  // A brief rally 15 minutes after each scheduled entry reverses in five
  // minutes. Neither event is visible at the time of the original signal.
  return { ...options, perp: Array.from({ length: 240 }, (_, i) =>
    candle(HOUR + i * BAR, i % 12 === 3 ? 110 : i % 12 === 4 ? 90 : 100)) };
}
const locate = (report, query) => report.rows.findIndex(row =>
  Object.entries(query).every(([key, value]) => row[key] === value));

test('search can change direction, entry and holding time on the same source signals', () => {
  const input = market(), copy = structuredClone(input);
  const report = searchStrategies(input, replay(input));
  const { rows, current, candidate, retrospective, signals, holds, delays } = report;
  assert.deepEqual(input, copy);
  assert.deepEqual([signals, current, rows.length], [20, 0, 800]);
  assert.deepEqual(holds, [5, 15, 30, 60]);
  assert.deepEqual(delays, [0, 5, 15, 30]);
  assert.equal(new Set(rows.map(r => [r.side, r.delayMinutes, r.holdMinutes, r.targetPct, r.stopPct].join('/'))).size, 800);
  assert.equal(rows[0].all.mean, 10);
  assert.equal(candidate, retrospective);
  const best = rows[candidate];
  assert.deepEqual([best.side, best.delayMinutes, best.holdMinutes, best.all.count, best.all.winRate],
    ['short', 15, 5, 20, 1]);
  assert.equal(best.all.mean, 200 / 11);
  assert.equal(report.retrospectiveTies, 25);
  assert.equal(JSON.parse(JSON.stringify(report)).compare, undefined);
});

test('no later price, fill availability or duration can affect eligibility or ranking in training', () => {
  const input = market(), first = searchStrategies(input);
  const changed = input.perp.map(bar => bar.time >= first.holdoutStart
    ? { ...bar, volume: 0, open: 40, close: 40, low: 40, high: 40 } : bar);
  const second = searchStrategies({ ...input, perp: changed });
  assert.deepEqual(second.trainingRanked, first.trainingRanked);
  assert.equal(second.candidate, first.candidate);
  assert.deepEqual(second.rows.map(row => row.training), first.rows.map(row => row.training));
  assert.equal(second.eligible.length, 0);
  assert.equal(second.retrospective, null);
  assert.equal(second.compare(first.candidate, 'holdout'), null);
});

test('a sparse market keeps valid rows and compares against the original only on matching source signals', () => {
  const input = { ...market(), holdMinutes: 5 };
  // Missing original opens; delayed entries on those same source signals
  // still qualify. Two different delayed opens are unavailable.
  for (const i of [0, 12, 27, 39]) input.perp[i].volume = 0;
  const result = searchStrategies(input);
  const j = locate(result, { side: 'short', delayMinutes: 15, holdMinutes: 5, targetPct: 2, stopPct: 1 });
  const baseline = result.rows[0].all, delayed = result.rows[j].all;
  assert.deepEqual([baseline.count, delayed.count, baseline.missingBar, delayed.missingBar], [18, 18, 2, 2]);
  const matched = result.compare(j);
  assert.deepEqual([matched.count, matched.current.count, matched.candidate.count], [16, 16, 16]);
  assert.equal(matched.current.mean, 0);
  assert.equal(matched.candidate.mean, 200 / 11);
  assert.equal(result.compare(j, 'training').count, 10);
  assert.equal(result.compare(j, 'holdout').count, 6);
  assert.equal(result.compare(-1), null);
  assert.equal(result.compare(j, 'unknown'), null);
});

test('holdout win rates count ties and exclude wins without a matching fill on the other strategy', () => {
  const input = { ...market(), holdMinutes: 5 };
  // The final six hourly signals are held out. A long opens at 100 on
  // the hour and the delayed short opens at 110, each held five minutes.
  const exits = [[null, 90], [101, null], [101, 90], [99, 90], [100, 120], [100, 110]];
  exits.forEach(([long, short], i) => {
    for (const [offset, price] of [[1, long], [4, short]]) {
      const index = (14 + i) * 12 + offset;
      if (price == null) input.perp[index].volume = 0;
      else input.perp[index] = candle(input.perp[index].time, price);
    }
  });
  const report = searchStrategies(input);
  const delayed = locate(report, { side: 'short', delayMinutes: 15, holdMinutes: 5, targetPct: 2, stopPct: 1 });
  assert.equal(report.rows[report.current].holdout.winRate, 2 / 5);
  assert.equal(report.rows[delayed].holdout.winRate, 3 / 5);
  const shared = report.compare(delayed, 'holdout');
  assert.equal(shared.count, 4);
  const stats = row => [row.count, row.wins, row.losses, row.winRate];
  assert.deepEqual(stats(shared.current), [4, 1, 1, 1 / 4]);
  assert.deepEqual(stats(shared.candidate), [4, 2, 1, 2 / 4]);
});

test('matched comparisons can isolate direction with the same delay and exit rule independently of row zero', () => {
  const input = { ...market(), holdMinutes: 5 };
  input.perp[0].volume = 0;
  input.perp[15].volume = 0;
  const report = searchStrategies(input);
  const same = { delayMinutes: 15, holdMinutes: 5, targetPct: 2, stopPct: 1 };
  const long = locate(report, { ...same, side: 'long' });
  const short = locate(report, { ...same, side: 'short' });
  assert.equal(report.compare(short).count, 18);
  const matched = report.compare(short, 'all', long);
  assert.equal(matched.count, 19);
  assert.equal(matched.current.mean, -200 / 11);
  assert.equal(matched.candidate.mean, 200 / 11);
  assert.equal(report.compare(short, 'training', long).count, 13);
  assert.equal(report.compare(short, 'holdout', long).count, 6);
  assert.deepEqual(report.compare(long, 'all', short).current, matched.candidate);
  assert.equal(report.compare(short, 'all', -1), null);
  assert.equal(report.compare(short, 'all', String(long)), null);
});

test('maturity uses the full horizon, but early exits need no prices after the fill', () => {
  const input = { ...market(), holdMinutes: 60 };
  input.perp = input.perp.filter(bar => bar.time % HOUR < 2 * BAR).map(bar =>
    bar.time % HOUR ? candle(bar.time, 101) : { ...bar, high: 102.5 });
  const result = searchStrategies(input);
  const { all, training, holdout, crossing } = result.rows[0];
  assert.deepEqual([all.count, all.pending, all.target, all.missingBar, all.mean], [19, 1, 19, 0, 1]);
  assert.deepEqual([training.count, training.pending, holdout.count, holdout.pending, crossing], [13, 1, 5, 1, 1]);
  const other = locate(result, { side: 'long', delayMinutes: 0, holdMinutes: 5, targetPct: 2, stopPct: 1 });
  assert.equal(result.rows[other].all.count, 20);
  assert.equal(result.compare(other, 'training').count, 13);
});

test('short baseline and delayed rows agree with independent replay including revisions, gaps and costs', () => {
  const input = { ...market(), side: 'short', feeBps: 3.5, slippageBps: 2, carryBpsPerHour: 4 };
  input.perp[0].high = 101.25;
  input.perp[0].low = 97;
  Object.assign(input.perp[13], candle(input.perp[13].time, 103));
  input.perp[24].availableAt = input.perp[24].time + BAR + 1;
  input.perp.push({ ...input.perp[36], low: 20, availableAt: input.asOf });
  const result = searchStrategies(input);
  assert.deepEqual([result.rows[0].side, result.rows[0].all.ambiguous,
    result.rows[0].all.gap, result.rows[0].all.missingBar], ['short', 1, 1, 1]);
  for (const side of ['long', 'short']) for (const delayMinutes of result.delays) {
    for (const holdMinutes of [5, 15]) {
      const params = { side, holdMinutes, targetPct: 2, stopPct: 1 };
      const delay = delayMinutes * 60_000;
      const sim = replay({ ...input, ...params, perp: input.perp.map(bar => ({
        ...bar, time: bar.time - delay,
        ...(bar.availableAt != null && { availableAt: bar.availableAt - delay }),
      })) });
      const row = result.rows[locate(result, { ...params, delayMinutes })];
      for (const key of ['mean', 'wins', 'losses', 'count']) assert.equal(row.all[key], sim.current[key]);
      assert.equal(row.all.total, sim.current.count ? sim.current.total : null);
      assert.equal(row.all.excluded, result.signals - sim.current.count);
    }
  }
});

test('time baseline, custom hold, and historical side-specific fee schedules remain distinct', () => {
  const terms = { from: 0, to: options.asOf, currency: 'USD', basis: 'published', inPrice: false, source: 'Fixture' };
  const costSchedule = parseCostSchedule(JSON.stringify({
    version: 1, venue: 'bulk', market: 'SOL-USD', symbol: 'SOL', side: 'long',
    source: 'Fixture', scope: 'Linear', from: 0, to: options.asOf, fundingAtBoundary: 'after-trades',
    rates: [{ ...terms, kind: 'entry', perUsd: '-0.001' }, { ...terms, kind: 'borrowing', perUsd: '0' },
      { ...terms, kind: 'exit', perUsd: '0' }], funding: [], fx: [],
  }));
  const input = { ...market(), venue: 'bulk', symbol: 'SOL', costSchedule, exitMode: 'time', holdMinutes: 10 };
  const result = searchStrategies(input);
  assert.equal(result.rows.length, 2 * 4 * 5 * 26);
  assert.deepEqual([result.rows[0].exitMode, result.rows[0].holdMinutes], ['time', 10]);
  assert.equal(result.rows[0].all.mean, replay(input).current.mean);
  assert.equal(result.rows[0].all.mean, -0.1);
  const short = result.rows[locate(result, { side: 'short', delayMinutes: 0, holdMinutes: 10, exitMode: 'time' })];
  assert.deepEqual([short.all.count, short.all.cost, short.all.mean], [0, 20, null]);
  assert.ok(result.trainingRanked.every(index => result.rows[index].side === 'long'));
});

test('threshold reversal reuses the original signal and missing evidence produces no winner', () => {
  const input = { ...market(), signalMode: 'threshold', thresholdPct: 0.5 };
  input.spot = input.perp.map(bar => candle(bar.time, bar.time % HOUR === 3 * BAR ? 101 : 100));
  assert.equal(replay({ ...input, side: 'short' }).signals, 0);
  const result = searchStrategies(input);
  const short = result.rows[locate(result, { side: 'short', holdMinutes: 5, delayMinutes: 0 })];
  assert.equal(short.all.count, 20);
  const empty = searchStrategies({ ...input, spot: [] });
  assert.equal(empty.candidate, null);
  assert.equal(empty.retrospective, null);
  assert.deepEqual([empty.signals, empty.ties, empty.retrospectiveTies], [0, 0, 0]);
  assert.equal(empty.rows[0].all.mean, null);
});
