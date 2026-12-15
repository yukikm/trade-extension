import { similarEvidence, replaySimilarEvidence } from './plan-similar.js';
import { tr } from './i18n.js';
import { numeric } from './decimal.js';
import { journalBaseline, reviewHistory, reviewPositions, reviewAccountName } from './review-history.js';
import { accountKey, similarTrades, summarizeTrades } from './similar-trades.js';
import { gmtradeScopeNote } from './gmtrade-settlement.js';
import { backfillReviewSpot, reviewSpotWindows } from './review-spot.js';
import { reviewAmounts, reviewUsd as money } from './review-money.js';
import { bindExplanationHistory } from './explanation-ui.js';

const count = n => n.toLocaleString(tr('ja-JP', 'en-US')) + tr('件', '');
const scopeName = range => range === 'all' ? tr('取得済み全期間', 'All imported history') : tr('直近100件', 'Last 100 closes');
const sideName = side => side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short');
export function regime(reference) {
  const move = reference.move > 0 ? tr('上昇', 'Up') : reference.move < 0 ? tr('下落', 'Down') : tr('横ばい', 'Flat');
  return tr(move + '・出来高が直前12本の中央値' + (reference.volumeRatio >= 1 ? '以上' : '未満'), `${move} · volume ${reference.volumeRatio >= 1 ? 'at or above' : 'below'} the median of the previous 12 candles`);
}

function showStats(box, results, scoped = false) {
  const stats = reviewAmounts(results);
  box.replaceChildren();
  for (const [key, label, value] of [
    ['count', scoped ? tr('費用照合済み', 'Costs verified') : tr('確定した取引', 'Settled trades'), count(stats.count)],
    ['mean', tr('1回平均', 'Avg. per trade'), money(stats.mean)],
    ['tailMean', tr('下位10%平均', 'Worst 10% avg.'), money(stats.tailMean)],
    ['cost', tr('費用合計', 'Total costs'), money(stats.cost, false)],
    ['winMean', tr('勝ち平均（' + count(stats.wins) + '）', `Avg. gain (${count(stats.wins)})`), money(stats.winMean)],
    ['lossMean', tr('負け平均（' + count(stats.losses) + '）', `Avg. loss (${count(stats.losses)})`), money(stats.lossMean)],
    ['flat', tr('損益ゼロ', 'Break-even'), count(stats.flat)],
    ['total', scoped ? tr('取引純損益合計', 'Total trade net P&L') : tr('純損益合計', 'Total net P&L'), money(stats.total)],
  ]) {
    const cell = document.createElement('div');
    const caption = document.createElement('span');
    caption.textContent = label;
    const amount = document.createElement('strong');
    amount.textContent = value;
    amount.dataset.stat = key;
    if (!['count', 'cost', 'flat'].includes(key) && stats[key] != null) {
      const n = stats[key];
      amount.className = n > 0 ? 'profit' : n < 0 ? 'loss' : '';
    }
    cell.append(caption, amount);
    box.append(cell);
  }
}

// The zero line and a common scale make gains and losses comparable. All
// controls also show signed amounts for keyboard and non-visual navigation.
function showTrades(box, rows, openTrade) {
  const recent = rows.filter(p => numeric(p.netExact) && numeric(p.costExact)).slice(0, 10);
  const peak = Math.max(...recent.map(p => Math.abs(p.net)));
  for (const p of recent) {
    const button = document.createElement('button');
    button.type = 'button';
    const time = document.createElement('time');
    time.dateTime = new Date(p.closedAt).toISOString();
    time.textContent = time.dateTime.slice(0, 16).replace('T', ' ') + ' UTC';
    const plot = document.createElement('span');
    plot.className = 'trade-plot';
    plot.setAttribute('aria-hidden', 'true');
    const bar = document.createElement('i');
    bar.style.width = (peak ? Math.abs(p.net) * 50 / peak : 0) + '%';
    plot.append(bar);
    const amount = document.createElement('strong');
    amount.textContent = money(p.netExact);
    button.className = p.net > 0 ? 'profit' : p.net < 0 ? 'loss' : '';
    button.setAttribute('aria-label', tr(time.textContent + ' 決済 ' + amount.textContent + ' の約定を見る', `View fills for ${amount.textContent} closed at ${time.textContent}`));
    button.append(time, plot, amount);
    button.onclick = () => openTrade(p.id);
    box.append(button);
  }
}

