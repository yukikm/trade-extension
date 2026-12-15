import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from '../extension/analysis.js';
import { searchBrackets } from '../extension/bracket-search.js';
import { parseCostSchedule } from '../extension/historical-costs.js';

const BAR = 300_000, HOUR = 12 * BAR;
const candle = (time, open) => ({ time, open, close: open, high: open, low: open, volume: 10 });

// Alternating small rallies and dips. Exiting early locks in a gain on the
// former and avoids a larger loss on the latter. 14 training + 6 holdout.
function market() {
  const perp = Array.from({ length: 20 * 12 }, (_, i) => {
    const step = i % 12, rally = i % 24 < 12;
    const price = !step ? 100 : step < 3 ? rally ? 100.625 : 99.75 : rally ? 100 : 98.5;
    const bar = candle(HOUR + i * BAR, price);
    if (!step && rally) bar.high = 100.75;
    if (!step && !rally) bar.low = 99.625;
    return bar;
  });
  return { signalMode: 'hourly', side: 'long', asOf: 21 * HOUR, perp,
    exitMode: 'bracket', targetPct: 2, stopPct: 1, holdMinutes: 15,
    notional: 100, feeBps: 0, slippageBps: 0 };
}

test('search varies both levels on a fixed shared sample and measures actual next-open fills', () => {
  const options = market(), before = structuredClone(options);
  const result = searchBrackets(options, replay(options));
  assert.deepEqual(options, before);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  const { rows, current, candidate, ranked, ties, common, status } = result;
  assert.deepEqual([rows.length, common, status, current, candidate, ties], [25, 20, 'candidate', 0, ranked[0], 1]);
  assert.equal(rows[current].all.mean, -0.75);
  assert.deepEqual([rows[candidate].targetPct, rows[candidate].stopPct], [0.5, 0.25]);
  assert.deepEqual(rows[candidate].holdout, {
    count: 6, wins: 3, losses: 3, winRate: 0.5, mean: 0.1875, worst: -0.25, total: 1.125,
    changed: 6, target: 3, stop: 3, time: 0,
  });
  assert.equal(rows[candidate].training.mean, 0.1875);
  assert.equal(rows[current].all.changed, 0);
  assert.deepEqual(searchBrackets({ ...options, compareNotional: 555 }), result);
});

test('later gains and losses cannot change the selected rule or training order', () => {
  const options = market();
  const first = searchBrackets(options);
  for (const bar of options.perp) {
    if (bar.time >= 15 * HOUR && bar.time % HOUR === 3 * BAR) Object.assign(bar, candle(bar.time, 105));
  }
  const second = searchBrackets(options);
  const { candidate, rows } = second;
  assert.deepEqual(second.ranked, first.ranked);
  assert.equal(candidate, first.candidate);
  assert.ok(rows[candidate].training.mean > rows[0].training.mean);
  assert.ok(rows[candidate].all.mean < rows[0].all.mean);
  assert.ok(rows[candidate].holdout.mean < rows[0].holdout.mean);
  assert.notEqual(second.retrospective, candidate);
});

test('an ambiguous candle or gap in one path excludes that signal everywhere', () => {
  const options = market();
  options.perp[0].low = 99.7;
  Object.assign(options.perp[13], candle(options.perp[13].time, 99.4));
  options.perp[24].volume = 0;
  const result = searchBrackets(options);
  assert.deepEqual([result.evaluated, result.common, result.excluded], [19, 17, 2]);
  assert.ok(result.rows.every(row => row.all.count === 17 && row.training.count === 11 && row.holdout.count === 6));
  // Complete training results alone cannot establish a later comparison.
  options.perp = options.perp.filter(bar => bar.time < 15 * HOUR);
  const sparse = searchBrackets(options);
  assert.equal(sparse.status, 'insufficient');
  assert.equal(sparse.rows[0].holdout.mean, null);
  const empty = searchBrackets({ ...options, perp: [] });
  assert.equal(empty.status, 'insufficient');
  assert.equal(empty.candidate, null);
  assert.equal(empty.retrospective, null);
  assert.equal(empty.retrospectiveTies, 0);
  assert.equal(empty.rows[0].all.winRate, null);
});

