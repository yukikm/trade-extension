import test from 'node:test';
import assert from 'node:assert/strict';
import { replay } from '../extension/analysis.js';
import { spotContext } from '../extension/review.js';

const BAR = 300_000;
const bar = (i, close = 101, volume = 10) => ({
  time: i * BAR, open: 100, high: Math.max(100, close), low: Math.min(100, close), close, volume,
});

function fixture() {
  const spot = Array.from({ length: 33 }, (_, i) => bar(i));
  const perp = spot.map((_, i) => {
    const price = i % 2 ? 110 : 100;
    return { ...bar(i, price), open: price, low: price };
  });
  return {
    spot, perp, asOf: 33 * BAR, signalMode: 'similar', holdMinutes: 5,
    notional: 100, compareNotional: 200, slippageBps: 0, feeBps: 0,
  };
}

test('類似局面は確定5分足で判定し、基準足と未決済分を評価から外す', () => {
  const options = fixture();
  const sim = replay({ ...options, thresholdPct: NaN });
  assert.equal(sim.signalMode, 'similar');
  assert.deepEqual(sim.reference, spotContext(options.spot)({ symbol: 'SOL', openedAt: options.asOf }));
  assert.equal(sim.reference.volumeRatio, 1);
  assert.deepEqual(sim.period, { start: 13 * BAR, end: 32 * BAR, holdoutStart: 27 * BAR });
  assert.deepEqual([sim.slots, sim.signals, sim.evaluated, sim.pending, sim.missing], [20, 20, 18, 2, 0]);
  const row = sim.cases[0];
  assert.deepEqual([row.time, row.entryTime, row.exitTime], [13 * BAR, 14 * BAR, 15 * BAR]);
  assert.deepEqual([row.changePct, row.volumeRatio, row.net, row.comparisonNet], [1, 1, 10, 20]);
  assert.equal(sim.cases.at(-1).exitTime + BAR, options.asOf);
  assert.deepEqual([sim.current.count, sim.comparison.count], [18, 18]);
  // Cases with decisions at 25 and 26 cross the split and belong to neither subperiod.
  assert.deepEqual([sim.training.count, sim.trainingComparison.count], [12, 12]);
  assert.deepEqual([sim.holdout.count, sim.holdoutComparison.count], [4, 4]);
  assert.equal(sim.trainingComparison.mean, 2 * sim.training.mean);
  assert.equal(sim.holdoutComparison.mean, 2 * sim.holdout.mean);
  assert.match(sim.assumptions.join(' '), /重なる/);
});

test('基準足の上昇・下落・横ばいと出来高区分を照合し、売買方向は損益だけに反映する', () => {
  const options = fixture();
  options.spot[12] = bar(12, 99);
  options.spot[13] = bar(13, 100);
  options.spot[14] = bar(14, 101, 9);
  options.spot[15] = bar(15, 103, 20);
  let sim = replay({ ...options, side: 'short', thresholdPct: 100 });
  assert.equal(sim.signals, 17);
  assert.deepEqual(sim.cases.slice(0, 2).map((c) => c.time), [16 * BAR, 17 * BAR]);
  assert.equal(sim.cases[0].changePct, 3);
  assert.equal(sim.cases[0].volumeRatio, 2);
  assert.equal(sim.cases[1].net, -10);
  options.spot[32] = bar(32, 99);
  sim = replay(options);
  assert.equal(sim.signals, 1);
  assert.equal(sim.cases[0].changePct, -1);
  options.spot[32] = bar(32, 100);
  assert.deepEqual(replay(options).cases.map((c) => c.changePct), [0]);
  options.spot[32] = bar(32, 101, 0);
  assert.deepEqual(replay(options).cases.map((c) => c.volumeRatio), [0.9]);
});

