import { currentLanguage, ready, tr } from './i18n.js';
import { publicFundamentals as hosted } from './fundamentals-endpoint.js';
import { reviewUsd as usd } from './review-money.js';
import { validExplanation } from './explanation-contract.js';
import { takeOrderView, matchesOrderView } from './pretrade-explanations.js';
import { unpackEvidence } from './plan-evidence.js';
import { replay } from './analysis.js';
import { searchStrategies } from './strategy-search.js';
import { strategyInsights } from './strategy-insights.js';
import { bracketComparison } from './bracket-report.js';
import { el, group, number, amount, rule, pair, rate, percent, note, count, table } from './report-elements.js';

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

export async function openStrategyReport(url, notify) {
  await Promise.all([ready, style('panel-detail.css'), style('bracket-report.css')]);
  document.documentElement.lang = currentLanguage();
  document.title = tr('売買条件の比較','Compare strategies');
  const main = el('main');
  main.id = 'bracket-report';
  main.tabIndex = -1;
  main.setAttribute('aria-label',document.title);
  document.body.replaceChildren(main);
  document.body.hidden = false;
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) notify('close');
  });
  main.append(el('p',tr('ロングとショートで、入る時刻・保有時間・利確・損切を変えて試算中…','Testing both directions, entry times, holding limits, targets and stops…')));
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
    const report = searchStrategies(options, baseline);
    if (Date.now() >= receipt.until || !main.isConnected) return fail();
    renderReport(main,report,options,receipt,baseline);
    main.focus({preventScroll:true});
  } catch {
    main.replaceChildren(el('h1',tr('比較を完了できませんでした','Comparison unavailable')),
      el('p',tr('戻って市場データを更新してください。','Go back and refresh market data.')));
  }
}

const sideName = side => side === 'long' ? tr('ロング','Long') : tr('ショート','Short');
const minutes = n => tr(n + '分',n + ' min');
const limit = n => tr('最長' + n + '分',n + ' min max');
const timeOf = t => new Date(t).toISOString().slice(5,16).replace('T',' ');
const cash = (n, css) => group('span', css, amount(n));
const profitable = row => row.all.total > 0;
const both = row => row.training.total > 0 && row.holdout.total > 0;
function entry(delay, mode) {
  const value = String(delay).padStart(2,'0');
  if (mode === 'hourly') return tr('毎時' + value + '分',':' + value + ' hourly');
  if (mode === 'quarterHourly') return delay ? tr('基準の' + delay + '分後','+' + delay + ' min') : tr('15分ごと','Every 15 min');
  return delay ? tr('元の時刻から' + delay + '分後','+' + delay + ' min') : tr('元の時刻','As set');
}
function setup(row, mode) {
  const line = [sideName(row.side), entry(row.delayMinutes,mode), limit(row.holdMinutes)].join(' · ');
  return group('div','strategy-pick',el('strong',line), el('span',rule(row)));
}

// A different entry or a later exit may use candles that were missing in the
// original simulation. Only make a paired comparison on shared signal times.
function matched(shared) {
  if (!shared) return note(tr('今回の設定と共通の取引はありません。','No entries in common with your current settings.'));
  const message = tr('共通' + count(shared.count) + 'の1回平均','Matched signals · ' + count(shared.count) + ', average P&L');
  return group('div','matched',note(message),group('span','',tr('今回 ','Current '),amount(shared.current.mean),
    el('span',' → '),tr('全期間の最高 ','Best '),amount(shared.candidate.mean)));
}

