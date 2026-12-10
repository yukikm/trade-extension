import { tr } from './i18n.js';
import { streakDepths } from './streaks.js';
import { lossComparison, lossScope } from './loss-comparison.js';
import { el, button, table, choice, pnl } from './review-elements.js';
import { reviewUsd } from './review-money.js';
import { mountExplanation } from './explanation-ui.js';

const label = {
  after: tr('連敗後', 'After losses'), control: tr('連敗後以外', 'Other entries'),
  open_median: tr('損失の中央値を見る', 'View median losses'),
  open_periods: tr('前半と後半を比べる', 'Compare periods'),
  open_size_band: tr('同じ元本帯で比べる', 'Compare similar notionals'),
};
const date = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function summaryTable(groups, median = false) {
  const grid = table([
    tr('比較対象', 'Group'), tr('件数', 'Positions'), tr('平均純損益', 'Mean net P&L'),
    tr('下位10%平均', 'Worst 10% avg.'), tr('損失件数', 'Losses'),
    tr('損失のみの平均', 'Mean losing trade'), ...(median ? [tr('損失のみの中央値', 'Median losing trade')] : []),
  ], groups.flatMap(([period, pair]) => ['after', 'control'].map(key => {
    const { count, losses, exact } = pair[key];
    return [period + label[key], count, pnl(exact.mean), pnl(exact.tailMean), losses, pnl(exact.lossMean),
      ...(median ? [pnl(exact.lossMedian)] : [])];
  })));
  grid.querySelector('table').dataset.lossComparison = '';
  return grid;
}

function explanation(report) {
  const { overall: { after, control }, reversal, input } = report;
  const values = key => [reviewUsd(after.exact[key]), reviewUsd(control.exact[key])].join(' / ');
  const direction = {
    larger: tr('連敗後の方が大きい', 'larger after losses'),
    smaller: tr('連敗後の方が小さい', 'smaller after losses'),
    similar: tr('同程度', 'similar'),
  };
  const mean = tr(`損失取引の平均 ${values('lossMean')}`, `Mean losing trade ${values('lossMean')}`);
  const median = tr(`損失取引の中央値 ${values('lossMedian')}`, `Median losing trade ${values('lossMedian')}`);
  const period = reversal ? tr('期間によって差の向きが逆です。', 'The direction reverses across periods.')
    : report.periods.some(p => !p.trend) ? tr('一部の期間で比較できません。', 'Some periods lack comparable losses.')
    : tr('期間別に差の逆転は見られません。', 'No reversal observed across periods.');
  const order = tr('連敗後 / 連敗後以外の順で、', 'After losses / other entries · ');
  const format = (a, b) => order + a + tr('、', ' · ') + b + tr('。', '.');
  return {
    question: tr('連敗後はいつもより損失が大きい？', 'Are losses larger after a losing streak?'),
    input,
    local: format(tr(`全件の平均 ${values('mean')}`, `Overall mean ${values('mean')}`), mean),
    caveat: report.incomplete ? tr('損益・費用または決済順を確認できない取引があるため、端末で集計だけを表示します。',
      'Unverified P&L, costs or settlement order keep this comparison on this device.')
      : !input ? tr('両群に損失取引が各10件以上そろうまでは、端末で集計だけを表示します。',
      'Local statistics only until both groups have at least 10 losing trades.')
      : period + ' ' + tr('この観測期間に限った比較です。', 'Applies only to this observation period.'),
    render({ focus }) {
      const comparison = format(
        mean + ' (' + direction[report.overall.trend] + ')',
        median + ' (' + direction[report.overall.median] + ')'
      );
      if (focus === 'compare_median') return format(
        median + ' (' + direction[report.overall.median] + ')',
        mean + ' (' + direction[report.overall.trend] + ')'
      );
      if (focus === 'compare_periods') {
        const parts = report.periods.map(p => direction[p.trend] ?? tr('判定保留', 'unavailable'));
        return tr(`前半は${parts[0]}、後半は${parts[1]}。`, `First half · ${parts[0]}. Second half · ${parts[1]}. `) + comparison;
      }
      return comparison;
    },
  };
}