test('a trade crossing the period boundary for any rule is excluded from both periods for every rule', () => {
  const options = market();
  // At 14:00 UTC, some rules exit after five minutes, but others last
  // through the 14:55 split until 15:00.
  options.perp = options.perp.map(bar => ({
    ...candle(bar.time, 100), high: bar.time % HOUR === 0 ? 100.75 : 100,
  }));
  const result = searchBrackets({ ...options, holdMinutes: 60 });
  assert.deepEqual([result.holdoutStart, result.crossing], [15 * HOUR - BAR, 1]);
  assert.ok(result.rows.every(row => row.training.count === 13 && row.holdout.count === 5 && row.all.count === 19));
  assert.equal(result.candidate, 0);
  assert.equal(result.ties, 25);
  assert.equal(result.retrospective, 0);
  assert.equal(result.retrospectiveTies, 25);
  assert.equal(result.status, 'unchanged');
  assert.ok(result.rows.some(row => row.all.changed === 19));
});

test('retrospective rank includes cross-boundary entries without changing training selection', () => {
  const options = market();
  options.perp = options.perp.map(({ time }) => candle(time, time === 14 * HOUR + BAR ? 100.625 : 100));
  options.perp.find(bar => bar.time === 14 * HOUR).high = 100.75;
  const result = searchBrackets({ ...options, holdMinutes: 60 });
  const winner = result.rows[result.retrospective];
  assert.deepEqual([result.candidate, result.ties, result.crossing], [0, 25, 1]);
  assert.deepEqual([winner.targetPct, winner.stopPct, result.retrospectiveTies], [0.5, 1, 5]);
  assert.deepEqual([winner.all.total, winner.training.total, winner.holdout.total], [0.625, 0, 0]);
});

test('time-only baseline, short trades, fees, carry and slippage agree with manual replay', () => {
  const options = { ...market(), exitMode: 'time', side: 'short', feeBps: 3, slippageBps: 2,
    carryBpsPerHour: 9, targetPct: undefined, stopPct: undefined };
  const result = searchBrackets(options);
  assert.equal(result.rows.length, 26);
  assert.equal(result.rows[0].exitMode, 'time');
  assert.equal(result.rows[0].all.time, 20);
  assert.equal(result.rows[1].targetPct, 2);
  assert.equal(result.rows[1].stopPct, 1);
  assert.equal(result.status, 'current');
  assert.equal(result.candidate, 0);
  for (const { all, training, holdout, ...rule } of result.rows) {
    const sim = replay({ ...options, ...rule });
    assert.deepEqual([all.mean, training.mean, holdout.mean],
      [sim.current.mean, sim.training.mean, sim.holdout.mean]);
  }
});

test('historical fee coverage for an earlier exit is required on the same cohort', () => {
  const options = market();
  const terms = { from: 0, to: options.asOf, perUsd: '0', currency: 'USD', basis: 'published',
    source: 'Fixture', inPrice: false };
  const costSchedule = parseCostSchedule(JSON.stringify({
    version: 1, venue: 'bulk', market: 'SOL-USD', symbol: 'SOL', side: 'long',
    scope: 'Linear', source: 'Fixture', from: 0, to: options.asOf,
    fundingAtBoundary: 'after-trades', funding: [], fx: [],
    rates: [{ ...terms, kind: 'entry', perUsd: '-0.001' }, { ...terms, kind: 'borrowing' },
      { ...terms, kind: 'exit', from: HOUR + 2 * BAR }],
  }));
  const result = searchBrackets({ ...options, costSchedule, venue: 'bulk', symbol: 'SOL' });
  assert.deepEqual([result.evaluated, result.common], [20, 19]);
  assert.equal(result.rows[0].holdout.mean, -0.85);
  assert.equal(result.rows[result.candidate].holdout.mean, 0.0875);
});

test('decimal grid excludes invalid widths, preserves exact levels and identifies overlapping entries', () => {
  const options = market();
  const flat = options.perp.map(bar => candle(bar.time, 100));
  const result = searchBrackets({ ...options, signalMode: 'similar', spot: flat, perp: flat,
    targetPct: 0.7, stopPct: 50 });
  assert.equal(result.common > 10, true);
  assert.equal(result.overlaps, true);
  assert.equal(result.rows.length, 20);
  assert.equal(result.status, 'unchanged');
  assert.equal(result.candidate, 0);
  assert.ok(result.rows.some(row => row.targetPct === 1.05));
  assert.ok(result.rows.every(row => row.stopPct < 100));
  assert.equal(new Set(result.rows.map(row => [row.targetPct, row.stopPct].join('/'))).size, 20);
});
