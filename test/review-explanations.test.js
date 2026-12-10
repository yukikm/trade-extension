import assert from 'node:assert/strict';
import test from 'node:test';
import { demoHistory, demoOrderPlan, parseHistory, reconstructPositions } from '../extension/review.js';
import { demoMarket } from '../extension/market.js';
import { compareExecution } from '../extension/plan-review.js';
import { replayGuards } from '../extension/guard-replay.js';
import { explanationSpec, exampleRequests } from '../extension/explanation-contract.js';
import { planGap, pauseComparison } from '../extension/review-explanations.js';
import { lossComparison } from '../extension/loss-comparison.js';
import { SOL_POOLS } from '../extension/gmtrade-settlement.js';

const market = demoMarket();
const { closed } = reconstructPositions(parseHistory(demoHistory(market.until, 'bulk', market.perp)));
const scenarios = (exit, cost, delta) => ({
  key: 'takeProfit', net: { planned: '0', actual: delta, delta },
  attribution: { size: '0', entry: '0', residual: '0', exit, cost },
});

test('verified TP and SL effects use the saved scenarios and only expose classifications', () => {
  const p = closed.find(x => x.events.some(e => e.planId));
  const report = compareExecution(p, demoOrderPlan('bulk'), p.events.slice(0, 2));
  const [tp, sl] = report.scenarios.map(planGap);
  assert.equal(tp.input.basis, 'take_profit');
  assert.equal(sl.input.basis, 'stop_loss');
  assert.deepEqual(tp.input.facts, ['net_below_plan', 'exit_largest_negative', 'entry_positive', 'offsetting_effects']);
  assert.deepEqual(sl.input.facts, ['net_above_plan', 'exit_largest_positive', 'entry_positive', 'offsetting_effects']);
  for (const request of [tp, sl]) {
    const spec = explanationSpec(request.input);
    assert.deepEqual(spec.next, ['open_exit_and_entry']);
    const text = request.render({ focus: 'compare_effects', evidence: spec.required });
    assert.match(text, /入口価格 \+\$0\.49/);
    assert.match(text, /逆向き/);
    assert.doesNotMatch(JSON.stringify(request.input), /demo|bulk|[.]\d+|SOL/);
  }
});

test('missing, indistinguishable and irreconcilable effects remain local', () => {
  const exact = scenarios('-5', '-1', '-6');
  assert.deepEqual(planGap(exact).input, exampleRequests()[1]);
  for (const row of [
    { ...exact, attribution: null }, { ...exact, attribution: { ...exact.attribution, size: null } },
    scenarios('-1', '-1.001', '-2.001'), scenarios('-1', '-1', '-2'), scenarios('-5', '0', '-5'),
    scenarios('-1', '0.997', '-0.003'), scenarios('-1', '-2', '-2'),
  ]) assert.equal(planGap(row).input, null);
});

test('guard replay explains both skipped sides, net and settlement basis without exposing positions', () => {
  const report = replayGuards({ positions: closed, dailyLimit: '2', lossThreshold: '3', cooldownMs: 54_000_000 });
  const result = pauseComparison(report, false);
  assert.deepEqual(result.input, exampleRequests()[4]);
  assert.match(result.local, /48件中12件.*\$18\.89.*\$19\.71/);
  assert.match(result.render({ focus: 'compare_net' }), /-\$0\.83/);
  assert.equal(pauseComparison(report, true).input.facts.at(-1), 'settlement_basis');
  report.scenarios.either.groups.hit.length = 9;
  assert.equal(pauseComparison(report, false).input, null);
});

test('an incomplete pause replay stays local even with enough known skips and controls', () => {
  const report = replayGuards({ positions: closed, dailyLimit: '2', lossThreshold: '3', cooldownMs: 54_000_000 });
  assert.ok(pauseComparison(report, false).input);
  assert.equal(pauseComparison({ ...report, excluded: 1 }, false).input, null);
  const { clear, held } = report.scenarios.either.groups;
  held.push(clear.pop());
  assert.ok(clear.length >= 10);
  const result = pauseComparison(report, false);
  assert.equal(result.input, null);
  assert.match(result.local, /48件中12件/);
  assert.match(result.caveat, /判定保留/);
});

function history(repeats = 10) {
  // In each round, the third entry follows two losses. Losses reverse in the second half.
  const rows = [];
  for (let i = 0; i < repeats; i++) {
    for (const net of [-2, -2, i < repeats / 2 ? -5 : -1, 1]) {
      const id = rows.length;
      rows.push({
        id, venue: 'bulk', account: 'private-address', symbol: 'SOL', side: 'long', openedAt: id * 100,
        closedAt: id * 100 + 20, netExact: String(net), costExact: '0.1',
        events: [{ type: 'fill', action: '新規', price: '100', quantity: '1' }],
      });
    }
  }
  return rows;
}