test('小数の中央値ちょうどと直下を区別し、微小な騰落を横ばいにしない', () => {
  const options = fixture();
  for (let i = 20; i < 32; i++) options.spot[i].volume = i < 26 ? 0.1 : 0.2;
  const last = options.spot.at(-1);
  last.volume = 0.15;
  last.close = '100.000000000000000001';
  assert.equal(replay(options).reference.move, 1);
  assert.equal(replay(options).reference.volumeRatio, 1);
  last.volume = '0.149999999999999999';
  assert.ok(replay(options).reference.volumeRatio < 1);
});

test('浮動小数点で同じ値になる出来高でも並び順に依存せず中央値を判定する', () => {
  const options = fixture();
  const low = '1.00000000000000001';
  const high = '1.00000000000000003';
  for (let i = 20; i < 32; i++) options.spot[i].volume = i < 26 ? low : high;
  options.spot[32].volume = '1.00000000000000002';
  assert.equal(replay(options).reference.volumeRatio, 1);
  // Swap one of the two middle values with a larger value in the same set.
  options.spot[25].volume = high;
  options.spot[31].volume = low;
  assert.equal(replay(options).reference.volumeRatio, 1);
  assert.equal(spotContext(options.spot)({ symbol: 'SOL', openedAt: options.asOf }).volumeRatio, 1);
});

test('判定後の訂正、形成中の足、後から届いた出来高を当時の判定に混ぜない', () => {
  const options = fixture();
  const before = replay(options);
  options.spot.push(
    { ...bar(12, 99), availableAt: 13 * BAR + 1 },
    { ...bar(32, 99), availableAt: options.asOf + 1 },
    bar(33, 99)
  );
  assert.deepEqual(replay(options), before);
  // The 2nd-index bar is required only for decisions at 13, 14, 15.
  options.spot[2].availableAt = 15 * BAR + 1;
  const late = replay(options);
  assert.equal(late.missingSpot, 3);
  assert.equal(late.cases[0].time, 16 * BAR);
  const revised = replay({ ...options, asOf: options.asOf + 1 });
  assert.equal(revised.reference.time, 32 * BAR);
  assert.equal(revised.reference.move, -1);
  assert.equal(revised.signals, 0);
  assert.match(revised.reason, /一致する過去の局面がありません/);
});

test('基準足や直前の出来高が不足したら古い基準や変動幅ルールで代用しない', () => {
  for (const mutate of [
    ({ spot }) => spot.pop(),
    ({ spot }) => { spot[31].volume = null; },
    ({ spot }) => { spot[32].volume = -1; },
    ({ spot }) => { for (const b of spot.slice(20, 32)) b.volume = 0; },
    ({ spot }) => spot.push(bar(32, 99)), // conflicting simultaneous revisions
    ({ spot, asOf }) => { spot[32].availableAt = asOf + 1; },
  ]) {
    const options = fixture();
    mutate(options);
    const sim = replay({ ...options, thresholdPct: 0 });
    assert.equal(sim.reference, null);
    assert.equal(sim.slots, 0);
    assert.equal(sim.missingRate, null);
    assert.equal(sim.current.mean, null);
    assert.equal(sim.comparison.mean, null);
    assert.deepEqual(sim.cases, []);
    assert.match(sim.reason, /基準の現物5分足/);
  }
});

test('基準足だけ照合できたときは過去の判定不能と不一致を区別する', () => {
  const options = fixture();
  for (const length of [13, 14]) {
    const spot = options.spot.slice(-length);
    if (length === 14) spot[0].volume = null;
    const sim = replay({ ...options, spot });
    assert.ok(sim.reference);
    assert.equal(sim.slots, length - 13);
    assert.equal(sim.missingSpot, sim.slots);
    assert.match(sim.reason, /基準足と比較できる局面がありません/);
    assert.doesNotMatch(sim.reason, /一致する過去の局面がありません/);
  }
});

