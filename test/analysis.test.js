import test from 'node:test';
import assert from 'node:assert/strict';
import { candleContext, priceIndex, replay, scenario } from '../extension/analysis.js';
import { replaySummary, periodGap } from '../extension/replay-summary.js';
import { reviewUsd } from '../extension/review-money.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const bar = (time, price, volume = 10) => ({
  time,
  open: price,
  high: price,
  low: price,
  close: price,
  volume,
});

function series(outcomes) {
  const spot = [];
  const perp = [];
  outcomes.forEach((pnl, i) => {
    const hour = i * HOUR;
    for (let m = 0; m < 60; m += 5) {
      spot.push(bar(hour + m * MINUTE, m === 15 ? '100.5' : '100'));
      perp.push(bar(hour + m * MINUTE, m === 40 ? 100 + pnl : 100));
    }
  });
  return {
    spot,
    perp,
    notional: 100,
    compareNotional: 200,
    asOf: outcomes.length * HOUR,
    feeBps: 0,
    slippageBps: 0,
  };
}

test('oracle replay permits missing volume only with explicit reference-price provenance', () => {
  const options = series([5, -3]);
  options.perp = options.perp.map(row => ({...row, volume:null}));
  assert.equal(replay(options).evaluated, 0);
  const result = replay({...options, priceBasis:'oracle'});
  assert.equal(result.evaluated, 2);
  assert.equal(result.current.mean, 1);
  options.perp.find(row => row.time === 25 * MINUTE).volume = 0;
  assert.equal(replay({...options, priceBasis:'oracle'}).evaluated, 1);
});

test('共通局面の平均・下位10%と後期間を再現する', () => {
  const repeated = (n, pnl) => Array(n).fill(pnl);
  const options = series([
    ...repeated(60, 18),
    ...repeated(20, -13),
    ...repeated(10, -12),
    ...repeated(10, -30),
  ]);
  const result = replay(options);
  assert.equal(result.slots, 100);
  assert.equal(result.signals, 100);
  assert.equal(result.evaluated, 100);
  assert.deepEqual(
    [result.current.wins, result.current.losses, result.current.winMean, result.current.lossMean],
    [60, 40, 18, -17]
  );
  assert.equal(result.current.mean, 4);
  assert.equal(result.current.worstDecileMean, -30);
  assert.equal(result.comparison.mean, 8);
  assert.equal(result.comparison.worstDecileMean, -60);
  assert.equal(result.holdout.count, 30);
  assert.equal(result.training.count, 70);
  assert.equal(result.missingRate, 0);
  assert.equal(result.status, 'held');
});

test('期間平均の差は丸め前の純額から求め、半セントを切り捨てない', () => {
  const sim = replay(series([0.01, 0.015]));
  const { split } = replaySummary(sim);
  assert.equal(periodGap(split, 'mean'), '0.005');
  assert.equal(reviewUsd(periodGap(split, 'mean'), false), '$0.01');
  assert.equal(periodGap(split, 'comparisonMean'), '0.01');
  const resized = replay({ ...series([0.01, 0.015]), notional: 200, compareNotional: 50 });
  assert.equal(periodGap(replaySummary(resized).split, 'comparisonMean'), '0.0025');
  assert.equal(periodGap(replaySummary(replay(series([0]))).split, 'mean'), null);
});

test('判定後に公表された訂正と形成中の足は採否に使わない', () => {
  const options = series([10]);
  options.spot.push({ ...bar(15 * MINUTE, 77), availableAt: 20 * MINUTE + 1 });
  options.spot[4] = bar(20 * MINUTE, 50);
  const result = replay(options);
  assert.equal(result.signals, 1);
  assert.equal(result.current.mean, 10);
  assert.equal(result.cases[0].changePct, 0.5);
  options.spot.splice(3, 1);
  const delayed = replay(options);
  assert.equal(delayed.signals, 0);
  assert.equal(delayed.missingSpot, 1);
});

test('missing execution data at either edge cannot remove a threshold signal or move the split', () => {
  const start = 10 * HOUR;
  const at = (minute, price = 100) => bar(start + minute * MINUTE, price);
  const spot = [at(0), at(5), at(10), at(15, 102)];
  const simulate = perp => replay({ spot, perp, thresholdPct:1, asOf:start + 50 * MINUTE });
  const complete = simulate([at(25), at(30), at(35), at(40)]);
  assert.equal(complete.evaluated, 1);
  assert.equal(complete.orderSignals[0].time, start + 20 * MINUTE);
  for (const perp of [[at(25), at(30)], [at(30)], [at(0)], []]) {
    const result = simulate(perp);
    assert.deepEqual(result.orderSignals, complete.orderSignals);
    assert.deepEqual(result.period, complete.period);
    assert.equal(result.missingPerp, 1);
    assert.equal(result.exclusions.missingBar, 1);
    assert.equal(result.decisions[0].outcome, 'missingBar');
  }
});