// Change one dimension at a time. A different comparison may have a
// different set of tradable signals, so show both means and the paired count.
function differences(report, mode) {
  const {rows, current, retrospective} = report;
  const picked = rows[retrospective], base = rows[current];
  const dimensions = [
    ['side',tr('方向','Direction'),sideName],
    ['delayMinutes',tr('入口','Entry'),n => entry(n,mode)],
    ['holdMinutes',tr('保有','Hold'),minutes],
    ['targetPct',tr('利確','Target'),percent],
    ['stopPct',tr('損切','Stop'),percent],
  ];
  const changes = [];
  for (const [key, name, format] of dimensions) {
    if (picked[key] === base[key] || base[key] == null || picked[key] == null) continue;
    const index = rows.findIndex(row => row.exitMode === picked.exitMode &&
      dimensions.every(([field]) => row[field] === (field === key ? base : picked)[field]));
    const shared = report.compare(retrospective,'all',index);
    if (!shared) continue;
    const line = format(base[key]) + ' → ' + format(picked[key]);
    changes.push([group('div','',el('strong',name),note(line)),number(count(shared.count)),
      amount(shared.current.mean),amount(shared.candidate.mean)]);
  }
  if (!changes.length) return [];
  const title = tr('どの変更が効いた？','What made a difference?');
  const box = group('details','differences',el('summary',title),
    note(tr('全期間の最高条件を基準に、1項目だけ変えて比較。各行で両方を試せた局面の1回平均です。',
      'Hold the other settings at the overall best. Each row compares average net P&L on signals tradable both ways.')),
    table([tr('変更点','Change'),tr('共通','Shared'),tr('変更前','Before'),tr('変更後','After')],changes,title));
  return [box];
}

function summary(report, mode, evaluated) {
  const { rows, current, eligible, retrospective, retrospectiveTies } = report;
  const result = group('details','',el('summary',tr('検証の内訳','Test details')));
  result.id = 'strategy-summary';
  result.append(note(tr(rows.length + '通りを試算、' + eligible.length + '通りを集計',
    rows.length + ' tested, ' + eligible.length + ' with enough trades')),splitNote());
  if (!eligible.length) {
    result.append(el('h2',tr('比較できる取引が足りません','Too few trades to compare')),
      note(tr('全期間10件、前半5件、後半3件以上を満たす条件がありません。',
        'No setting had 10 trades overall, 5 early and 3 later.')));
    return result;
  }
  const total = eligible.filter(i => profitable(rows[i])).length;
  const consistent = eligible.filter(i => both(rows[i])).length;
  const best = rows[retrospective], base = rows[current];
  const same = current === retrospective;
  result.append(el('h2',tr('全期間の結果','Full period') + ' · ' + (total
    ? tr(total + '通りで利益', total + ' profitable setups')
    : tr('利益が出た条件はありません','No profitable settings'))));
  const label = same ? tr('今回の設定が全期間で最高','Your settings led overall')
    : tr('全期間で1回平均が最高','Highest average over the full period');
  const tied = retrospectiveTies > 1 ? tr(' · 同率' + retrospectiveTies + '通り',' · ' + retrospectiveTies + ' tied') : '';
  result.append(note(tr('前半・後半ともにプラスは' + consistent + '通り。以下は全期間の結果を見てから選んだ条件です。',
    consistent + ' profitable in both periods. The full-period leader below was selected in hindsight.')),
    group('div','leader',note(label + tied),setup(best,mode)));
  if (best.all.excluded) {
    const {count:n,missingBar,gap,ambiguous,pending,cost} = best.all;
    const excluded = [[missingBar,tr('価格不足','missing prices')],[pending,tr('未確定','pending')],
      [gap + ambiguous,tr('経路不明','unclear path')],[cost,tr('費用不明','unknown costs')]]
      .filter(([n]) => n).map(([n,label]) => tr(label + count(n),n + ' ' + label));
    result.lastElementChild.append(note(tr(report.signals + '局面のうち' + count(n) + 'で試算',
      count(n) + ' priced from ' + report.signals + ' signals') + ' · ' + excluded.join(' / ')));
  }
  const compared = same ? [base] : [base,best];
  const metric = (name, get) => [name, ...compared.map(get)];
  result.append(table([tr('費用込み','Net of costs'),tr('今回','Current'), ...(same ? [] : [tr('全期間の最高','Overall best')])],[
    metric(tr('方向 / 入口','Side / entry'),row => sideName(row.side) + ' · ' + entry(row.delayMinutes,mode)),
    metric(tr('最長保有','Max hold'),row => minutes(row.holdMinutes)),
    metric(tr('利確 / 損切','Target / stop'),row => number(pair(row))),
    metric(tr('1回平均','Avg. P&L'),row => cash(row.all.mean,'key-amount')),
    metric(tr('勝率','Win rate'),row => number(row.all.count ? rate(row.all) + ' (' + row.all.wins + '/' + row.all.count + ')' : '—')),
    metric(tr('最も悪い1回','Worst trade'),row => amount(row.all.worst)),
  ],tr('今回の設定と、全期間の結果を見て選んだ条件','Current settings and retrospective result')));
  if (evaluated > base.all.count) result.append(note(
    tr('今回の設定は' + evaluated + '件中' + count(base.all.count) + 'を集計。早く決済した取引も、保有上限の時刻の足が確定してから比較します。',
      'Included ' + base.all.count + ' of ' + evaluated + ' current trades. Even early exits wait for the candle at the holding limit to close.')));
  if (!same) {
    const shared = report.compare(retrospective);
    if (best.delayMinutes !== base.delayMinutes || best.all.count !== base.all.count ||
        shared?.count !== base.all.count) result.append(matched(shared));
    result.append(...differences(report,mode));
  }
  return result;
}

