import test from 'node:test';
import assert from 'node:assert/strict';
import { explanationSpec, validExplanation } from '../extension/explanation-contract.js';

let language;
globalThis.chrome = { storage: { onChanged: { addListener(fn) { language = fn; } } } };
const { bracketInsights, contrastIndex } = await import('../extension/bracket-insights.js');
delete globalThis.chrome;

// A training winner can have more wins and a worse mean in the later period.
// The third row did best later but must have no influence on the contrast.
function fixture() {
  const holdout = { count:6, changed:0, wins:2, mean:1, worst:-4, target:1, stop:3, time:2 };
  const current = { training:{ mean:-2 }, holdout, all:{ time:4 } };
  const candidate = { training:{ mean:-1 }, all:{ time:4 },
    holdout:{ ...holdout, wins:4, mean:-0.5, worst:-10, target:3, stop:1, changed:3 } };
  const other = { training:{ mean:-3 }, holdout:{ ...holdout, mean:9 }, all:{ time:4 } };
  return {
    rows:[current, candidate, other], common:18, current:0, candidate:1, ranked:[1,0,2],
    status:'candidate', overlaps:false, ties:1, account:'private', symbol:'PRIVATE', targetPct:1.234,
  };
}

test('the public request classifies early selection and later trade-offs without transmitting prices, widths or IDs', () => {
  const report = fixture();
  assert.equal(contrastIndex(report), 1);
  const { input, render } = bracketInsights(report);
  assert.deepEqual(input, {
    version:2, locale:'ja', task:'bracket_compare', scope:'public', basis:'matched_entries',
    facts:['selection_candidate', 'training_net_negative', 'later_net_negative', 'current_net_positive',
      'later_mean_lower', 'later_wins_more', 'later_worst_lower', 'timing_some',
      'target_more', 'stop_fewer', 'time_same', 'later_3_9'],
    limits:['held_out'],
  });
  const spec = explanationSpec(input);
  assert.deepEqual(spec.focus, ['compare_periods','compare_exits','compare_wins','compare_worst']);
  const result = { focus:'compare_periods', evidence:spec.required, caveat:spec.caveat[0], next:'open_periods' };
  for (const focus of spec.focus) {
    const response = { ...result, focus };
    assert.ok(validExplanation(input, response));
    assert.match(render(response), /前半の平均損益は全条件でマイナス.*-\$0\.50/);
    assert.match(render(response), /今回の設定/);
    assert.match(render(response), /前半で選んだ候補/);
    assert.doesNotMatch(render(response), /\$9\.00|PRIVATE|undefined/);
  }
  assert.match(render({ focus:'compare_worst' }), /-\$4\.00.*-\$10\.00/);
  assert.match(render({ focus:'compare_periods' }), /前半は\$1\.00高く、後半は\$1\.50低く/);
  assert.match(render({ focus:'compare_wins' }), /2勝.*4勝.*勝率は上がりましたが/);
  assert.match(render({ focus:'compare_exits' }), /決済時刻.*3件.*利確幅.*1回から3回/);
  assert.ok(!validExplanation(input, { ...result, focus:'change_order' }));
  assert.ok(!validExplanation(input, { ...result, next:'open_size_band' }));
  assert.ok(!validExplanation(input, { ...result, evidence:['later_net_negative'] }));
});

test('a higher mean can still have a larger worst loss', () => {
  const report = fixture();
  report.rows[1].holdout.mean = 3;
  const { input, render } = bracketInsights(report);
  assert.ok(explanationSpec(input).focus.includes('compare_worst'));
  assert.match(render({ focus:'compare_worst' }), /\$2\.00高い一方.*-\$4\.00から-\$10\.00に悪化/);
});

test('insufficient evidence yields no request and current settings use the next training row', () => {
  const report = fixture();
  report.status = 'insufficient';
  assert.equal(contrastIndex(report), null);
  assert.equal(bracketInsights(report).input, null);
  report.status = 'current';
  report.candidate = 0;
  report.ranked = [0,1,2];
  report.rows[0].training.mean = 0;
  report.overlaps = true;
  const { input, render } = bracketInsights(report);
  assert.equal(contrastIndex(report), 1);
  assert.ok(explanationSpec(input));
  assert.deepEqual(input.limits, ['overlapping_periods']);
  assert.equal(input.facts[1], 'training_net_flat');
  assert.match(render({ focus:'compare_periods' }), /最高でもゼロ.*今回の設定を上回る条件がありません.*前半の次点/);
});

test('identical outcomes distinguish time exits and reject contradictory timing, win and trigger counts', () => {
  const report = fixture();
  report.status = 'unchanged';
  report.candidate = 0;
  report.ranked = [0,1,2];
  report.rows = report.rows.map(() => ({
    training:{ mean:1 }, holdout:{ ...report.rows[0].holdout, target:0, stop:0, time:6 }, all:{ time:18 },
  }));
  const { input, render } = bracketInsights(report);
  assert.deepEqual(explanationSpec(input).focus, ['compare_periods','compare_exits']);
  assert.match(render({ focus:'compare_exits' }), /全条件で毎回、時間切れ.*\+\$1\.00/);
  for (const [i, value] of [
    [2, 'later_net_flat'], [4, 'later_mean_higher'], [5, 'later_wins_fewer'],
    [6, 'later_worst_lower'], [8, 'target_more'], [11, 'later_1_2'],
  ]) assert.equal(explanationSpec({ ...input, facts:input.facts.with(i, value) }), null);
});

test('English copy distinguishes later gains from poorer early performance and reports unchanged exit times', t => {
  const setLanguage = value => language({ 'perp-atlas/language':{ newValue:value } }, 'local');
  setLanguage('en');
  t.after(() => setLanguage('ja'));
  const report = fixture();
  report.rows[1].holdout = { ...report.rows[0].holdout };
  const { input, render } = bracketInsights(report);
  assert.equal(input.locale, 'en');
  assert.ok(explanationSpec(input));
  assert.match(render({ focus:'compare_periods' }), /Every setting lost money.*same time on all 6 later trades.*\+\$1\.00/);
});
