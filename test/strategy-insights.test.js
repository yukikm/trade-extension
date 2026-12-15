import test from 'node:test';
import assert from 'node:assert/strict';
import { explanationSpec, validExplanation } from '../extension/explanation-contract.js';

let language;
globalThis.chrome = { storage: { onChanged: { addListener(fn) { language = fn; } } } };
const { strategyInsights } = await import('../extension/strategy-insights.js');
delete globalThis.chrome;

const sample = (count, wins, mean, worst) => ({ count, wins, winRate:wins / count, mean, worst });
function fixture() {
  const rows = [
    sample(80, 75, -0.01, -50), // current. More wins and more observations but net negative.
    sample(7, 4, 3, -4),       // mean
    sample(18, 11, 2, -0.2),   // downside
    sample(18, 15, 1, -3),     // wins
    sample(40, 13, 0.2, -5),   // sample size
  ].map((training, index) => ({
    training, all:sample(100,90,20,-9), holdout:sample(8,2,-0.5,-7),
    symbol:'PRIVATE', side:index % 2 ? 'long' : 'short', targetPct:1.234, stopPct:0.123,
    delayMinutes:15, holdMinutes:45,
  }));
  return { rows, current:0, trainingRanked:[1,2,3,4,0], eligible:[0,2], retrospective:0 };
}

function choice(input, n = 1, next) {
  const spec = explanationSpec(input);
  return { focus:'choose_' + n, evidence:spec.required, caveat:spec.caveat[0], next:next ?? spec.next[0] };
}

test('positive early leaders for mean, downside, win rate and sample size become four anonymous finalists', () => {
  const { input, shortlist, select, render } = strategyInsights(fixture());
  assert.deepEqual(shortlist, [1,2,3,4]);
  assert.deepEqual(input, {
    version:2, locale:'ja', task:'strategy_select', scope:'public', basis:'early_period',
    facts:[
      'option_1_mean_positive_rank_1', 'option_1_win_rank_3_worst_rank_3', 'option_1_count_5_9_rank_4',
      'option_2_mean_positive_rank_2', 'option_2_win_rank_2_worst_rank_1', 'option_2_count_10_29_rank_2',
      'option_3_mean_positive_rank_3', 'option_3_win_rank_1_worst_rank_2', 'option_3_count_10_29_rank_2',
      'option_4_mean_positive_rank_4', 'option_4_win_rank_4_worst_rank_4', 'option_4_count_30_plus_rank_1',
    ],
    limits:['training_only'],
  });
  const spec = explanationSpec(input);
  const offline = { focus:spec.focus[0], evidence:spec.required, caveat:spec.caveat[0], next:spec.next[0] };
  assert.ok(validExplanation(input, offline));
  assert.equal(select(offline), 1);
  assert.match(render(offline), /前半7件.*\+\$3\.00.*後半8件.*-\$0\.50.*続きません/);
  const safer = choice(input, 2, 'prioritize_downside');
  assert.equal(select(safer), 2);
  assert.match(render(safer), /最も悪い1回.*-\$0\.20.*-\$3\.00/);
  assert.match(render(choice(input, 3, 'prioritize_win_rate')), /勝率.*83\.3%.*15勝/);
  assert.match(render(choice(input, 4, 'prioritize_coverage')), /40件/);
});

test('selection never reads the later period, full-period eligibility, matching data or settings', () => {
  const expected = strategyInsights(fixture());
  const report = fixture();
  function forbidden() { throw Error('future information read during selection'); }
  for (const key of ['eligible', 'retrospective', 'ranked', 'compare', 'holdoutStart', 'signals'])
    Object.defineProperty(report, key, {get:forbidden});
  for (const row of report.rows)
    for (const key of ['all', 'holdout', 'targetPct', 'symbol', 'side', 'delayMinutes', 'holdMinutes'])
      Object.defineProperty(row, key, {get:forbidden});
  const actual = strategyInsights(report);
  assert.deepEqual(actual.shortlist, expected.shortlist);
  assert.deepEqual(actual.input, expected.input);
  assert.equal(actual.select(choice(actual.input, 2)), 2);
});

test('a single early leader is a valid choice even with no later evidence. No eligible training sample means no AI call', () => {
  const report = fixture();
  report.trainingRanked = [0];
  delete report.rows[0].holdout;
  const { input, shortlist, select, render } = strategyInsights(report);
  assert.deepEqual(shortlist, [0]);
  assert.deepEqual(explanationSpec(input).focus, ['choose_1']);
  assert.equal(select(choice(input)), 0);
  assert.match(render(choice(input)), /利益が出た候補はありません.*後半は0件.*判断できません/);
  assert.equal(select(choice(input, 2)), null);
  report.rows[0].holdout = sample(3,2,1,-1);
  report.rows[0].all.count = 9;
  assert.match(render(choice(input)), /全期間で9件.*判断できません/);
  report.rows[0].training = sample(4, 3, 24.8, -2);
  assert.equal(strategyInsights(report).input, null);
  report.trainingRanked = [];
  const empty = strategyInsights(report);
  assert.equal(empty.input, null);
  assert.deepEqual(empty.shortlist, []);
  assert.equal(empty.select(choice(input)), null);
  assert.equal(empty.render(choice(input)), '');
});

test('training ties stay stable, single finalists are deduplicated and break-even beats losses', () => {
  const report = fixture();
  report.rows[0].training = sample(10, 5, 0, -4);
  report.rows[1].training = sample(10, 5, 0, -4);
  report.rows[2].training = sample(35, 33, -1, -92);
  report.trainingRanked = [0,1,2];
  const { input, shortlist } = strategyInsights(report);
  assert.ok(explanationSpec(input));
  assert.deepEqual(shortlist, [0]);
  assert.equal(input.facts[0], 'option_1_mean_flat_rank_1');
});

test('bad ranks, invalid selectors, injected values and extra output keys cannot pick a row', () => {
  const { input, select, render } = strategyInsights(fixture());
  const result = choice(input);
  for (const invalid of [
    null, {...result, focus:'choose_0'}, {...result, focus:'choose_5'}, {...result, next:'trade'},
    {...result, caveat:'held_out'}, {...result, evidence:[]}, {...result, note:'untrusted'},
  ]) {
    assert.equal(select(invalid), null);
    assert.equal(render(invalid), '');
  }
  for (const invalid of [
    {...input, scope:'mixed'}, {...input, venue:'private'}, {...input, facts:input.facts.slice(1)},
    {...input, facts:input.facts.with(0, 'option_1_mean_negative_rank_1')},
    {...input, facts:input.facts.with(1, 'option_2_win_rank_3_worst_rank_3')},
    {...input, facts:input.facts.with(2, 'option_1_count_30_plus_rank_4')},
    {...input, facts:input.facts.with(4, 'option_2_win_rank_4_worst_rank_1')},
  ]) assert.equal(explanationSpec(invalid), null);
});

test('English copy distinguishes earlier evidence from later performance', t => {
  const setLanguage = value => language({ 'perp-atlas/language':{ newValue:value } }, 'local');
  setLanguage('en');
  t.after(() => setLanguage('ja'));
  const report = fixture();
  report.rows[1].holdout = sample(8, 6, 1.75, -1);
  const { input, render } = strategyInsights(report);
  assert.equal(input.locale, 'en');
  assert.match(render(choice(input)), /mean P&L after costs.*7 early trades.*later 8 trades.*\+\$1\.75/);
});