test('現物の欠損窓と先物の売買高不足を両サイズで一度ずつ除外する', () => {
  const options = fixture();
  options.spot.splice(15, 1);
  options.perp[14].volume = 0;
  const sim = replay(options);
  assert.equal(sim.missingSpot, 13);
  assert.equal(sim.missingPerp, 1);
  assert.equal(sim.signals, 7);
  assert.equal(sim.pending, 2);
  assert.equal(sim.evaluated, 4);
  assert.equal(sim.missingRate, 16 / 20);
  assert.deepEqual(sim.cases.map((row) => row.time / BAR), [14, 15, 29, 30]);
  const oracle = options.perp.map((c) => ({ ...c, volume: null }));
  assert.equal(replay({ ...options, perp: oracle }).evaluated, 0);
  assert.equal(replay({ ...options, perp: oracle, priceBasis: 'oracle' }).evaluated, 5);
});

test('類似局面でも利確と損切の到達順が不明な足は共通評価から除く', () => {
  const options = { ...fixture(), exitMode: 'bracket', targetPct: 2, stopPct: 1 };
  Object.assign(options.perp[14], { high: 103, low: 98 });
  const sim = replay(options);
  assert.equal(sim.exclusions.ambiguous, 1);
  assert.equal(sim.cases[0].time, 14 * BAR);
  assert.equal(sim.comparison.count, sim.current.count);
  assert.equal(sim.evaluated, 17);
});

test('省略時は従来の毎時判定を維持し、未知の判定条件を拒否する', () => {
  const options = { ...fixture(), signalMode: undefined, thresholdPct: 0 };
  const sim = replay(options);
  assert.equal(sim.signalMode, 'threshold');
  assert.equal(sim.reference, null);
  assert.deepEqual(sim, replay({ ...options, signalMode: 'threshold' }));
  assert.equal(sim.trainingComparison.count, sim.training.count);
  assert.equal(sim.holdoutComparison.count, sim.holdout.count);
  assert.throws(() => replay({ ...options, signalMode: 'other' }), RangeError);
});

test('後の評価期間に公表された先物の訂正を前の期間の約定と出口判定に混ぜない', () => {
  const options = { ...fixture(), exitMode: 'bracket', targetPct: 2, stopPct: 1 };
  const original = replay(options);
  options.perp.push({ ...bar(14, 105), open: 105, low: 105, availableAt: original.period.holdoutStart + 1 });
  assert.deepEqual(replay(options), original);
  options.perp[14].availableAt = 15 * BAR + 1;
  const delayed = replay(options);
  assert.equal(delayed.exclusions.missingBar, 1);
  assert.equal(delayed.cases[0].time, 14 * BAR);
});

test('従来の変動幅ルールでも後半に届いた先物の訂正を前半に混ぜない', () => {
  const options = { ...fixture(), signalMode: 'threshold', thresholdPct: 0 };
  const original = replay(options);
  assert.ok(original.training.count > 0);
  const availableAt = original.period.holdoutStart + 1;
  for (const i of [5, 6]) {
    options.perp.push({ ...bar(i, 120), open: 120, low: 120, availableAt });
    assert.deepEqual(replay(options), original);
  }
});

test('判定90回のときは正確に63回を前半に割り当てる', () => {
  const spot = Array.from({ length: 103 }, (_, i) => bar(i));
  const sim = replay({ ...fixture(), spot, perp: spot, asOf: spot.length * BAR });
  assert.equal(sim.slots, 90);
  assert.equal(sim.period.holdoutStart, sim.period.start + 63 * BAR);
  assert.equal(sim.training.count, 61);
  assert.equal(sim.holdout.count, 25);
});

test('先物履歴の先頭・末尾の欠損で現物の判定期間や一致件数を縮めない', () => {
  const options = fixture();
  const full = replay(options);
  const partial = replay({ ...options, perp: options.perp.slice(16, 30) });
  assert.deepEqual(partial.period, full.period);
  assert.equal(partial.signals, full.signals);
  assert.equal(partial.pending, full.pending);
  assert.equal(partial.missingPerp, 5);
  assert.equal(partial.evaluated, full.evaluated - 5);
});
