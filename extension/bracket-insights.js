import { currentLanguage, tr } from './i18n.js';
import { reviewUsd as usd } from './review-money.js';

// If the existing rule won, compare it with the next training row. Never
// choose a more interesting rival by looking at the later results.
export function contrastIndex(report) {
  if (report.status === 'insufficient' || report.candidate == null) return null;
  return report.ranked.find(index => index !== report.current) ?? null;
}

const sign = n => n > 0 ? 'positive' : n < 0 ? 'negative' : 'flat';
const delta = (a, b) => a > b ? 'higher' : a < b ? 'lower' : 'same';
const counts = (a, b) => a > b ? 'more' : a < b ? 'fewer' : 'same';
const reasons = ['target', 'stop', 'time'];

function exitInsight(a, b) {
  const timing = tr(
    `後半${a.count}件のうち、決済時刻が変わったのは${b.changed}件です。`,
    `Exit timing changed in ${b.changed} of ${a.count} later trades. `);
  const difference = key => Math.abs(b[key] - a[key]);
  const key = reasons.reduce((best, next) => difference(next) > difference(best) ? next : best);
  if (!difference(key)) return timing + tr('利確・損切・時間切れの件数は同じでした。',
    'Target, stop and time exits had the same counts.');
  const label = {
    target: tr('利確幅に達した回数', 'Target triggers'),
    stop: tr('損切幅に達した回数', 'Stop triggers'),
    time: tr('時間切れで決済した回数', 'Time exits'),
  }[key];
  return timing + tr(`${label}は${a[key]}回から${b[key]}回になりました。`,
    `${label} went from ${a[key]} to ${b[key]}.`);
}

export function bracketInsights(report) {
  const index = contrastIndex(report);
  if (index == null) return { input:null, render:() => '' };
  const current = report.rows[report.current], alternative = report.rows[index];
  const a = current.holdout, b = alternative.holdout;
  const selected = report.rows[report.candidate];
  const input = {
    version:2, locale:currentLanguage(), task:'bracket_compare', scope:'public', basis:'matched_entries',
    facts:[
      'selection_' + report.status, 'training_net_' + sign(selected.training.mean),
      'later_net_' + sign(b.mean), 'current_net_' + sign(a.mean),
      'later_mean_' + delta(b.mean, a.mean), 'later_wins_' + counts(b.wins, a.wins),
      'later_worst_' + delta(b.worst, a.worst),
      b.changed === 0 ? 'timing_none' : b.changed === b.count ? 'timing_all' : 'timing_some',
      ...reasons.map(key => key + '_' + counts(b[key], a[key])),
      a.count < 10 ? 'later_3_9' : a.count < 30 ? 'later_10_29' : 'later_30_plus',
    ],
    limits:[report.overlaps ? 'overlapping_periods' : 'held_out'],
  };

  // Only the emphasis comes from the model. The language, amounts and
  // sample sizes below come from the same local simulation as the table.
  function render({ focus }) {
    const early = selected.training.mean;
    const prefix = early > 0 ? '' : early < 0
      ? tr('前半の平均損益は全条件でマイナスでした。', 'Every setting lost money on average in the early sample. ')
      : tr('前半の平均損益は最高でもゼロでした。', 'The best early result was break-even. ');
    if (report.status === 'unchanged') {
      const cause = report.rows.every(row => row.all.time === report.common)
        ? tr('全条件で毎回、時間切れまで保有しました。', 'Every trade reached the time limit under every setting. ')
        : tr(`幅を変えても共通${report.common}件の損益は1件ずつすべて同じでした。`,
          `Changing the distances left the P&L of all ${report.common} shared trades unchanged. `);
      return prefix + cause + tr(`後半も全条件で1回平均${usd(a.mean)}です。`,
        `All settings averaged ${usd(a.mean)} per later trade.`);
    }
    const name = report.status === 'candidate' ? tr('前半で選んだ候補', 'the early winner')
      : report.ties > 1 ? tr('前半で同率の別条件', 'the other early leader') : tr('前半の次点', 'the early runner-up');
    const later = tr(`後半の1回平均は今回の設定で${usd(a.mean)}、${name}で${usd(b.mean)}でした。`,
      `Later, current settings averaged ${usd(a.mean)} per trade and ${name} averaged ${usd(b.mean)}.`);
    if (focus === 'compare_worst') {
      if (b.mean > a.mean && b.worst < a.worst && usd(a.worst) !== usd(b.worst)) return prefix + tr(
        `後半は${name}の方が今回の設定より1回平均で${usd(b.mean - a.mean, false)}高い一方、最も悪い1回は${usd(a.worst)}から${usd(b.worst)}に悪化しました。`,
        `In the later sample, ${name} averaged ${usd(b.mean - a.mean, false)} more per trade than current settings, but its worst trade fell from ${usd(a.worst)} to ${usd(b.worst)}.`);
      return prefix + tr(`後半で最も悪い1回は、今回の設定で${usd(a.worst)}、${name}で${usd(b.worst)}でした。`,
        `The worst later trade returned ${usd(a.worst)} with current settings and ${usd(b.worst)} with ${name}. `) + later;
    }
    if (focus === 'compare_wins') {
      if (b.wins > a.wins && b.mean < a.mean && usd(a.mean) !== usd(b.mean)) return prefix + tr(
        `後半${a.count}件で、今回の設定は${a.wins}勝、${name}は${b.wins}勝。勝率は上がりましたが、1回平均は${usd(a.mean)}から${usd(b.mean)}に下がりました。`,
        `Across ${a.count} later trades, ${name} won ${b.wins} against ${a.wins} for current settings. Despite the higher win rate, mean P&L fell from ${usd(a.mean)} to ${usd(b.mean)}.`);
      return prefix + tr(`後半${a.count}件では今回の設定が${a.wins}勝、${name}が${b.wins}勝。`,
        `Wins over ${a.count} later trades went from ${a.wins} with current settings to ${b.wins} with ${name}. `) + later;
    }
    if (focus === 'compare_exits') return prefix + exitInsight(a, b) + later;
    if (!b.changed) return prefix + tr(
      `後半${a.count}件では、今回の設定と${name}の決済時刻がすべて一致し、1回平均はどちらも${usd(a.mean)}でした。`,
      `Current settings and ${name} exited at the same time on all ${a.count} later trades. Both averaged ${usd(a.mean)} per trade.`);
    if (report.status === 'current') return prefix + tr(
      '前半は今回の設定を上回る条件がありませんでした。', 'No alternative beat current settings in the early sample. ') + later;
    const gap = alternative.training.mean - current.training.mean;
    if (b.mean < a.mean) return prefix + tr(
      `前半で選んだ候補は、今回の設定より1回平均が前半は${usd(gap, false)}高く、後半は${usd(a.mean - b.mean, false)}低くなりました。後半の候補の平均損益は${usd(b.mean)}です。`,
      `The early winner averaged ${usd(gap, false)} more per trade than current settings early on, then ${usd(a.mean - b.mean, false)} less in the later sample. Its later mean was ${usd(b.mean)}.`);
    const earlyLead = tr(`前半で選んだ候補は今回の設定より1回平均で${usd(gap)}でした。`,
      `The early winner beat current settings by ${usd(gap, false)} per trade in the early sample. `);
    return prefix + earlyLead + later;
  }
  return { input, render };
}