function verdict(row) {
  const a = row.training.total, b = row.holdout.total;
  if (row.holdout.count < 3 || row.all.count < 10)
    return tr('検証件数が足りません','Too few trades to validate');
  if (b > 0) return a > 0 ? tr('後半もプラス','Profitable in both periods') : tr('後半はプラス','Profitable later');
  return b < 0 ? tr('後半はマイナス','Lost money later') : tr('後半は損益ゼロ','Broke even later');
}

// Assess the selected setup on the same signals. A subset alone cannot
// establish a profit or a loss if the full validation sample disagrees.
export function strategyOutcome(report, index) {
  const shared = report.compare(index,'holdout');
  if (!shared || shared.count < 3 || !report.eligible.includes(report.current) || !report.eligible.includes(index))
    return { outcome:'insufficient', shared, thin:true };
  const before = shared.current.mean, after = shared.candidate.mean;
  const planMean = report.rows[report.current].holdout.mean;
  const pickMean = report.rows[index].holdout.mean;
  // Avoid claiming an improvement smaller than the displayed precision.
  if (after > 0 && after > before && usd(after) !== usd(before) && pickMean > 0)
    return { outcome:'improved', shared };
  if (before > 0 && planMean > 0)
    return { outcome:'plan', shared };
  if ([before, after, planMean, pickMean].every(n => Number.isFinite(n) && n <= 0))
    return { outcome:'loss', shared };
  return { outcome:'insufficient', shared };
}

export function resultTitle({outcome, shared, thin}, same) {
  if (outcome === 'plan') return tr('あなたのプランは黒字でした','Your plan was profitable');
  if (outcome === 'improved') return shared.current.mean > 0
    ? tr('条件を変えると利益が増えました','The alternative earned more')
    : tr('条件を変えると黒字でした','The alternative was profitable');
  if (outcome === 'loss') {
    if (same) return shared.current.mean < 0
      ? tr('あなたのプランは赤字でした','Your plan lost money')
      : tr('あなたのプランは収支ゼロでした','Your plan broke even');
    return shared.current.mean < 0 && shared.candidate.mean < 0
      ? tr('どちらのプランも赤字でした','Both plans lost money')
      : tr('どちらのプランも利益が出ませんでした','Neither plan made a profit');
  }
  return thin ? tr('判断するにはデータが足りません','Too few trades to judge')
    : tr('黒字かどうか判断できませんでした','The results were mixed');
}

function headline(result, same) {
  const heading = el('h1',resultTitle(result,same));
  heading.dataset.outcome = result.outcome;
  return heading;
}

const target = row => row.exitMode === 'time' ? tr('なし','None') : percent(row.targetPct);
const stop = row => row.exitMode === 'time' ? tr('なし','None') : percent(row.stopPct);

