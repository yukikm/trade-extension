import assert from 'node:assert/strict';
import test from 'node:test';
import { strategyOutcome, resultTitle, profitChange } from '../extension/strategy-report.js';

function fixture(before, after, count = 5) {
  const shared = count ? {count, current:{mean:before}, candidate:{mean:after}} : null;
  return {
    current:0, eligible:[0,1],
    rows:[before,after].map(mean => ({holdout:{mean}})),
    compare(index, period) {
      assert.equal(period,'holdout');
      return shared;
    },
    get retrospective() { throw Error('The overall winner must not determine the verdict.'); },
  };
}

test('strategy result judges only the selected setup against shared later signals', () => {
  for (const [before,after,expected] of [
    [-5,1,'improved'],[1,2,'improved'],[2,-1,'plan'],[3,3,'plan'],
    [-4,-1,'loss'],[-2,0,'loss'],[0,0,'loss'],
    [1.001,1.002,'plan'], // no visible difference at cent precision
  ]) {
    const {outcome,shared} = strategyOutcome(fixture(before,after),1);
    assert.equal(outcome,expected);
    assert.equal(shared.count,5);
  }
  assert.equal(strategyOutcome(fixture(2,2),0).outcome,'plan');
});

test('the headline distinguishes profit, loss, break-even, mixed results and too few trades', () => {
  const title = (before,after,n,same=false) => resultTitle(strategyOutcome(fixture(before,after,n),same ? 0 : 1),same);
  assert.equal(title(3,1),'あなたのプランは黒字でした');
  assert.equal(title(-1,3),'条件を変えると黒字でした');
  assert.equal(title(1,3),'条件を変えると利益が増えました');
  assert.equal(title(-2,-1),'どちらのプランも赤字でした');
  assert.equal(title(-2,-2,5,true),'あなたのプランは赤字でした');
  assert.equal(title(0,-2),'どちらのプランも利益が出ませんでした');
  assert.equal(title(0,0,5,true),'あなたのプランは収支ゼロでした');
  for (const n of [0,1,2]) assert.equal(title(-2,-2,n),'判断するにはデータが足りません');
  const mixed = fixture(-2,-1);
  mixed.rows[1].holdout.mean = 2;
  assert.equal(resultTitle(strategyOutcome(mixed,1),false),'黒字かどうか判断できませんでした');
});

test('a matched profit increase is attributed to all changed terms, with dollar differences across zero', () => {
  const plan = {side:'long',exitMode:'bracket',targetPct:2,stopPct:1,holdMinutes:15,delayMinutes:0};
  const summary = (changes,before,after) =>
    profitChange(plan,{...plan,...changes},fixture(before,after).compare(1,'holdout'));
  assert.match(summary({targetPct:3},12,18),/利確幅を3%に変えると.*50%増えました/);
  assert.match(summary({stopPct:1.5},-5,1),/損切幅を1.5%に変えると.*\$6\.00改善/);
  assert.match(summary({side:'short'},0,3),/ショート.*\$3\.00改善/);
  assert.match(summary({side:'short'},-0.0002,0.001),/ショート.*1セント未満/);
  assert.match(summary({side:'short',holdMinutes:30,delayMinutes:5},0.001,2),/3項目をまとめて.*\$2\.00改善/);
});

test('sparse evidence and gains limited to a subset cannot yield a positive headline', () => {
  for (const n of [0,1,2]) {
    const result = strategyOutcome(fixture(2,5,n),1);
    assert.equal(result.outcome,'insufficient');
    assert.equal(result.thin,true);
  }
  assert.equal(strategyOutcome(fixture(-2,5,3),1).outcome,'improved');
  for (const i of [0,1]) {
    const report = fixture(1,2);
    report.eligible = [i];
    assert.equal(strategyOutcome(report,1).outcome,'insufficient');
    report.eligible = [0,1];
    report.rows[i].holdout.mean = -1;
    report.rows[1-i].holdout.mean = 0;
    assert.equal(strategyOutcome(report,1).outcome,'insufficient');
  }
  const report = fixture(-1,-2);
  report.rows[1].holdout.mean = 4;
  assert.equal(strategyOutcome(report,1).outcome,'insufficient');
});
