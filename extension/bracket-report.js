import { currentLanguage, ready, tr } from './i18n.js';
import { publicFundamentals as hosted } from './fundamentals-endpoint.js';
import { reviewUsd as usd } from './review-money.js';
import { validExplanation } from './explanation-contract.js';
import { takeOrderView, matchesOrderView } from './pretrade-explanations.js';
import { unpackEvidence } from './plan-evidence.js';
import { replay } from './analysis.js';
import { searchBrackets } from './bracket-search.js';
import { bracketInsights, contrastIndex } from './bracket-insights.js';

function el(tag, text = '', cls = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}
function group(tag, cls, ...children) {
  const node = el(tag, '', cls);
  node.append(...children);
  return node;
}
const pct = new Intl.NumberFormat('en-US', {maximumFractionDigits:12, useGrouping:false});
const percent = value => pct.format(value) + '%';
const rate = stats => stats.count ? percent(Math.round(stats.winRate * 1000) / 10) : '—';
const number = text => el('span', text, 'num');
const amount = value => el('span', usd(value), 'num ' + (value > 0 ? 'gain' : value < 0 ? 'loss' : ''));
const pair = row => row.exitMode === 'time' ? tr('時間のみ','Time only')
  : percent(row.targetPct) + ' / ' + percent(row.stopPct);
const rule = row => row.exitMode === 'time' ? tr('時間で決済','Timed exit')
  : tr('利確 ' + percent(row.targetPct) + '・損切 ' + percent(row.stopPct),
    'Target ' + percent(row.targetPct) + ' · Stop ' + percent(row.stopPct));
const note = text => el('p', text, 'note');
const count = n => tr(n + '件', n + (n === 1 ? ' trade' : ' trades'));
function table(labels, rows, title) {
  const header = group('tr', '', ...labels.map(label => {
    const th = el('th',label);
    th.scope = 'col';
    return th;
  }));
  const body = el('tbody');
  for (const [label, ...values] of rows) {
    const th = group('th', '', label);
    th.scope = 'row';
    body.append(group('tr', '', th, ...values.map(value => group('td','',value))));
  }
  const result = group('table','',group('thead','',header),body);
  result.setAttribute('aria-label',title);
  return result;
}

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

function addInsight(box, report, grid, breakdown) {
  const { input, render } = bracketInsights(report);
  if (!input) return;
  let port;
  const stop = () => {
    const previous = port;
    port = null;
    previous?.disconnect();
  };
  window.addEventListener('pagehide', stop, { once:true });
  function retry() {
    stop();
    const button = el('button', tr('AI解説を再試行','Retry AI explanation'));
    button.onclick = e => { if (e.isTrusted && !port) compare(); };
    box.replaceChildren(note(tr('AI解説を取得できませんでした。試算結果はそのまま確認できます。',
      'AI explanation unavailable. The simulation results are still available.')), button);
  }
  function compare() {
    box.replaceChildren(note(tr('AIが前半と後半の違いを確認中…','AI is checking the two periods…')));
    const generation = crypto.randomUUID();
    try {
      const channel = port = chrome.runtime.connect({name:'perp-explanation-v2'});
      channel.onDisconnect.addListener(() => { if (port === channel) retry(); });
      channel.onMessage.addListener(reply => {
        if (port !== channel) return;
        if (reply?.op !== 'result' || reply.generation !== generation ||
            !validExplanation(input,reply.explanation)) return retry();
        stop();
        // Prioritize the evidence chosen by the model without duplicating
        // controls or moving a disclosure the reader has already opened.
        if (reply.explanation.next === 'open_exits' && !grid.open && !breakdown.open &&
            !grid.contains(document.activeElement) && !breakdown.contains(document.activeElement)) grid.before(breakdown);
        box.replaceChildren(group('div','ai-result',el('strong',tr('AI解説','AI insight')),
          el('p',render(reply.explanation))));
      });
      channel.postMessage({op:'compare', generation, input});
    } catch { retry(); }
  }
  compare();
}

function renderReport(main, report, options, receipt) {
  const { side, signalMode, holdMinutes } = options;
  const entry = signalMode === 'hourly' ? tr('直近72時間の毎時00分','Hourly over 72h') : signalMode === 'similar'
    ? tr('似た相場','Similar setups') : tr('値動きの条件','Price move');
  const badge = [receipt.symbol, side === 'long' ? tr('ロング','Long') : tr('ショート','Short'),
    entry, tr('最長' + holdMinutes + '分',holdMinutes + ' min max')].join(' · ');
  main.replaceChildren(note(badge),el('p',tr('利確・損切 ' + report.rows.length + '通り · 共通' + count(report.common),
    report.rows.length + ' exit settings · ' + count(report.common) + ' in common'),'eyebrow'), historicalSummary(report));
  const gridBox = grid(report), breakdown = evidence(report, options);
  const insight = el('div','','insight');
  insight.setAttribute('role','status');
  if (report.status !== 'insufficient') main.append(validation(report),insight);
  const warning = report.overlaps ? tr('保有時間が重なる取引があります。','Holding periods overlap. ') : '';
  main.append(note(warning + tr('過去の試算です。少数の取引では結果が大きく変わります。',
    'Historical simulation. Small samples can produce unstable results.')));
  if (report.common) main.append(gridBox);
  main.append(breakdown);
  if (hosted && receipt.compareNow && report.status !== 'insufficient') addInsight(insight,report,gridBox,breakdown);
}

function style(href) {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  return new Promise((resolve,reject) => {
    link.onload = resolve;
    link.onerror = reject;
    document.head.append(link);
  });
}

export async function openBracketReport(url, notify) {
  await Promise.all([ready, style('panel-detail.css'), style('bracket-report.css')]);
  document.documentElement.lang = currentLanguage();
  document.title = tr('利確・損切の比較','Compare exits');
  const main = el('main');
  main.id = 'bracket-report';
  main.tabIndex = -1;
  main.setAttribute('aria-label',document.title);
  document.body.replaceChildren(main);
  document.body.hidden = false;
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) notify('close');
  });
  main.append(el('p',tr('同じ局面で利確幅と損切幅を変えて試算中…','Testing exits on the same entries…')));
  notify('ready');
  const fail = () => main.replaceChildren(el('h1',tr('もう一度試算してください','Refresh the simulation')),
    el('p',tr('条件が変わったか、試算の有効期限が切れました。戻って比較をやり直してください。',
      'The settings changed or the simulation expired. Go back and compare again.')));
  try {
    const get = key => url.searchParams.get(key);
    const receipt = await takeOrderView(get('order'),get('venue'),get('symbol'));
    if (!receipt?.explain || !receipt.brackets) return fail();
    const { market, asOf } = receipt.brackets;
    const data = JSON.parse(await unpackEvidence(market));
    if (data.until !== asOf || data.exchange !== receipt.venue || data.symbol !== receipt.symbol) return fail();
    const options = { ...receipt.values, asOf, spot:data.spot, perp:data.perp, priceBasis:data.priceBasis };
    const baseline = replay(options);
    if (!matchesOrderView(receipt,baseline)) return fail();
    const report = searchBrackets(options, baseline);
    if (Date.now() >= receipt.until || !main.isConnected) return fail();
    renderReport(main,report,options,receipt);
    main.focus({preventScroll:true});
  } catch {
    main.replaceChildren(el('h1',tr('比較を完了できませんでした','Comparison unavailable')),
      el('p',tr('戻って市場データを更新してください。','Go back and refresh market data.')));
  }
}