test('backfilled timestamps tagged as assumed are outside the delivery-time proof', () => {
  const input = series([1]);
  const stamped = rows => rows.map(row => ({ ...row, availableAt:row.time + 5 * MINUTE, availabilityBasis:'published' }));
  input.spot = stamped(input.spot);
  input.perp = stamped(input.perp);
  const warning = () => replay(input).assumptions.some(s => /証明対象外|outside the proof/.test(s));
  assert.equal(warning(), false);
  for (const row of [input.spot[3], input.perp[5]]) {
    row.availabilityBasis = 'assumed';
    assert.equal(warning(), true);
    row.availabilityBasis = 'published';
  }
  delete input.spot[3].availableAt;
  assert.equal(warning(), true);
});

test('履歴時刻までに出口の出来高が確定しない局面は未決済として分離する', () => {
  const options = series([5]);
  const result = replay({ ...options, asOf: 44 * MINUTE });
  assert.equal(result.signals, 1);
  assert.equal(result.pending, 1);
  assert.equal(result.missingPerp, 0);
  assert.equal(result.current.mean, null);
  assert.equal(replay({ ...options, asOf: 45 * MINUTE }).current.mean, 5);
});

test('必要な足が欠けた局面と出来高ゼロの局面を分けて両サイズから除く', () => {
  const options = series([10, 20, -15]);
  options.spot = options.spot.filter((row) => row.time !== HOUR + 10 * MINUTE);
  options.perp.find((row) => row.time === 2 * HOUR + 25 * MINUTE).volume = 0;
  const result = replay(options);
  assert.equal(result.missingSpot, 1);
  assert.equal(result.missingPerp, 1);
  assert.equal(result.signals, 2);
  assert.equal(result.evaluated, 1);
  assert.equal(result.missingRate, 2 / 3);
  assert.equal(result.current.mean, 10);
  assert.equal(result.comparison.mean, 20);
  assert.equal(replay({ ...options, perp: [] }).missingPerp, 2);
});

test('往復費用・執行スリッページ・保有費用をサイズに応じて一度だけ計上する', () => {
  const options = series([10]);
  const result = replay({
    ...options,
    notional: 1000,
    compareNotional: 500,
    feeBps: 3.5,
    slippageBps: 2,
    carryBpsPerHour: 4,
  });
  const proceeds = (1000 * (110 * 0.9998)) / (100 * 1.0002);
  const expected = proceeds - 1000 - (1000 + proceeds) * 0.00035 - 0.1;
  assert.ok(Math.abs(result.current.mean - expected) < 1e-10);
  assert.equal(result.cases[0].cashflows.entryFee, '-0.35');
  assert.equal(result.cases[0].cashflows.carry, '-0.1');
  assert.equal(result.comparison.mean, result.current.mean / 2);
});

test('ショートの局面を下落率で選び、損益と条件付き出口を計算する', () => {
  const options = series([-16]);
  options.spot[3] = bar(15 * MINUTE, '99.5');
  assert.equal(replay({ ...options, side: 'short' }).current.mean, 16);
  const prices = { side: 'short', entryPrice: 100, takeProfitPrice: 96, stopLossPrice: 105 };
  assert.deepEqual(scenario({ ...options, ...prices }), { takeProfit: 4, stopLoss: -5 });
  assert.deepEqual(scenario({ ...options, ...prices, takeProfitPrice: 110, stopLossPrice: null }), {
    takeProfit: null,
    stopLoss: null,
  });
});

test('USDの条件付き損益で入力の十進精度を維持する', () => {
  const values = {
    entryPrice: '1000000000000000000',
    notional: '1000000000000000000',
    takeProfitPrice: '1000000000000000000.01',
    stopLossPrice: '999999999999999999.99',
  };
  assert.deepEqual(scenario({ ...values, feeBps: 0, slippageBps: 0 }), { takeProfit: 0.01, stopLoss: -0.01 });
  assert.throws(() => replay({ ...series([1]), feeBps: null }), RangeError);
  assert.throws(() => replay({ ...series([1]), holdMinutes: 1 }), RangeError);
  assert.equal(replay({ spot: [], perp: [] }).missingRate, null);
});

test('選択足の値幅と直前12本の出来高中央値を別々に照合する', () => {
  const spot = Array.from({ length: 13 }, (_, i) => bar(i * 5 * MINUTE, 100, String(i + 1)));
  const time = HOUR;
  const last = spot.at(-1);
  last.high = last.close = 101;
  const perp = [bar(time, 100)];
  const context = candleContext({ spot, perp, time, asOf: time + 5 * MINUTE });
  assert.ok(Math.abs(context.spotChangePct - 1) < 1e-12);
  assert.equal(context.perpChangePct, 0);
  assert.equal(context.volumeRatio, 2);
  assert.equal(candleContext({ spot: spot.slice(1), perp, time }).volumeRatio, null);
  assert.equal(candleContext({ spot, perp, time, asOf: time + MINUTE }).spotChangePct, null);
});