// Describe the settings as a group when several changed. The paired
// comparison cannot attribute the gain to any one of those changes.
export function profitChange(plan, pick, shared) {
  const changes = [];
  if (pick.side !== plan.side) changes.push(tr('売買方向を' + sideName(pick.side),'a ' + sideName(pick.side).toLowerCase() + ' position'));
  if (pick.delayMinutes !== plan.delayMinutes) changes.push(tr('エントリーを' + minutes(pick.delayMinutes) + '後','a ' + pick.delayMinutes + '-minute entry delay'));
  if (pick.holdMinutes !== plan.holdMinutes) changes.push(tr('保有上限を' + minutes(pick.holdMinutes),'a ' + pick.holdMinutes + '-minute hold limit'));
  if (target(pick) !== target(plan)) changes.push(tr('利確幅を' + target(pick),'a ' + target(pick) + ' target'));
  if (stop(pick) !== stop(plan)) changes.push(tr('損切幅を' + stop(pick),'a ' + stop(pick) + ' stop'));
  const change = changes.length === 1 ? tr(changes[0] + 'に変えると、','With ' + changes[0] + ', ')
    : tr('表の' + changes.length + '項目をまとめて変えると、','With these ' + changes.length + ' changes, ');
  const before = shared.current.mean, after = shared.candidate.mean;
  const delta = usd(after - before,false);
  const increase = before >= 0.01 ? Math.round((after - before) / before * 1000) / 10 : 0;
  if (increase > 0 && increase < 1000)
    return change + tr('1回あたりの利益が約' + percent(increase) + '増えました。',
      'average profit rose by about ' + percent(increase) + '.');
  if (delta === '<$0.01')
    return change + tr('1回あたりの改善額は1セント未満でした。',
      'average net P&L improved by less than one cent.');
  return change + tr('1回平均の損益が' + delta + '改善しました。',
    'average net P&L improved by ' + delta + '.');
}

function comparePlan(report, index, mode, useAI, shared) {
  const plan = report.rows[report.current], pick = report.rows[index];
  if (index === report.current) return [
    note(tr('候補はあなたのプランと同じです。','The selected setup matches your plan.')),
    setup(plan,mode),
    ...(shared ? [group('div','leader single-result',
      note(tr('過去' + count(shared.count) + 'の試算 · 費用込み','After costs · ' + count(shared.count))),
      group('div','',tr('勝率 ','Win rate '),number(rate(shared.current))),
      group('div','',tr('1回平均 ','Avg. P&L '),cash(shared.current.mean,'key-amount')))] : []),
  ];
  const metric = (name, get) => {
    const before = get(plan), after = get(pick);
    return [name,before,before === after ? after : el('strong',after,'changed')];
  };
  const rows = [
    metric(tr('売買方向','Direction'),r => sideName(r.side)),
    metric(tr('入る時刻','Entry'),r => entry(r.delayMinutes,mode)),
    metric(tr('最長保有','Max hold'),r => minutes(r.holdMinutes)),
    metric(tr('利確幅','Target'),target),
    metric(tr('損切幅','Stop'),stop),
  ];
  if (shared) {
    rows.push([tr('勝率','Win rate'),number(rate(shared.current)),number(rate(shared.candidate))],
      [tr('1回平均','Avg. P&L'),cash(shared.current.mean,'key-amount'),cash(shared.candidate.mean,'key-amount')]);
  }
  const comparison = table([tr('費用込み','After costs'),tr('あなたのプラン','Your plan'),
    useAI ? tr('AIの候補','AI pick') : tr('比較候補','Local pick')],rows,
    tr('あなたのプランと候補の比較','Your trading plan and the selected setup'));
  comparison.className = 'strategy-pick';
  if (!shared) return [comparison];
  return [note(tr('同じ相場' + count(shared.count) + 'で、費用を含めて比較しました。',
    'Compared after costs on the same ' + count(shared.count) + '.')),comparison];
}