function scopeLabel(p) {
  const side = p.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short');
  const fees = p.settlementSource ?? (p.native ? tr('取引所履歴', 'Exchange history') : tr('取込明細', 'Imported fills'));
  return [p.marketName ?? p.symbol, side, fees].join(' · ');
}

export function createLossReview({ demo }) {
  const panel = el('details', null, 'review-help loss-comparison');
  const controls = el('div', null, 'review-tools'), result = el('div');
  panel.append(el('summary', tr('詳しく振り返る · 連敗後の損失', 'Detailed review · Losses after a losing streak')), controls, result);
  let positions = [], sample = [], scope, depth = 2;

  function render() {
    result.replaceChildren();
    controls.replaceChildren();
    if (!panel.open || !sample.length) return;
    const groups = new Map(sample.map(p => [lossScope(p), p]));
    if (!groups.has(scope)) scope = groups.keys().next().value;
    controls.append(
      choice(tr('比較する銘柄・方向・費用基準', 'Market, side and cost basis'),
        [...groups].map(([id, p]) => [id, scopeLabel(p)]), scope, value => { scope = value; draw(); }),
      choice(tr('連敗の長さ', 'Consecutive losses'), streakDepths.map(n => [String(n), n + tr('回以上', '+')]),
        String(depth), value => { depth = Number(value); draw(); })
    );
    function draw() {
      const position = groups.get(scope);
      const report = lossComparison({ positions, sample, depth, scope });
      const { overall, band, periods, start, end, midpoint, excluded } = report;
      result.replaceChildren(el('small', tr(
        `同じ口座・銘柄・方向・費用基準で、各入口の直前までに確定した決済から判定します。履歴不足・同時刻・費用不明などの除外 ${excluded}件。`,
        `Uses closes known before each entry on the same account, market, side and cost basis. Excluded ${excluded} for short history, ties or incomplete values.`
      )));
      if (position.native && position.venue === 'gmtrade')
        result.append(el('p', tr('GMTradeの取引純損益（4費目）のみを比較します。口座全体の損益は対象外です。',
          'Uses GMTrade trade net P&L with four verified costs. Account-wide P&L is excluded.')));
      if (start == null) {
        result.append(el('p', tr('集計保留。対象期間を広げるか、決済履歴を更新してください。',
          'No classified entries. Expand the period or refresh closed positions.')));
        return;
      }
      result.append(el('p', tr(`決済期間 ${date(start)} ～ ${date(end)} UTC。損失額の差が0.01 USD以内なら同程度と判定します。`,
        `Closes ${date(start)} – ${date(end)} UTC. Losses within 0.01 USD are classified as similar.`)),
        summaryTable([['', overall]]));
      const output = el('div'), actions = el('div', null, 'review-tools');
      output.setAttribute('aria-live', 'polite');
      function open(next = 'open_median') {
        const heading = el('h4', label[next]);
        output.replaceChildren(heading);
        if (next === 'open_periods') output.append(
          el('small', tr(`決済時刻で前後に二分。前半の終了は${new Date(midpoint).toISOString()}です。`,
            `Split at the midpoint of the close times. First half ends at ${new Date(midpoint).toISOString()}.`)),
          summaryTable([[tr('前半 · ', 'First half · '), periods[0]], [tr('後半 · ', 'Second half · '), periods[1]]]));
        else if (next === 'open_size_band' && band) output.append(
          el('small', tr(`入口の合計元本が${band.min} USD以上、${band.max} USD未満。2倍刻みで、両群の少ない側の件数が最も多い帯を使用します。`,
            `Total entry notional from ${band.min} USD to under ${band.max} USD. Uses the doubling band with the largest smaller group.`)),
          summaryTable([['', band]], true));
        else output.append(summaryTable([['', overall]], true));
        heading.tabIndex = -1;
        heading.focus();
      }
      mountExplanation(result, { ...explanation(report), open, replay: demo,
        source: demo ? tr('連敗後の損失', 'Losses after streaks') : tr('取込実績', 'Imported results') });
      for (const next of ['open_median', 'open_periods', ...(band ? ['open_size_band'] : [])])
        actions.append(button(label[next], () => open(next)));
      result.append(actions, output);
    }
    draw();
  }
  panel.addEventListener('toggle', render);
  return { panel, update(history, rows) {
    positions = history;
    sample = rows;
    render();
  } };
}
