import { numeric } from './decimal.js';
import { reconstructPositions } from './review.js';
import { reviewHistory } from './review-history.js';
import { accountKey, similarTrades } from './similar-trades.js';
import { backfillReviewSpot, reviewSpotWindows } from './review-spot.js';
import { reviewAmounts, reviewUsd as money } from './review-money.js';

const count = n => n.toLocaleString('ja-JP') + '件';
const scopeName = range => range === 'all' ? '取得済み全期間' : '直近100件';
const sideName = side => side === 'long' ? 'ロング' : 'ショート';
function regime(reference) {
  const move = reference.move > 0 ? '上昇' : reference.move < 0 ? '下落' : '横ばい';
  return move + '・出来高が直前12本の中央値' + (reference.volumeRatio >= 1 ? '以上' : '未満');
}

function showStats(box, results) {
  const stats = reviewAmounts(results);
  box.replaceChildren();
  for (const [key, label, value] of [
    ['count', '確定した取引', count(stats.count)],
    ['mean', '1回平均', money(stats.mean)],
    ['tailMean', '下位10%平均', money(stats.tailMean)],
    ['cost', '費用合計', money(stats.cost, false)],
    ['winMean', '勝ち平均（' + count(stats.wins) + '）', money(stats.winMean)],
    ['lossMean', '負け平均（' + count(stats.losses) + '）', money(stats.lossMean)],
    ['flat', '損益ゼロ', count(stats.flat)],
    ['total', '純損益合計', money(stats.total)],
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
    button.setAttribute('aria-label', time.textContent + ' 決済 ' + amount.textContent + ' の約定を見る');
    button.append(time, plot, amount);
    button.onclick = () => openTrade(p.id);
    box.append(button);
  }
}

function coverageText(c) {
  return '決済済み ' + count(c.historical) + 'のうち対象 ' + count(c.scoped) +
    '。同方向のSOL ' + count(c.eligible) + '、現物照合 ' + count(c.available) +
    '、現物不足 ' + count(c.missing) + '、類似 ' + count(c.matched) + '。' +
    (c.incomplete ? 'うち損益・費用未確定 ' + count(c.incomplete) + 'は集計外。' : '');
}

export function savedSimilar(snapshot) {
  const { range, reference, stats, coverage, cutoff, side, demo } = snapshot;
  const detail = document.createElement('details');
  detail.className = 'plan-similar';
  const summary = document.createElement('summary');
  summary.textContent = '保存時の類似取引' + (demo ? '（架空の約定）' : '（取込履歴）') +
    '　' + count(stats.count) + ' ／ 1回平均 ' + money(reviewAmounts(stats).mean);
  const description = document.createElement('p');
  description.textContent = new Date(cutoff).toISOString().slice(0, 16).replace('T', ' ') +
    ' UTCまでの' + scopeName(range) + ' ／ SOL ' + sideName(side) + ' ／ 現物5分足が' + regime(reference) + '。' +
    coverageText(coverage) + '保存時に参照した1口座の約定数量で集計しています。';
  const box = document.createElement('div');
  showStats(box, stats);
  detail.append(summary, description, box);
  return detail;
}

// Per-market, per-tab controller. The ledger is rebuilt only on navigation or
// a history change, never on each price, size, or fee keystroke.
export function mountSimilarPreview({ data, venue, cache, preferences, onChange, openTrade }) {
  const $ = id => document.getElementById('similar-' + id);
  const demo = data.mode === 'demo';
  const account = $('account'), range = $('range'), backfill = $('backfill');
  const stats = $('stats'), status = $('status'), coverage = $('coverage');
  let closed, context, selection, snapshot, run, windows;
  const outcomes = $('outcomes'), trades = $('trades');
  outcomes.open = false;
  outcomes.hidden = true;
  trades.replaceChildren();
  $('preview').hidden = false;
  $('source').textContent = demo ? 'リプレイ · 架空の約定' : '取込履歴 · 費用控除後';
  $('filters').hidden = stats.hidden = backfill.hidden = true;
  status.textContent = coverage.textContent = $('regime').textContent = '';
  stats.replaceChildren();
  account.replaceChildren();
  range.value = preferences.range ?? '100';
  try {
    const file = reviewHistory({ venue, demo, spot: data.spot, perp: data.perp });
    const events = file.events.filter(e => e.venue === venue);
    const groups = new Map(events.map(e => [accountKey(e), e]));
    if (!groups.size) {
      if (preferences.group !== undefined) preferences.group = '';
      coverage.textContent = '取引レビューでこの取引所の約定履歴を取り込むと、似た局面の損益を確認できます。';
      return;
    }
    closed = reconstructPositions({ events }).closed;
    for (const [key, e] of groups) {
      const label = demo ? 'デモ口座' : e.account + (e.subaccount ? ' / ' + e.subaccount : '');
      account.append(new Option(label, key));
    }
    if (groups.has(preferences.group)) account.value = preferences.group;
    else if (preferences.group !== undefined) {
      account.prepend(new Option('口座を選択', ''));
      account.value = '';
    }
    preferences.group = account.value;
    $('filters').hidden = false;
    context = cache.context(data.spot);
  } catch {
    coverage.textContent = '取込履歴を読み込めません。取引レビューで履歴を確認してください。';
    return;
  }
  function stop() {
    run?.abort();
    run = null;
    status.textContent = '';
  }
  function draw() {
    snapshot = null;
    const group = account.value;
    backfill.hidden = true;
    outcomes.hidden = stats.hidden = true;
    trades.replaceChildren();
    stats.replaceChildren();
    $('regime').textContent = '';
    if (!group) {
      coverage.textContent = '参照していた口座の履歴が変更されました。口座を選んでください。';
      return;
    }
    const { cutoff, side } = selection;
    const decision = { symbol: 'SOL', openedAt: cutoff };
    const reference = context(decision);
    const { coverage: c, stats: results, eligibleRows, rows } = similarTrades({
      closed, group, selection: { cutoff, side, reference }, context, range: range.value,
    });
    if (!demo && (c.missing || !c.referenceReady)) {
      windows = reviewSpotWindows([decision, ...eligibleRows], context, Date.now(), 'SOL', null, cache.checked.get('SOL'));
      backfill.hidden = !windows.length;
      backfill.textContent = '不足分の現物足を取得（' + windows.length + '期間）';
    }
    if (!c.referenceReady) {
      coverage.textContent = '選択時点の現物5分足または出来高が不足しています。' +
        (backfill.hidden ? '別の足を選んでください。' : '不足分を取得するか、別の足を選んでください。');
      return;
    }
    $('regime').textContent = 'SOL ' + sideName(side) + ' ／ 現物5分足が' + regime(reference);
    stats.hidden = false;
    showStats(stats, results);
    if (results.count) {
      outcomes.hidden = false;
      outcomes.querySelector('summary').textContent = '直近' + count(Math.min(10, results.count)) + 'の純損益と約定を見る';
      showTrades(trades, rows, openTrade);
    }
    coverage.textContent = coverageText(c) +
      (results.count ? '当時の数量で集計。下位10%は' + count(results.tailCount) + '。' :
        c.missing ? '照合できた範囲に確定した類似取引はありません。' : 'この条件で損益が確定した取引はありません。') +
      (demo ? '' : ' 計画には口座名を除いた集計を保存します。');
    // A reference account is not proof that the user placed this order on it.
    // Preserve only the aggregate and selection, never its ID or raw fills.
    snapshot = { demo, cutoff, side, range: range.value, reference, stats: results, coverage: c };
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
      status.textContent = '照会を中断しました。取得済みの期間を反映しています。';
      return;
    }
    const controller = new AbortController();
    run = controller;
    backfill.textContent = '現物足の照会を中断';
    const total = windows.length;
    let completed = 0;
    status.textContent = 'CoinGecko（GeckoTerminal）のOrca SOL/USDCを照会中です。';
    const result = await backfillReviewSpot(windows, {
      signal: controller.signal,
      onRateLimit: ms => {
        status.textContent = '利用制限のため、' + Math.ceil(ms / 1000) + '秒後に再開します。';
      },
      onWindow(bars, key, times) {
        cache.add(bars, key, times);
        status.textContent = '現物足を照会中　' + (++completed) + ' / ' + total + '期間';
      },
    });
    if (controller !== run) return;
    changed();
    status.textContent = '現物足の照会 ' + result.completed + ' / ' + total + '期間。' +
      (result.lastError || '公開履歴にない足は未照合です。');
  };
  return {
    update(next) {
      if (selection?.cutoff === next.cutoff && selection.side === next.side) return;
      selection = next;
      changed();
    },
    snapshot: () => snapshot,
    dispose() {
      stop();
      account.onchange = range.onchange = backfill.onclick = null;
      account.replaceChildren();
      trades.replaceChildren();
      stats.replaceChildren();
    },
  };
}
