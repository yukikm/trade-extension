import { currentLanguage, tr } from './i18n.js';
import { reviewUsd as usd } from './review-money.js';
import { explanationSpec, validExplanation } from './explanation-contract.js';

const sign = n => n > 0 ? 'positive' : n < 0 ? 'negative' : 'flat';
const band = count => count < 10 ? '5_9' : count < 30 ? '10_29' : '30_plus';

// Deliberately read only trainingRanked and .training. In particular, neither
// the presence of later fills nor the full-period eligibility list is a filter.
function finalists({ trainingRanked, rows }) {
  const ranked = trainingRanked.filter(i => {
    const row = rows[i]?.training;
    return Number.isSafeInteger(row?.count) && row.count >= 5 &&
      [row.mean, row.worst, row.winRate].every(Number.isFinite);
  });
  if (!ranked.length) return [];
  // Prefer positive means, then break-even. If all lost money, compare the
  // negative outcomes transparently. Keep the exact training leader first.
  const best = sign(rows[ranked[0]].training.mean);
  const candidates = ranked.filter(i => sign(rows[i].training.mean) === best);
  const chosen = new Set([candidates[0]]);
  for (const metric of ['worst', 'winRate', 'count']) {
    // Preserve the engine's early-only ordering on ties.
    const winner = candidates.reduce((a, b) => rows[b].training[metric] > rows[a].training[metric] ? b : a);
    chosen.add(winner);
  }
  return [...chosen];
}

function trainingFacts(rows) {
  return rows.flatMap((row, i) => {
    const key = 'option_' + (i + 1);
    const rank = metric => 1 + rows.filter(other => other[metric] > row[metric]).length;
    return [
      key + '_mean_' + sign(row.mean) + '_rank_' + rank('mean'),
      key + '_win_rank_' + rank('winRate') + '_worst_rank_' + rank('worst'),
      key + '_count_' + band(row.count) + '_rank_' + rank('count'),
    ];
  });
}

function rationale(row, reason, others) {
  const { mean, winRate, wins, count, worst } = row;
  const rate = (winRate * 100).toFixed(1) + '%';
  // Compare only against the finalists the model was shown. Cost amounts
  // and percentages are inserted here, never by the model.
  if (others.length) {
    const bestOther = key => Math.max(...others.map(other => other[key]));
    if (reason === 'prioritize_downside' && worst > bestOther('worst') && usd(worst) !== usd(bestOther('worst')))
      return tr(`前半で最も悪い1回の損益を重視しました。この条件は${usd(worst)}、他の候補は${usd(bestOther('worst'))}以下でした。`,
        `The worst early trade returned ${usd(worst)}, compared with ${usd(bestOther('worst'))} or less for every other finalist. `);
    if (reason === 'prioritize_win_rate' && winRate > bestOther('winRate') && rate !== (bestOther('winRate') * 100).toFixed(1) + '%')
      return tr(`前半の勝率が候補中で最も高い${rate}（${count}件中${wins}勝）だった点を重視しました。`,
        `This finalist had the highest early win rate at ${rate} (${wins} of ${count} trades). `);
    if (reason === 'prioritize_coverage' && count > bestOther('count'))
      return tr(`前半の試算件数を重視しました。他の候補は最大${bestOther('count')}件で、この条件では${count}件を検証できました。`,
        `The choice favored broader coverage with ${count} early trades versus at most ${bestOther('count')} for the other finalists. `);
    if (reason === 'prioritize_mean' && mean > bestOther('mean') && usd(mean) !== usd(bestOther('mean')))
      return tr(`前半${count}件の費用込みの1回平均が${usd(mean)}と、他の候補の最高値${usd(bestOther('mean'))}を上回った点を重視しました。`,
        `The mean P&L after costs was ${usd(mean)} across ${count} early trades, above the best other finalist at ${usd(bestOther('mean'))}. `);
  }
  if (reason === 'prioritize_downside') return tr(
    `前半${count}件で最も悪い1回の損益（${usd(worst)}）を重視しました。1回平均は${usd(mean)}です。`,
    `The choice prioritized the worst outcome (${usd(worst)}) over ${count} early trades. The mean was ${usd(mean)}. `);
  if (reason === 'prioritize_win_rate') return tr(
    `前半の勝率${rate}（${count}件中${wins}勝）を重視しました。費用込みで1回平均${usd(mean)}です。`,
    `The choice prioritized the early win rate of ${rate} (${wins} of ${count} trades). The mean after costs was ${usd(mean)}. `);
  if (reason === 'prioritize_coverage') return tr(
    `前半に${count}件の結果を確認できた点を重視しました。1回平均は${usd(mean)}です。`,
    `The choice prioritized sample size with ${count} early trades averaging ${usd(mean)}. `);
  return tr(
    `前半${count}件の費用込みの1回平均（${usd(mean)}）を重視しました。`,
    `The choice prioritized mean P&L after costs (${usd(mean)} across ${count} early trades). `);
}

function verification({ training, holdout, all }) {
  if (!holdout || holdout.count < 3 || !Number.isFinite(holdout.mean)) return tr(
    `後半は${holdout?.count ?? 0}件で、結果が続いたかは判断できません。`,
    `The later sample (${holdout?.count ?? 0} trades) is too small to tell whether the result continued.`);
  const { count, mean } = holdout;
  if (all?.count < 10) return tr(`全期間で${all.count}件しかなく、結果が続いたかは判断できません。`,
    `Only ${all.count} trades were available across both periods, too few to verify the result.`);
  if (training.mean > 0 && mean <= 0) return tr(
    `後半${count}件は1回平均${usd(mean)}で、前半の利益は続きませんでした。`,
    `The early profit did not persist. The later ${count} trades averaged ${usd(mean)}.`);
  return tr(`後半${count}件${training.mean > 0 ? 'も' : 'は'}1回平均${usd(mean)}でした。`,
    `The later ${count} trades averaged ${usd(mean)}.`);
}

export function strategyInsights(report) {
  const shortlist = finalists(report);
  const input = shortlist.length ? {
    version:2, locale:currentLanguage(), task:'strategy_select', scope:'public', basis:'early_period',
    facts:trainingFacts(shortlist.map(i => report.rows[i].training)), limits:['training_only'],
  } : null;
  const spec = explanationSpec(input);
  function select(reply) {
    return spec && validExplanation(input, reply) ? shortlist[spec.focus.indexOf(reply.focus)] : null;
  }
  function render(reply) {
    const index = select(reply);
    if (index == null) return '';
    const row = report.rows[index];
    const warning = row.training.mean > 0 ? '' : tr('前半に利益が出た候補はありません。',
      'No finalist was profitable in the early sample. ');
    const others = shortlist.filter(i => i !== index).map(i => report.rows[i].training);
    return warning + rationale(row.training, reply.next, others) + verification(row);
  }
  return { input, shortlist, select, render };
}