function coverageText(c, symbol) {
  return tr('決済済み ' + count(c.historical) + 'のうち対象 ' + count(c.scoped) +
    '。同方向の' + symbol + ' ' + count(c.eligible) + '、現物照合 ' + count(c.available) +
    '、現物不足 ' + count(c.missing) + '、類似 ' + count(c.matched) + '。' +
    (c.incomplete ? 'うち損益・費用未確定 ' + count(c.incomplete) + 'は集計外。' : ''),
    `${count(c.scoped)} of ${count(c.historical)} closed positions in scope. ${symbol} on the same side ${count(c.eligible)} · spot matched ${count(c.available)} · spot missing ${count(c.missing)} · similar ${count(c.matched)}. ` +
    (c.incomplete ? `Excluded ${count(c.incomplete)} with unconfirmed P&L or costs. ` : ''));
}

export function savedSimilar(snapshot) {
  const { range, reference, stats, coverage, cutoff, side, demo, symbol = 'SOL' } = snapshot;
  const detail = document.createElement('details');
  detail.className = 'plan-similar';
  const summary = document.createElement('summary');
  summary.textContent = tr('保存時の類似取引' + (demo ? '（架空の約定）' : '（取込履歴）') +
    '　' + count(stats.count) + ' ／ 1回平均 ' + money(reviewAmounts(stats).mean),
    `Similar trades when saved (${demo ? 'simulated fills' : 'imported history'}) · ${count(stats.count)} · Avg. per trade ${money(reviewAmounts(stats).mean)}`);
  const description = document.createElement('p');
  description.textContent = new Date(cutoff).toISOString().slice(0, 16).replace('T', ' ') +
    tr(' UTCまでの' + scopeName(range) + ' ／ ' + symbol + ' ' + sideName(side), ` UTC · ${scopeName(range)} · ${symbol} ${sideName(side)}`) +
    tr(' ／ 現物5分足が', ' · 5-minute spot candle · ') + regime(reference) + tr('。', '. ') +
    coverageText(coverage, symbol) + tr('保存時に参照した1口座の約定数量で集計しています。', 'Based on fills from the single account selected when the plan was saved.');
  const box = document.createElement('div');
  showStats(box, stats,snapshot.tradeOnly);
  detail.append(summary, description, box);
  if (snapshot.tradeOnly) {
    const basis = document.createElement('p');
    basis.textContent = tr('費用を確認できた取引純損益。','Trade net P&L on cost-verified closes.');
    detail.append(basis);
  }
  const proof=document.createElement('details'), label=document.createElement('summary');
  label.textContent=tr('照合に使った現物足','Spot candles used for matching');
  proof.append(label);
  proof.ontoggle=()=>{
    if (!proof.open || proof.children.length>1) return;
    const result=replaySimilarEvidence(snapshot), status=document.createElement('p');
    status.textContent=result==='matched' ? tr('保存した足で当初の照合件数・一致した取引を再現しました。','The original candles reproduce the coverage and matched trades.') :
      result==='legacy' ? tr('旧版の記録には照合に使った足がありません。','This older snapshot did not retain the matching candles.') :
      tr('保存した足による照合が当初の結果と一致しません。','The saved candles do not reproduce the original matches.');
    proof.append(status);
    if (!snapshot.originalSpot) return;
    const download=document.createElement('button');
    download.type='button'; download.textContent=tr('当初の照合資料をJSONで取得','Download original matching evidence');
    download.onclick=()=>{
      const url=URL.createObjectURL(new Blob([JSON.stringify(snapshot)],{type:'application/json'}));
      const link=document.createElement('a'); link.href=url; link.download='perp-atlas-similar-'+snapshot.cutoff+'.json';
      link.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
    };
    proof.append(download);
  };
  detail.append(proof);
  if (snapshot.matchedRows?.length) {
    const list = document.createElement('details'), title = document.createElement('summary');
    title.textContent = tr('保存時に一致した取引','Matched trades in the original evidence');
    list.append(title);
    for (const row of snapshot.matchedRows) {
      const item = document.createElement('p');
      item.textContent = new Date(row.closedAt).toISOString() + ' · ' + row.id + ' · ' + money(row.netExact);
      list.append(item);
    }
    detail.append(list);
  }
  return detail;
}