const splitNote = () => note(tr(
  '過去の相場を時系列で分け、前半（約70%）で候補を選び、後半（残り約30%）で検証します。候補選びに使った結果は、上の比較には含めません。',
  'The first 70% of the timeline is used to select a setup. Only the remaining 30% is used to test it and compare results above.'));

function validateChoice(report, index, mode, explanation) {
  const row = report.rows[index];
  const stage = (label,stats) => group('div','',note(label + ' · ' + count(stats.count)),
    group('div','',el('small',tr('1回平均','Avg.')),amount(stats.mean)),note(tr('勝率 ','Win rate ') + rate(stats)));
  const decision = strategyOutcome(report,index);
  const {outcome,shared,thin} = decision;
  const result = group('div', explanation ? 'ai-result' : 'local-result',
    headline(decision,index === report.current),...comparePlan(report,index,mode,!!explanation,shared));
  if (outcome === 'improved')
    result.append(el('p',profitChange(report.rows[report.current],row,shared),'profit-change'));
  if (thin) result.append(note(!shared
    ? tr('両方の条件で決済まで確認できた取引がありません。','No trades could be priced through exit for both setups.')
    : tr('検証できた取引が少ないため、結果は参考値です。','Too few trades to draw a conclusion. Treat these results as estimates only.')));
  else if (outcome === 'insufficient') result.append(note(tr(
    '両方を試せた取引だけで比べた場合と、各プランで試せた取引全体で結果が分かれました。',
    'Results on the shared trades differed from the results for each plan across all available test trades.')));
  else if (shared.count < 10) result.append(note(tr(
    '検証は' + count(shared.count) + 'のみ。偶然に左右されやすい結果です。',
    'Only ' + count(shared.count) + '. Chance can have a large effect on small samples.')));
  else result.append(note(tr('過去の試算です。多くの条件を試すと偶然でも利益が出ることがあります。',
    'Historical test. Comparing many setups can produce gains by chance.')));
  if (shared?.current.overlaps || shared?.candidate.overlaps)
    result.append(note(tr('保有時間が重なる取引があります。','Some positions overlap.')));
  const reason = group('details','reason',el('summary',explanation
    ? tr('AIがこの条件を選んだ理由','Why AI chose this setup') : tr('候補の選び方','How the setup was selected')),splitNote());
  if (explanation) reason.append(el('p',explanation));
  else reason.append(note(tr('前半に5件以上あった条件から、費用込みの1回平均が最も高いものを選びました。',
    'The local comparison chose the highest average net P&L among setups with at least five early trades.')));
  reason.append(el('h2',tr('候補の成績 · ','Candidate results · ') + verdict(row),'conclusion'),
    group('div','periods',stage(tr('前半（選定）','Early selection'),row.training),el('span','→'),stage(tr('後半（検証）','Later test'),row.holdout)));
  result.append(reason);
  return result;
}

function analyze(box, report, mode, useAI) {
  const {input,select,render} = strategyInsights(report);
  if (!input) {
    box.append(headline({outcome:'insufficient',thin:true}),note(tr('取引の件数が少なく、比較する候補を選べませんでした。','Too few trades to select a setup for comparison.')));
    return;
  }
  const fallback = () => validateChoice(report, report.trainingRanked[0], mode, null);
  if (!useAI) return box.append(fallback());
  let port;
  function stop() {
    const old = port;
    port = null;
    old?.disconnect();
  }
  window.addEventListener('pagehide',stop,{once:true});
  function retry() {
    stop();
    const button = el('button',tr('AI分析を再試行','Retry AI search'));
    button.onclick = e => { if (e.isTrusted && !port) run(); };
    box.replaceChildren(note(tr('AIにつながらないため、端末で候補を選びました。',
      'AI unavailable. A setup was selected on this device.')),fallback(),button);
  }
  function run() {
    box.replaceChildren(note(tr('AIが比較する候補を選んでいます…','AI is selecting a setup to compare…')));
    const generation = crypto.randomUUID();
    try {
      const channel = port = chrome.runtime.connect({name:'perp-explanation-v2'});
      channel.onDisconnect.addListener(() => { if (port === channel) retry(); });
      channel.onMessage.addListener(reply => {
        if (channel !== port) return;
        if (reply?.op !== 'result' || reply.generation !== generation ||
            !validExplanation(input,reply.explanation)) return retry();
        const index = select(reply.explanation);
        if (index == null) return retry();
        stop();
        box.replaceChildren(validateChoice(report,index,mode,render(reply.explanation)));
      });
      channel.postMessage({op:'compare',generation,input});
    } catch { retry(); }
  }
  run();
}

