import assert from 'node:assert/strict';
import test from 'node:test';
import { strategyOutcome } from '../extension/strategy-report.js';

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
    [-4,-1,'insufficient'],[-2,0,'insufficient'],[0,0,'insufficient'],
    [1.001,1.002,'plan'], // no visible difference at cent precision
  ]) {
    const {outcome,shared} = strategyOutcome(fixture(before,after),1);
    assert.equal(outcome,expected);
    assert.equal(shared.count,5);
  }
  assert.equal(strategyOutcome(fixture(2,2),0).outcome,'plan');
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
