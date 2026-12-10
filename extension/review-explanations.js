import { currentLanguage, tr } from './i18n.js';
import { decimal, numeric, textAmount, UNIT } from './decimal.js';
import { reviewUsd } from './review-money.js';

const abs = n => n < 0n ? -n : n;
const effectName = {
  size: tr('数量', 'Quantity'), entry: tr('入口価格', 'Entry price'), exit: tr('出口価格', 'Exit price'),
  cost: tr('費用', 'Costs'), residual: tr('決済集計・丸めの差', 'Settlement and rounding'),
};
const sign = n => n < 0n ? 'negative' : 'positive';
const cent = UNIT / 100n;

function personal(task, basis, facts, limit) {
  return { version: 2, task, locale: currentLanguage(), scope: 'personal', basis, facts, limits: [limit] };
}

// Classify the existing ledger attribution. An unavailable component cannot be
// replaced by zero. The original decimal delta is independent of display rounding.
export function planGap(row) {
  const tp = row.key === 'takeProfit';
  const title = tp ? tr('利確計画', 'Take-profit plan') : tr('損切計画', 'Stop-loss plan');
  const { planned, actual, delta } = row.net;
  const local = tr(
    `${title} ${reviewUsd(planned)}、実績 ${reviewUsd(actual)}、純損益差 ${reviewUsd(delta)}。`,
    `${title} ${reviewUsd(planned)} · Actual ${reviewUsd(actual)} · Net difference ${reviewUsd(delta)}.`
  );
  const result = {
    local, input: null,
    question: tr(`${title}との差はどこ？`, `What differs from the ${tp ? 'take-profit' : 'stop-loss'} plan?`),
    caveat: tr('この決済1件の比較です。', 'This comparison covers one closed position.'),
  };
  const keys = Object.keys(effectName);
  if (!keys.every(key => numeric(row.attribution?.[key])) || ![planned, actual, delta].every(numeric)) {
    result.caveat = tr('数量や費用を照合できないため、内訳の説明は保留です。',
      'The breakdown needs verified quantities and costs.');
    return result;
  }
  const effects = keys.map(key => ({ key, amount: decimal(row.attribution[key]) }))
    .filter(e => e.amount !== 0n).sort((a, b) => abs(a.amount) > abs(b.amount) ? -1 : abs(a.amount) < abs(b.amount) ? 1 : 0);
  const difference = decimal(delta);
  if (decimal(actual) - decimal(planned) !== difference || effects.reduce((total, e) => total + e.amount, 0n) !== difference)
    return result;
  const [first, second, third] = effects;
  const magnitude = e => reviewUsd(textAmount(abs(e.amount)));
  if (!second || abs(difference) < cent || abs(second.amount) < cent ||
      magnitude(first) === magnitude(second) || (third && magnitude(second) === magnitude(third))) return result;
  const offset = effects.some(e => sign(e.amount) !== sign(first.amount));
  const primary = first.key + '_largest_' + sign(first.amount);
  const secondary = second.key + '_' + sign(second.amount);
  result.input = personal('plan_gap', tp ? 'take_profit' : 'stop_loss', [
    difference < 0n ? 'net_below_plan' : 'net_above_plan', primary, secondary,
    offset ? 'offsetting_effects' : effects.length === 2 ? 'other_effects_zero' : 'other_effects_present',
  ], 'single_closed_position');
  const contribution = e => effectName[e.key] + ' ' + reviewUsd(textAmount(e.amount));
  const top = tr('絶対額で最大の項目は', 'Largest absolute impact · ') + contribution(first);
  result.local += ' ' + top + tr('。', '.');
  result.render = ({ focus, evidence }) => {
    const details = [top];
    if (evidence.includes(secondary)) details.push(contribution(second));
    if (offset) details.push(tr('逆向きの寄与あり', 'Includes offsetting effects'));
    if (effects.length > 2) details.push(tr('ほかの項目も影響', 'Other components also contribute'));
    const impacts = details.join(tr('、', ' · ')) + tr('。', '.');
    return focus === 'compare_effects' ? impacts + ' ' + local : local + ' ' + impacts;
  };
  return result;
}

export function pauseComparison(report, settlementBasis) {
  const rule = report.scenarios.either ? 'either' : report.scenarios.daily ? 'daily' : 'cooldown';
  const row = report.scenarios[rule];
  const { groups, avoided, forgone, difference } = row;
  const skipped = groups.hit.length;
  const base = { rule, question: tr('何を見送った？', 'What would have been skipped?'), input: null,
    caveat: tr('後続の取引と判定は固定した仮定です。', 'Later trades and classifications are held fixed.') };
  if (!row.assessed) return { ...base, local: tr('判定に必要な取引明細が不足しています。', 'Insufficient history to test the rule.') };
  const label = {
    either: tr('どちらかの条件', 'Either rule'), daily: tr('日次上限', 'Daily limit'), cooldown: tr('待機', 'Cooldown'),
  }[rule];
  const count = tr(`${label}で${report.count}件中${skipped}件を見送る仮定です。`,
    `${label} · ${skipped} of ${report.count} positions would be skipped.`);
  const costs = tr(`回避する損失は${reviewUsd(avoided, false)}、見送る利益は${reviewUsd(forgone, false)}です。`,
    `Losses avoided ${reviewUsd(avoided, false)} · Profits forgone ${reviewUsd(forgone, false)}.`);
  const net = tr(`実績との純損益差は${reviewUsd(difference)}です。`, `Net change vs. actual ${reviewUsd(difference)}.`);
  base.local = count + ' ' + costs;
  if (report.excluded || groups.held.length) {
    base.caveat += tr(' 損益・費用の未確認または判定保留の取引があるため、端末で集計だけを表示します。',
      ' Unverified amounts or unclassified positions keep this comparison on this device.');
    return base;
  }
  if (skipped < 10 || groups.clear.length < 10) {
    base.caveat += tr(' 見送りと該当なしが各10件以上そろうまでは、端末で集計だけを表示します。',
      ' A comparison needs at least 10 skipped and 10 unaffected positions.');
    return base;
  }
  if (decimal(avoided) <= 0n || decimal(forgone) <= 0n) return base;
  const delta = decimal(difference);
  base.input = personal('pause_replay', 'fixed_history', [
    skipped < 30 ? 'skipped_10_29' : 'skipped_30_plus', 'losses_avoided', 'profits_missed',
    delta < 0n ? 'net_worse' : delta > 0n ? 'net_better' : 'net_flat',
    settlementBasis || rule === 'cooldown' ? 'settlement_basis' : 'cash_basis',
  ], 'later_trades_fixed');
  base.render = ({ focus }) => focus === 'compare_net' ? [net, count, costs].join(' ') : [count, costs, net].join(' ');
  return base;
}