function strategyGrid(report, mode) {
  const heading = tr('条件別の損益を見る','Explore results by setting');
  const box = group('details','',el('summary',heading));
  box.id = 'strategy-grid';
  const controls = el('div','','strategy-filters');
  function filter(name, label, items) {
    const select = el('select');
    select.id = 'strategy-' + name;
    for (const [key, value] of [['',tr('すべて','All')], ...items]) select.add(new Option(value,key));
    controls.append(group('label','',label,select));
    select.onchange = () => show(0);
    return select;
  }
  const side = filter('side',tr('売買方向','Direction'),['long','short'].map(s => [s,sideName(s)]));
  const when = filter('entry',tr('入るタイミング','Entry'),report.delays.map(d => [d,entry(d,mode)]));
  const hold = filter('hold',tr('最長保有','Max hold'),report.holds.map(h => [h,minutes(h)]));
  const profit = filter('profit',tr('利益が出た期間','Profitable in'),[
    ['both',tr('前半・後半とも','Both periods')],['positive',tr('全期間の合計','Overall')],
  ]);
  const list = el('div');
  const status = note('');
  status.setAttribute('role','status');
  const prev = el('button',tr('前へ','Previous')), next = el('button',tr('次へ','Next'));
  const nav = group('div','strategy-nav',prev,status,next);
  const size = 12;
  function show(start) {
    const selected = report.eligible.filter(i => {
      const row = report.rows[i];
      return (!side.value || row.side === side.value) && (!when.value || row.delayMinutes === +when.value)
        && (!hold.value || row.holdMinutes === +hold.value) && (!profit.value || (profit.value === 'both' ? both(row) : profitable(row)));
    });
    const page = selected.slice(start,start + size);
    prev.disabled = start === 0;
    next.disabled = start + size >= selected.length;
    prev.onclick = () => show(start - size);
    next.onclick = () => show(start + size);
    status.textContent = selected.length ? (start + 1) + '–' + (start + page.length) + ' / ' + selected.length
      : tr('該当なし','No matches');
    const cell = stats => group('div','',amount(stats.mean),note(count(stats.count)));
    const rows = page.map(i => {
      const row = report.rows[i];
      const label = setup(row,mode);
      if (i === report.current) label.append(el('small',tr('今回','Current')));
      return [label,cell(row.all),cell(row.training),cell(row.holdout)];
    });
    list.replaceChildren(page.length ? table([tr('条件','Settings'),tr('全期間','All'),tr('前半','Early'),tr('後半','Later')],rows,heading)
      : note(tr('絞り込みを変えてください。','Try another filter.')));
  }
  box.append(controls,note(tr('全期間の1回平均が高い順 · 費用込み','Highest overall average per trade after costs first')),nav,list);
  box.addEventListener('toggle',() => { if (box.open && !list.childElementCount) show(0); });
  return box;
}