test('detailed comparison separates losses, control, time reversal, tail and a fixed notional band', () => {
  const positions = history(12);
  const { overall, periods, reversal, band, excluded, input } = lossComparison({ positions, sample: positions, depth: 2 });
  assert.equal(excluded, 2);
  assert.deepEqual([overall.after.count, overall.after.losses, overall.control.count], [24, 12, 22]);
  assert.equal(overall.after.exact.mean, '-1');
  assert.equal(overall.after.exact.lossMean, '-3');
  assert.equal(overall.after.exact.lossMedian, '-3');
  assert.equal(overall.after.exact.tailMean, '-5');
  assert.deepEqual(periods.map(p => p.trend), ['larger', 'smaller']);
  assert.equal(reversal, true);
  assert.deepEqual([band.min, band.max], ['64', '128']);
  assert.deepEqual(input.limits, ['periods_disagree']);
  assert.ok(explanationSpec(input).next.includes('open_size_band'));
  assert.doesNotMatch(JSON.stringify(input), /private-address|SOL|bulk|long|\b100\b/);
});

test('history holds thin groups, skips other scopes and never infers base size from Jupiter USD amounts', () => {
  const rows = history(8);
  const extra = [{ side: 'short' }, { symbol: 'BTC' }, { account: 'other' }, { settlementSource: 'different' }]
    .map((d, i) => ({ ...rows[2], ...d, id: 100 + i, closedAt: 150 }));
  const positions = rows.concat(extra);
  const held = lossComparison({ positions, sample: positions, depth: 2 });
  assert.equal(held.input, null);
  assert.equal(held.overall.after.losses, 8);
  const native = history(12).map(p => ({ ...p, native: true, venue: 'jupiter',
    events: [{ type: 'usdFill', action: '新規', sizeUsd: '128', price: '491.323' }] }));
  const jupiter = lossComparison({ positions: native, sample: native, depth: 2 });
  assert.equal(jupiter.band.min, '128');
  for (const p of native) delete p.events[0].sizeUsd;
  const unavailable = lossComparison({ positions: native, sample: native, depth: 2 });
  assert.equal(unavailable.band, undefined);
  assert.ok(!explanationSpec(unavailable.input).next.includes('open_size_band'));
});

test('unknown fees hold a prior result and GMTrade uses verified trade net only', () => {
  const rows = history(12);
  rows[0].costExact = null;
  const unknown = lossComparison({ positions: rows, sample: rows, depth: 2 });
  assert.equal(unknown.excluded, 3);
  assert.ok(unknown.overall.after.losses >= 10 && unknown.overall.control.losses >= 10);
  assert.equal(unknown.input, null);
  // Even when the unpriced position is outside the selected sample, it can
  // still be one of the settlements used to classify a selected opening.
  const prior = lossComparison({ positions: rows, sample: rows.slice(2) });
  assert.equal(prior.incomplete, 1);
  assert.equal(prior.input, null);
  const tied = history(12);
  tied[1].closedAt = tied[2].openedAt;
  assert.equal(lossComparison({ positions: tied }).input, null);
  const gm = rows.map(p => ({ ...p, native: true, venue: 'gmtrade',
    tradeCostExact: '0.1', tradeNetExact: p.netExact, netExact: null, costExact: null,
    events: [{ type: 'gmtrade', action: '新規', beforeUsd: '0', afterUsd: '25' }] }));
  const result = lossComparison({ positions: gm, sample: gm, depth: 2 });
  assert.equal(result.overall.after.exact.lossMean, '-3');
  assert.equal(result.band.min, '16');
  assert.ok(explanationSpec(result.input));
});

test('GMTrade streaks do not join different pools with the same symbol or expose the pool ID', () => {
  const [first, second] = SOL_POOLS.keys();
  const positions = history(12).map(p => ({ ...p, native: true, venue: 'gmtrade', market: first,
    tradeNetExact: p.netExact, tradeCostExact: p.costExact, costExact: null, netExact: null }));
  const otherPool = positions.map(p => ({ ...p, id: 'other-' + p.id, market: second, tradeNetExact: '10' }));
  const result = lossComparison({ positions: [...positions, ...otherPool] });
  assert.deepEqual(result.overall, lossComparison({ positions }).overall);
  assert.ok(explanationSpec(result.input));
  assert.ok(!JSON.stringify(result.input).includes(first));
});

test('five venue replays × SOL, BTC and ETH preserve plan direction and withhold ambiguous or incomplete rows', () => {
  for (const venue of ['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']) {
    for (const symbol of ['SOL', 'BTC', 'ETH']) {
      const data = demoMarket(venue, symbol);
      const file = parseHistory(demoHistory(data.until, venue, data.perp, symbol));
      const p = reconstructPositions(file).closed.find(row => row.events.some(e => e.planId));
      const plan = demoOrderPlan(venue, symbol);
      const compare = (position, saved = plan) => compareExecution(position, saved, position.events.slice(0, 2));
      const questions = compare(p).scenarios.map(row => planGap(row).input);
      assert.deepEqual(questions.map(r => r.facts[0]), ['net_below_plan', 'net_above_plan']);
      assert.ok(questions.every(explanationSpec));
      assert.deepEqual(compare({ ...p, costExact: null }).scenarios, []);
      assert.deepEqual(compare({ ...p, closedAt: null }).scenarios, []);
      assert.deepEqual(compare(p, { ...plan, capture: { purpose: 'reverse' } }).scenarios, []);
      const missing = { ...p, events: p.events.map((e, n) => n === 0 ? { ...e, planId: null } : e) };
      assert.deepEqual(compare(missing).scenarios, []);
      assert.ok(compare(p, { ...plan, feeBps: null }).scenarios.every(r => !planGap(r).input));
    }
  }
});