// Per-market, per-tab controller. The ledger is rebuilt only on navigation or
// a history change, never on each price, size, or fee keystroke.
export function mountSimilarPreview({ data, venue, cache, preferences, onChange, openTrade, expectedRevision }) {
  const $ = id => document.getElementById('similar-' + id);
  const symbol = data.symbol;
  const demo = data.mode === 'demo';
  const account = $('account'), range = $('range'), backfill = $('backfill');
  const stats = $('stats'), status = $('status'), coverage = $('coverage');
  let closed, context, selection, snapshot, tradeSnapshot, run, windows, historyRevision, accountRevisions;
  const outcomes = $('outcomes'), trades = $('trades');
  outcomes.open = false;
  outcomes.hidden = true;
  trades.replaceChildren();
  $('preview').hidden = false;
  const defaultSource = demo ? tr('リプレイ · 架空の約定', 'Replay · simulated fills') : tr('取込履歴 · 費用控除後', 'Imported history · net of costs');
  $('source').textContent = defaultSource;
  $('filters').hidden = stats.hidden = backfill.hidden = true;
  status.textContent = coverage.textContent = $('regime').textContent = '';
  stats.replaceChildren();
  account.replaceChildren();
  range.value = preferences.range ?? '100';
  try {
    const file = reviewHistory({ venue, demo, spot: data.spot, perp: data.perp, sourceSymbol: symbol });
    if (!demo) {
      historyRevision = file.revision ?? null;
      accountRevisions = file.accountRevisions;
      bindExplanationHistory($('preview'), file, () => account.value);
    }
    const events = file.events.filter(e => e.venue === venue);
    const nativePositions = (file.nativePositions ?? []).filter(p => p.venue === venue);
    const groups = new Map([...events, ...nativePositions].map(e => [accountKey(e), e]));
    if (!groups.size) {
      if (preferences.group !== undefined) preferences.group = '';
      coverage.textContent = tr('取引レビューでこの取引所の約定履歴を取り込むと、似た局面の損益を確認できます。', 'Import this exchange’s fills in Trade review to see P&L for similar trades.');
      return;
    }
    closed = reviewPositions({ events, nativePositions }).closed;
    for (const [key, e] of groups) {
      const label = demo ? tr('デモ口座', 'Demo account') : reviewAccountName(e);
      account.append(new Option(label, key));
    }
    if (groups.has(preferences.group)) account.value = preferences.group;
    else if (preferences.group !== undefined || (expectedRevision !== undefined &&
        (groups.size !== 1 || expectedRevision !== historyRevision))) {
      account.prepend(new Option(tr('口座を選択', 'Select account'), ''));
      account.value = '';
    }
    preferences.group = account.value;
    $('filters').hidden = false;
    context = cache.context(data.spot);
  } catch {
    coverage.textContent = tr('取込履歴を読み込めません。取引レビューで履歴を確認してください。', 'Cannot load the imported history. Check it in Trade review.');
    return;
  }
  function stop() {
    run?.abort();
    run = null;
    status.textContent = '';
  }
  function draw() {
    snapshot = tradeSnapshot = null;
    const group = account.value;
    const gmtradeNative = venue === 'gmtrade' && closed.some(p => p.native && accountKey(p) === group);
    $('source').textContent = gmtradeNative ? tr('取込履歴 · 取引純損益', 'Imported history · trade net P&L') : defaultSource;
    backfill.hidden = true;
    outcomes.hidden = stats.hidden = true;
    trades.replaceChildren();
    stats.replaceChildren();
    $('regime').textContent = '';
    if (!group) {
      coverage.textContent = expectedRevision === undefined
        ? tr('参照していた口座の履歴が変更されました。口座を選んでください。', 'The account history changed. Select an account.')
        : tr('試算と比較する口座を選んでください。', 'Choose which account to compare with the simulation.');
      return;
    }
    const { cutoff, side } = selection;
    const decision = { symbol, openedAt: cutoff };
    const reference = context(decision);
    const evidence = similarTrades({
      closed, group, selection: { cutoff, side, reference, symbol }, context, range: range.value,
    });
    const { coverage: c, stats: results, eligibleRows, rows } = evidence;
    if (!demo && (c.missing || !c.referenceReady)) {
      windows = reviewSpotWindows([decision, ...eligibleRows], context, Date.now(), symbol, null, cache.checked.get(symbol))
        .map(([until, times]) => [until, times, symbol]);
      backfill.hidden = !windows.length;
      backfill.textContent = tr('不足分の現物足を取得（' + windows.length + '期間）', `Load missing spot candles (${windows.length} ${windows.length === 1 ? 'period' : 'periods'})`);
    }
    if (!c.referenceReady) {
      coverage.textContent = tr('選択時点の現物5分足または出来高が不足しています。', 'Missing 5-minute spot candles or volume for this time. ') +
        (backfill.hidden ? tr('別の足を選んでください。', 'Choose another candle.') : tr('不足分を取得するか、別の足を選んでください。', 'Load the missing data or choose another candle.'));
      return;
    }
    $('regime').textContent = symbol + ' ' + sideName(side) + tr(' ／ 現物5分足が', ' · 5-minute spot candle · ') + regime(reference);
    if (gmtradeNative) {
      const qualified = rows.filter(p => p.tradeNetExact != null && p.tradeCostExact != null)
        .map(p => ({ id: p.id, closedAt: p.closedAt, net: Number(p.tradeNetExact),
          netExact: p.tradeNetExact, costExact: p.tradeCostExact }));
      coverage.textContent = coverageText({ ...c, incomplete: rows.length - qualified.length }, symbol) + gmtradeScopeNote();
      tradeSnapshot = { demo, symbol, cutoff, side, range:range.value, reference, ledgerRevision:historyRevision,
        ...similarEvidence(evidence,group,closed,cache,data,cutoff) };
      if (qualified.length) {
        stats.hidden = outcomes.hidden = false;
        const scoped = summarizeTrades(qualified);
        showStats(stats, scoped, true);
        outcomes.querySelector('summary').textContent = tr('取引純損益と約定を見る（直近10件まで）',
          'View trade net P&L and fills (latest 10)');
        showTrades(trades, qualified, openTrade);
      }
      // The generic plan snapshot describes settled P&L. Leave it empty here.
      return;
    }
    stats.hidden = false;
    showStats(stats, results);
    if (results.count) {
      outcomes.hidden = false;
      outcomes.querySelector('summary').textContent = tr('直近' + count(Math.min(10, results.count)) + 'の純損益と約定を見る', `View net P&L and fills for the latest ${count(Math.min(10, results.count))} ${results.count === 1 ? 'trade' : 'trades'}`);
      showTrades(trades, rows, openTrade);
    }
    coverage.textContent = coverageText(c, symbol) +
      (results.count ? tr('当時の数量で集計。下位10%は' + count(results.tailCount) + '。', `Uses historical sizes. Worst 10% includes ${count(results.tailCount)} ${results.tailCount === 1 ? 'trade' : 'trades'}.`) :
        c.missing ? tr('照合できた範囲に確定した類似取引はありません。', 'No settled similar trades were found in the matched history.') : tr('この条件で損益が確定した取引はありません。', 'No trades with settled P&L match these conditions.')) +
      (demo ? '' : tr(' 計画には集計と削除に使う参照口座を端末内に保存します。', ' The plan stores the totals and their source account on this device for deletion.'));
    // A reference account is not proof that the user placed this order on it.
    // Keep the reference separate from trade ownership.
    snapshot = { demo, symbol, cutoff, side, range:range.value, reference, ledgerRevision:historyRevision, ...similarEvidence(evidence,group,closed,cache,data,cutoff) };
  }
  function changed() {
    if (run) context = cache.context(data.spot);
    stop();
    preferences.group = account.value;
    preferences.range = range.value;
    draw();
    onChange();
  }
  account.onchange = range.onchange = changed;
  backfill.onclick = async () => {
    if (run) {
      changed();
      status.textContent = tr('照会を中断しました。取得済みの期間を反映しています。', 'Loading stopped. The results include periods already loaded.');
      return;
    }
    const controller = new AbortController();
    run = controller;
    backfill.textContent = tr('現物足の照会を中断', 'Stop loading spot candles');
    const total = windows.length;
    let completed = 0;
    status.textContent = tr('CoinGecko（GeckoTerminal）の' + cache.label(symbol) + 'を照会中です。', 'Loading ' + cache.label(symbol) + ' from CoinGecko (GeckoTerminal)…');
    const result = await backfillReviewSpot(windows, {
      signal: controller.signal, shareWindow:!demo,
      onRateLimit: ms => {
        status.textContent = tr('利用制限のため、' + Math.ceil(ms / 1000) + '秒後に再開します。', `Rate limited. Resuming in ${Math.ceil(ms / 1000)} s.`);
      },
      onWindow(bars, key, times,windowBars) {
        cache.add(windowBars, key, times);
        completed++;
        status.textContent = tr('現物足を照会中　' + completed + ' / ' + total + '期間', `Loading spot candles ${completed} / ${total}`);
      },
    });
    if (controller !== run) return;
    changed();
    status.textContent = tr('現物足の照会 ' + result.completed + ' / ' + total + '期間。', `Spot candles loaded for ${result.completed} of ${total} periods. `) +
      (result.lastError || tr('公開履歴にない足は未照合です。', 'Candles missing from public history remain unmatched.'));
  };
  return {
    update(next) {
      if (selection?.cutoff === next.cutoff && selection.side === next.side) return;
      selection = next;
      changed();
      return true;
    },
    snapshot: () => tradeSnapshot ?? snapshot,
    keepAfterErasure(file) {
      if (demo || !file?.revision?.startsWith('erased/') || !account.value) return false;
      const [, selected] = JSON.parse(account.value);
      const previous = journalBaseline({accountRevisions}, venue, selected);
      if (!previous || previous !== journalBaseline(file, venue, selected)) return false;
      const events = file.events.filter(row => row.venue === venue);
      const nativePositions = (file.nativePositions ?? []).filter(row => row.venue === venue);
      const keys = new Set([...events,...nativePositions].map(accountKey));
      if (!keys.has(account.value)) return false;
      for (const option of [...account.options]) if (option.value && !keys.has(option.value)) option.remove();
      closed = reviewPositions({events,nativePositions}).closed;
      historyRevision = file.revision;
      accountRevisions = file.accountRevisions;
      bindExplanationHistory($('preview'), file, () => account.value);
      return true;
    },
    owner: () => !demo && account.value && (snapshot || tradeSnapshot) ? { account: JSON.parse(account.value)[1], revision: historyRevision } : null,
    explanationSnapshot: () => tradeSnapshot ?? snapshot,
    dispose() {
      stop();
      account.onchange = range.onchange = backfill.onclick = null;
      account.replaceChildren();
      trades.replaceChildren();
      stats.replaceChildren();
    },
  };
}
