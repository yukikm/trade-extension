import { tr } from './i18n.js';
import { reviewUsd as usd } from './review-money.js';
import { searchBrackets } from './bracket-search.js';
import { contrastIndex } from './bracket-insights.js';
import { el, group, number, amount, rule, pair, rate, percent, note, count, table } from './report-elements.js';

function historicalSummary(report) {
  const { rows, common, status, retrospective, retrospectiveTies } = report;
  const current = rows[0], best = rows[retrospective];
  const summary = el('section');
  summary.id = 'bracket-summary';
  if (status === 'insufficient') {
    summary.append(el('h1',tr('比較できる取引が足りません','Too few comparable trades')),
      el('p',tr('今回の' + report.evaluated + '件のうち、全条件で比較できるのは' + common + '件です。',
        'Only ' + common + ' of ' + report.evaluated + ' entries can be priced for all settings.')),
      note(tr('共通10件以上、前半5件以上、後半3件以上が必要です。5分足で利確と損切の順序が分からない場合や価格が欠けた場合は除外します。',
        'Requires 10 shared trades with at least 5 early and 3 later. Missing prices and ambiguous target/stop order within a candle are excluded.')),
      el('p',tr('戻って保有時間や、過去の局面の選び方を変えてみてください。','Go back and change the holding period or entry rule.')));
    return summary;
  }
  const positive = rows.filter(row => row.all.total > 0).length;
  const both = rows.filter(row => row.training.total > 0 && row.holdout.total > 0).length;
  const same = status === 'unchanged';
  const isCurrent = retrospective === 0;
  const heading = same ? tr('幅を変えても損益は同じでした','All settings returned the same P&L')
    : !positive ? tr('利益が出た条件はありません','No setting was profitable')
    : isCurrent ? tr('今回の設定が全期間で最高でした','Your settings led over the full period')
    : tr(positive + '通りで利益が出ました',positive + ' profitable settings');
  summary.append(el('h1',heading));
  if (!same) {
    const label = !positive ? tr('損益が最も高かった条件','Highest net result') : tr('全期間の平均損益が最高','Highest average over the full period');
    const tie = retrospectiveTies > 1 ? tr(' · 同率' + retrospectiveTies + '通り',' · ' + retrospectiveTies + ' tied') : '';
    summary.append(group('div','leader',note(label + tie),el('strong',rule(best))));
  }
  const compared = isCurrent ? [current] : [current,best];
  const metric = (label,get) => [label, ...compared.map(get)];
  const comparisons = table([tr('費用込み','After costs'),tr('今回','Current'), ...(!isCurrent ? [tr('全期間の最高','Full-period best')] : [])],[
    metric(tr('利確 / 損切','Target / stop'),row => number(pair(row))),
    metric(tr('1回平均','Avg. P&L'),row => amount(row.all.mean)),
    metric(tr('勝率','Win rate'),row => number(rate(row.all) + ' (' + row.all.wins + '/' + common + ')')),
    metric(tr('最も悪い1回','Worst trade'),row => amount(row.all.worst)),
  ],tr('今回と全期間の比較','Full-period comparison'));
  summary.append(comparisons);
  if (!isCurrent) {
    const change = best.all.mean - current.all.mean;
    const timing = best.all.changed;
    summary.append(el('p',tr('決済のタイミングが' + timing + '件変わり、1回平均が' + usd(change,false) + '改善しました。',
      'Exit timing changed for ' + timing + ' trades. Average P&L improved by ' + usd(change,false) + '.')));
  }
  if (!same) summary.append(note(tr('前半と後半の両方でプラスになったのは' + both + '通りです。全期間の最高値は結果を見てから選んでいます。',
    both + ' settings were profitable in both periods. The full-period leader was chosen in hindsight.')));
  return summary;
}

function validation(report) {
  const { rows, candidate, ties, status } = report;
  const winner = rows[candidate], current = rows[0];
  const box = el('section','', 'validation');
  const outcome = winner.holdout.total > 0 ? tr('後半はプラス','Profitable later')
    : winner.holdout.total < 0 ? tr('後半はマイナス','Lost money later') : tr('後半は損益ゼロ','Broke even later');
  box.append(el('h2', tr('前半だけで条件を選んだら？','What if we chose using only earlier trades?')));
  if (status !== 'unchanged') {
    const title = candidate === 0 ? tr('今回の設定','Current settings') : rule(winner);
    box.append(el('p',title + (ties > 1 ? tr('（同率' + ties + '通り）',' (' + ties + ' tied)') : ''),'pick'));
  }
  const stage = (key, label) => group('div','',note(label + ' · ' + count(winner[key].count)),amount(winner[key].mean));
  box.append(group('div','periods',stage('training',tr('前半','Earlier')),el('span','→'),stage('holdout',tr('後半','Later'))),
    note(tr('費用込みの1回平均。','Average after costs. ') + outcome +
      (candidate !== 0 ? tr('。今回の設定の後半は',' · Current settings later ') + usd(current.holdout.mean) : '')));
  return box;
}