test('終値乖離は同一時刻の確定価格を同じ通貨で比較する', () => {
  const time = HOUR, asOf = time + 5 * MINUTE;
  const spot = [bar(time, 80), { ...bar(time, 85), availableAt:asOf + 1 }, bar(asOf, 94)];
  const input = { time, asOf, spot, perp:[bar(time, 82)], venue:'bulk' };
  const spread = changes => candleContext({ ...input, ...changes }).spotSpreadPct;
  assert.equal(spread(), 2.5);
  assert.equal(spread({ perp:[bar(time, 78)] }), -2.5);
  assert.equal(spread({ venue:'jupiter', perp:[bar(time, 82, null)] }), 2.5);
  assert.equal(spread({ venue:'phoenix' }), null);
  assert.equal(spread({ venue:'pacifica' }), null);
  assert.equal(spread({ venue:'pacifica', mode:'demo' }), 2.5);
  assert.equal(spread({ asOf:asOf - 1 }), null);
  assert.equal(spread({ spot:spot.slice(1) }), null);
  assert.equal(spread({ perp:[bar(time, 82, 0)] }), null);
  assert.equal(spread({ perp:[{ ...bar(time, 82), isFinal:false }] }), null);
  assert.equal(spread({ spot:[bar(time, 80), bar(time, 81)] }), null);
  assert.equal(spread({ perp:[{ ...bar(time, 80), closeExact:'80.000000000000001' }] }) > 0, true);
});

test('出口幅は各局面の入口に適用し、到達確認後の始値で手仕舞う', () => {
  const inputs = { ...series([10]), exitMode: 'bracket', targetPct: 2, stopPct: 1, carryBpsPerHour: 12 };
  inputs.perp[5].high = 102;
  inputs.perp[6] = bar(30 * MINUTE, 101);
  const result = replay({ ...inputs, asOf: 35 * MINUTE });
  assert.equal(result.cases[0].exitReason, 'target');
  assert.equal(result.cases[0].exitTime, 30 * MINUTE);
  assert.equal(result.cases[0].exitPrice, 101);
  assert.equal(result.current.mean, 0.99);
  assert.equal(result.comparison.mean, 1.98);
  assert.equal(result.pending, 0);
  assert.equal(replay({ ...inputs, asOf: 34 * MINUTE }).pending, 1);
});

test('ショートのストップと保有期限を別々の終了理由にする', () => {
  const inputs = { ...series([-10]), side: 'short', exitMode: 'bracket', targetPct: 5, stopPct: 3 };
  inputs.spot[3] = bar(15 * MINUTE, 99);
  assert.equal(replay(inputs).cases[0].exitReason, 'time');
  inputs.perp[5].high = 104;
  inputs.perp[6] = bar(30 * MINUTE, 105);
  const stopped = replay(inputs).cases[0];
  assert.equal(stopped.exitReason, 'stop');
  assert.equal(stopped.net, -5);
});

test('同一足の利確・損切・窓開け・途中の足欠損を共通集合から一度ずつ除外する', () => {
  const inputs = { ...series([2, 2, 2]), exitMode: 'bracket', targetPct: 2, stopPct: 1 };
  inputs.perp[5].high = 103;
  inputs.perp[5].low = 98;
  inputs.perp[18] = bar(HOUR + 30 * MINUTE, 97);
  inputs.perp[30].volume = 0;
  const result = replay(inputs);
  assert.equal(result.evaluated, 0);
  assert.equal(result.missingPerp, 3);
  assert.deepEqual(result.exclusions, { missingBar: 1, ambiguous: 1, gap: 1 });
  assert.equal(result.missingRate, 1);
  assert.throws(() => replay({ ...inputs, targetPct: 0 }));
});


test('10:02 cannot read a 10:05 close even when the feed stamps a forming bar early', () => {
  assert.match(replay(series([1, 2])).assumptions.join(' '), /配信時刻が不明/);
  const start = 10 * HOUR, end = start + 5 * MINUTE;
  const rows = [
    { ...bar(start, 101), availableAt:start + MINUTE },
    { ...bar(start, 102), availableAt:end + 1 },
  ];
  const index = priceIndex(rows, end + 2);
  assert.equal(index.get(start, start + 2 * MINUTE), null);
  assert.equal(index.get(start, end - 1), null);
  assert.equal(index.get(start, end).close, 101);
  assert.equal(index.get(start, end + 1).close, 102);
  assert.equal(priceIndex(rows, end).get(start, end + 1).close, 101);
  assert.equal(priceIndex([rows[1]], end + 1).get(start, end), null);
  assert.equal(priceIndex([bar(start, 103)], end).get(start, end).close, 103);
});

test('later revisions, including a conflict, only affect lookups at their publication boundary', () => {
  const end = 5 * MINUTE;
  const rows = [bar(0, 100), ...[99, 101].map(price => ({ ...bar(0, price), availableAt:end + 1 }))];
  for (const input of [rows, rows.toReversed()]) {
    const index = priceIndex(input, end + 1);
    assert.equal(index.get(0, end).close, 100);
    assert.equal(index.get(0, end + 1), null);
  }
});