function methodology(report, options, useAI) {
  const { feeBps, slippageBps, carryBpsPerHour } = options;
  const details = group('details','',el('summary',tr('試した条件と集計方法','Settings and method')),
    note(tr('試算の基準時刻 ','Simulation cutoff ') + timeOf(options.asOf) + ' UTC'),
    note(tr('毎回の取引金額を','Fixed notional ') + usd(options.notional,false) +
      tr('に固定。片道の手数料',' · Per-side fee ') + percent(feeBps/100) +
      tr('、滑り',' · Slippage ') + percent(slippageBps/100) +
      tr('、保有費用は1時間あたり',' · Hourly carry ') + percent(carryBpsPerHour/100)),
    note(tr('元のルールで選んだ局面を固定し、ロング・ショートを両方試します。通常の時刻からの待ち時間は',
      'Both directions use the original signals. Entry delays in minutes · ') + report.delays.join(' / ') +
      tr('分、保有上限は',' · Holding limits in minutes · ') + report.holds.join(' / ') + tr('分です。','.')),
    note(tr('利確・損切は各基準幅の0.25、0.5、1、1.5、2倍。5分足で到達を確認し、次の足の始値で決済します。',
      'Target and stop widths use 0.25, 0.5, 1, 1.5 and 2 times the base widths. Triggers on a 5-minute candle exit at the next open.')),
    note(tr('未確定の取引、欠損、窓開け、同じ足で利確と損切の両方に触れた取引は条件ごとに除外。保有時間が重なる取引も1件ずつ数えます。',
      'Unfinished trades, missing data, price gaps across thresholds and ambiguous triggers are excluded per setup. Overlapping positions count separately.')),
    note(tr('全期間のうち、前半（約7割）で候補を選び、後半（約3割）で検証します。検証開始は','The first 70% is for selection. The remaining 30% starts at ') + timeOf(report.holdoutStart) +
      tr(' UTC。保有上限までの確認が境界をまたぐ場合は全期間のみで集計。全期間10件、前半5件、後半3件以上を一覧に表示します。',
        ' UTC. Horizons crossing that point count only in the full period. Listed setups need 10 trades overall, 5 early and 3 later.')));
  details.append(note(tr(
    '両方が集計条件を満たし、後半の共通3件以上と後半全体の両方で利益が残った場合に限り、見出しに黒字と表示します。候補の成績には元のプランで試算できなかった取引も含めます。',
    'A positive headline requires both setups to qualify and a profit on at least three shared later trades in aggregate and across the full later sample. Candidate results can include trades that could not be priced for your plan.')));
  if (options.signalMode === 'quarterHourly') details.append(note(tr(
    '毎時00・15・30・45分が基準です。15分後と30分後の候補は、後の基準時刻と重なります。',
    'Base entries fall at :00, :15, :30 and :45. Delays of 15 or 30 minutes overlap later base times.')));
  if (options.signalMode === 'similar') details.append(note(tr(
    '前半も後半も、直近の確定足に似た過去の局面を選んでいます。',
    'Both periods use past signals resembling the latest closed candle.')));
  if (useAI) details.append(note(tr('端末で前半5件以上の条件から、平均損益・最も悪い1回・勝率・件数で最大4候補に絞ります。AIに渡すのは前半の順位・損益の符号・件数の区分です。',
    'The extension shortlists up to four setups with at least five early trades using mean, worst P&L, win rate and count. AI sees only earlier ranks, profit signs and sample-size bands.')));
  if (options.priceBasis === 'oracle') details.append(note(tr('オラクル価格で全量決済できると仮定しています。','Assumes full fills at the oracle price.')));
  return details;
}

function renderReport(main, report, options, receipt, baseline) {
  const mode = options.signalMode;
  const useAI = hosted && receipt.compareNow;
  const origin = mode === 'quarterHourly' ? tr('直近72時間、15分ごと','Every 15 min for 72h')
    : mode === 'hourly' ? tr('直近72時間、毎時00分','Hourly for 72h')
    : mode === 'similar' ? tr('似た相場','Similar markets') : tr('値動きの条件','Price move');
  const box = el('section','','validation');
  box.id = 'strategy-validation';
  box.setAttribute('aria-live','polite');
  const details = summary(report,mode,baseline.evaluated);
  if (report.eligible.length) details.append(strategyGrid(report,mode));
  details.append(bracketComparison(options,baseline),methodology(report,options,useAI));
  main.replaceChildren(el('p',receipt.symbol + ' · ' + origin + ' · ' + tr('過去の試算','Historical test'),'eyebrow'),box,details);
  analyze(box,report,mode,useAI);
}