function evidence(report, options) {
  const current = report.rows[0], alt = report.rows[contrastIndex(report)];
  const details = group('details','',el('summary',tr('決済の内訳と試算方法','Exit counts and calculation')));
  if (alt && report.status !== 'unchanged') {
    const col = key => [number(String(current.holdout[key])),number(String(alt.holdout[key]))];
    details.append(note(tr('後半の決済理由 · 比較条件は','Later exits · Alternative ') + rule(alt)),
      table([tr('後半','Later'),tr('今回','Current'),tr('比較条件','Alternative')],[
        [tr('利確に到達','Target hit'),...col('target')],[tr('損切に到達','Stop hit'),...col('stop')],
        [tr('時間切れ','Timed out'),...col('time')],
      ],tr('後半の決済理由','Later exit triggers')));
  }
  const time = t => new Date(t).toISOString().slice(5,16).replace('T',' ');
  const { feeBps, slippageBps, carryBpsPerHour } = options;
  details.append(
    note(tr('試算の基準時刻 ', 'Simulation cutoff ') + time(options.asOf) + ' UTC'),
    note(tr('元本を毎回','Fixed notional ') + usd(options.notional,false) +
      tr('に固定。片道の手数料',' · Per-side fee ') + percent(feeBps/100) +
      tr('、滑り',' · Slippage ') + percent(slippageBps/100) +
      tr('、保有費用は1時間あたり',' · Hourly carry ') + percent(carryBpsPerHour/100)),
    note(tr('利確幅と損切幅は入力値の0.25、0.5、1、1.5、2倍で試算。5分足で到達を確認し、次の足の始値で決済します。同じ足で両方に触れた場合や、価格が欠けた場合は全条件から除外します。',
      'Each distance is tested at 0.25, 0.5, 1, 1.5 and 2 times its input. A trigger on a 5-minute candle exits at the next open. Dual triggers and missing prices exclude that entry for every setting.')),
    note(tr('前半は期間の最初の約7割。後半の判定開始は','The first 70% of the window selects the highest mean. Later signals start at ') +
      time(report.holdoutStart) + tr(' UTC。前半の平均損益が同じなら今回に近い条件を優先します。',' UTC. Ties favor settings nearest to yours.')),
    note(tr('今回の試算からの除外 ','Additional exclusions ') + report.excluded + tr('件。期間をまたぎ全期間のみに含めた取引 ','. Trades crossing the split, counted only in the full period ') + count(report.crossing)));
  if (options.priceBasis === 'oracle') details.append(note(tr('オラクル価格で全量決済できると仮定しています。','Assumes full fills at the oracle price.')));
  return details;
}

function grid(report) {
  const { rows, ranked } = report;
  const body = ranked.map(i => {
    const row = rows[i];
    return [number(pair(row)), ...['training','holdout','all'].map(key => amount(row[key].mean))];
  });
  const title = tr('全' + rows.length + '通りの損益を見る','See all ' + rows.length + ' settings');
  const values = table([tr('利確 / 損切','Target / stop'),tr('前半','Early'),tr('後半','Later'),tr('全期間','All')],body,title);
  const original = values.tBodies[0].rows[ranked.indexOf(0)];
  original.className = 'current';
  original.cells[0].append(el('small',tr('今回','Current')));
  const result = group('details','',el('summary',title));
  const filters = [
    [tr('全条件','All'), () => true],
    [tr('全期間プラス','Net profit'), row => row.all.total > 0],
    [tr('両期間プラス','Both periods'), row => row.training.total > 0 && row.holdout.total > 0],
  ];
  if (report.status !== 'insufficient' && report.status !== 'unchanged' && rows.some(filters[1][1])) {
    const controls = el('div','','filters');
    controls.setAttribute('role','group');
    controls.setAttribute('aria-label',tr('利益が出た条件に絞る','Filter profitable settings'));
    for (const [name, matches] of filters) {
      const n = rows.filter(matches).length;
      if (!n) continue;
      const button = el('button', name + ' (' + n + ')');
      button.setAttribute('aria-pressed',String(!controls.childElementCount));
      button.onclick = () => {
        for (const control of controls.children) control.setAttribute('aria-pressed',String(control === button));
        ranked.forEach((index,i) => { values.tBodies[0].rows[i].hidden = !matches(rows[index]); });
      };
      controls.append(button);
    }
    result.append(controls);
  }
  result.append(note(tr('前半の1回平均が高い順 · 費用込み','Sorted by earlier average P&L after costs')),values);
  result.id = 'bracket-grid';
  return result;
}

// Keep the matched 25-pair experiment available without another API call.
export function bracketComparison(options, baseline) {
  const box = group('details','',el('summary',tr('利確・損切だけを変えた結果','Change only the target and stop')));
  box.id = 'bracket-only';
  box.addEventListener('toggle', () => {
    if (!box.open || box.children.length > 1) return;
    const report = searchBrackets(options,baseline);
    box.append(note(tr('今回と同じ売買方向・入口・保有時間で比較。共通' + count(report.common),
      'Same direction, entry and holding limit as your settings · ' + count(report.common) + ' in common.')),
      historicalSummary(report));
    if (report.status !== 'insufficient') box.append(validation(report));
    if (report.common) box.append(grid(report));
    box.append(evidence(report,options));
  });
  return box;
}
