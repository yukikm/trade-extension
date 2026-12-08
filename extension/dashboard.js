import { demoMarket, loadMarket } from './market.js';
import { candleContext, replay, scenario } from './analysis.js';
import { renderChart } from './chart.js';
import { disposeReview, renderReview } from './review-ui.js';
import { parseArchive, maxArchiveBytes } from './archive.js';
import { renderMarketDetails } from './market-details.js';
import { renderPresets, activePreset } from './presets.js';
import { renderControlLab } from './control-lab.js';
import { addPlan, allPlans, removePlan } from './storage.js';

const $ = (id) => document.getElementById(id);
const venueNames = {
  bulk: 'BULK',
  pacifica: 'Pacifica',
  jupiter: 'Jupiter Perps',
  gmtrade: 'GMTrade',
  phoenix: 'Phoenix Perp',
};
const pages = { analysis: '注文前分析', journal: '取引レビュー', plans: '保存した計画' };
const query = new URLSearchParams(location.search);
const sourceVenue = query.get('venue');
if (Object.hasOwn(venueNames, sourceVenue)) $('venue').value = sourceVenue;
const sourceSymbol = query.get('symbol');
const requestedDemo = query.get('mode') === 'demo' && !sourceVenue;
$('mode').value = requestedDemo ? 'demo' : 'live';

const routeSide = query.get('side');
if (sourceVenue === 'jupiter' && ['long', 'short'].includes(routeSide))
  $('draft').elements.side.value = routeSide;
let archive = null,
  context = {};
function showDetails() {
  renderMarketDetails($('market-details'), {
    data: page === 'analysis' && data?.mode === 'live' ? data : null,
    selectedTime,
    context,
    provider: $('provider').value,
    sim: calc?.sim,
  });
}
let data,
  selectedTime,
  page,
  calc,
  revision = 0,
  plansRequest = 0;
let plans = [],
  similarAt = null;
const money = new Intl.NumberFormat('ja-JP', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const number = (value) => (Number.isFinite(value) ? money.format(value) : '—');
const pct = (value) => (Number.isFinite(value) ? (value > 0 ? '+' : '') + value.toFixed(2) + '%' : '—');
const utc = (time) =>
  Number.isFinite(time) ? new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—';
const text = (id, value) => {
  $(id).textContent = value;
};
function el(tag, value, cls) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (cls) node.className = cls;
  return node;
}
function contextPlans() {
  return plans.filter((p) => p.mode === $('mode').value && p.venue === $('venue').value);
}
function renderPage() {
  const requested = location.hash.slice(1);
  if (page === 'journal' && requested !== 'journal') disposeReview($('review-body'));
  page = Object.hasOwn(pages, requested) ? requested : 'analysis';
  for (const name of Object.keys(pages)) $(name).hidden = name !== page;
  for (const button of document.querySelectorAll('[data-page]')) {
    button.classList.toggle('active', button.dataset.page === page);
    button.setAttribute('aria-current', button.dataset.page === page ? 'page' : 'false');
  }
  showDetails();
  text('title', pages[page]);
  document.title = pages[page] + ' · Perp Atlas';
  if (page === 'journal')
    renderReview($('review-body'), {
      plans: contextPlans(),
      venue: $('venue').value,
      spot: data?.spot || [],
      perp: data?.perp || [],
      similarAt,
      demo: $('mode').value === 'demo',
    });
  if (page === 'plans') renderPlans();
  const tradeUrls = {
    bulk: 'https://app.bulk.trade/trade/SOL-USD',
    pacifica: 'https://app.pacifica.fi/trade/SOL',
  };
  const hostPage = tradeUrls[$('venue').value];
  $('native-entry').hidden = page !== 'analysis' || $('mode').value !== 'live' || !hostPage;
  if (hostPage) {
    $('trade-tab').href = hostPage;
    text('trade-tab', venueNames[$('venue').value] + ' のSOL注文画面を開く ↗');
  }
}
function renderPlans() {
  const list = $('plan-list');
  list.replaceChildren();
  const shown = contextPlans().sort((a, b) => b.time - a.time);
  text('plan-count', shown.length + ' 件');
  if (!shown.length)
    list.append(el('p', 'この取引所・データモードの計画はまだありません。注文前分析から保存できます。'));
  for (const p of shown) {
    const box = el('article', undefined, 'plan-item');
    const scenarios = el('table');
    scenarios.createCaption().textContent = '保存時の条件付き損益（費用控除後）';
    const head = scenarios.createTHead().insertRow();
    for (const label of ['出口', '今回', '比較']) head.append(el('th', label));
    const body = scenarios.createTBody();
    metric(body, '利確時', p.exits?.takeProfit, p.comparisonExits?.takeProfit);
    metric(body, '損切時', p.exits?.stopLoss, p.comparisonExits?.stopLoss);
    box.append(
      el(
        'h3',
        venueNames[p.venue] +
          ' · SOL ' +
          (p.side === 'long' ? 'ロング' : 'ショート') +
          '　' +
          number(p.notional)
      ),
      el(
        'p',
        '保存 ' +
          utc(p.time) +
          (p.dataMode === 'live-order'
            ? '　｜　注文欄 ' +
              p.inputValue +
              ' ' +
              p.inputUnit +
              '　｜　入口 ' +
              (p.quote?.source || '出典不明')
            : (p.dataMode === 'archive' ? ' · 持込履歴' : '') + '　｜　選択足 ' + utc(p.candleTime))
      ),
      el(
        'p',
        '入口 ' +
          number(p.entryPrice) +
          '　利確 ' +
          number(p.takeProfitPrice) +
          '　損切 ' +
          number(p.stopLossPrice) +
          '　比較元本 ' +
          number(p.compareNotional)
      ),
      scenarios,
      el(
        'p',
        '過去の出口条件　' +
          (p.exitMode === 'bracket'
            ? '利確幅 ' + p.targetPct + '% ／ 損切幅 ' + p.stopPct + '% または保有期限'
            : '保有時間で決済')
      ),
      el(
        'p',
        '保有 ' +
          p.holdMinutes +
          '分 · 現物変動幅 ' +
          p.thresholdPct +
          '% · 手数料 ' +
          p.feeBps +
          ' bp · 滑り ' +
          p.slippageBps +
          ' bp · 時間あたり保有費用 ' +
          p.carryBpsPerHour +
          ' bp'
      ),
      el(
        'p',
        '保存時の参考試算 ' +
          p.evaluated +
          '件 · 平均 ' +
          number(p.mean) +
          ' · 比較 ' +
          number(p.comparisonMean) +
          ' · 期待値は推定保留'
      ),
      el(
        'p',
        'ルール ' +
          (p.preset ? p.preset.name + ' v' + p.preset.version : '手動設定') +
          '　｜　計画 ID　' +
          p.id
      )
    );
    const button = el('button', 'この計画を削除');
    button.onclick = async () => {
      if (confirm('この計画を端末から削除しますか？')) {
        try {
          await removePlan(p.id);
          await refreshPlans();
        } catch {
          text('status', '計画を削除できませんでした。');
        }
      }
    };
    box.append(button);
    list.append(box);
  }
}
async function refreshPlans() {
  const req = ++plansRequest;
  try {
    const saved = await allPlans();
    if (
      req !== plansRequest ||
      (plans.length === saved.length && plans.every((p, i) => p.id === saved[i].id))
    )
      return;
    plans = saved;
  } catch {
    text('status', 'この端末の保存済み計画を読み込めませんでした。');
  }
  if (page === 'plans' || page === 'journal') renderPage();
}
function defaults() {
  const c = data?.perp.find((c) => c.time === selectedTime);
  const isLong = $('draft').elements.side.value === 'long';
  for (const [id, factor] of [
    ['takeProfitPrice', isLong ? 1.02 : 0.98],
    ['stopLossPrice', isLong ? 0.99 : 1.01],
  ])
    $(id).value = c ? (c.close * factor).toFixed(4) : '';
}
function selectTime(time) {
  selectedTime = time;
  defaults();
  drawMarket();
  calculate();
}
function drawMarket() {
  const candle = data?.perp.find((c) => c.time === selectedTime);
  renderChart($('chart'), { perp: data?.perp, spot: data?.spot, selectedTime, onSelect: selectTime });
  const ctx = (context =
    data && candle
      ? candleContext({ spot: data.spot, perp: data.perp, time: selectedTime, asOf: selectedTime + 300000 })
      : {});
  $('similar').disabled = !candle;
  text('last', number(data?.perp.at(-1)?.close));
  text('contract', venueNames[$('venue').value] + ' · 無期限先物');
  text('selected', candle ? '選択足 ' + utc(selectedTime) : '選択足 —');
  text('spot-change', pct(ctx.spotChangePct));
  text('perp-change', pct(ctx.perpChangePct));
  text('volume', Number.isFinite(ctx.volumeRatio) ? ctx.volumeRatio.toFixed(2) + '×' : '—');
  text('entry', '想定入口は選択足の終値 ' + number(candle?.close));
  const footer = $('sources');
  footer.replaceChildren();
  if (data) {
    for (const [label, url] of [
      [data.spotSource, data.spotUrl],
      [data.perpSource, data.perpUrl],
    ]) {
      if (footer.childNodes.length) footer.append('　/　');
      if (data.mode === 'live' && url?.startsWith('https://')) {
        const link = el('a', label);
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        footer.append(link);
      } else footer.append(label);
    }
    if (data.mode !== 'demo')
      footer.append('　欠損 現物 ' + data.missingSpot + '本・先物 ' + data.missingPerp + '本');
  }
}
function updateExitControls() {
  const disabled = $('exitMode').value !== 'bracket';
  $('bracket-fields').hidden = disabled;
  for (const id of ['targetPct', 'stopPct']) $(id).disabled = disabled;
}
function readDraft() {
  const d = { side: $('draft').elements.side.value, exitMode: $('exitMode').value };
  if (d.exitMode === 'bracket') {
    d.targetPct = $('targetPct').valueAsNumber;
    d.stopPct = $('stopPct').valueAsNumber;
  }
  for (const id of [
    'notional',
    'compareNotional',
    'thresholdPct',
    'holdMinutes',
    'feeBps',
    'slippageBps',
    'carryBpsPerHour',
    'takeProfitPrice',
    'stopLossPrice',
  ])
    d[id] = Number($(id).value);
  return d;
}
function metric(table, label, a, b) {
  const tr = el('tr');
  tr.append(el('td', label));
  for (const v of [a, b]) tr.append(el('td', number(v), v > 0 ? 'profit' : v < 0 ? 'loss' : undefined));
  table.append(tr);
}
function calculate() {
  try {
    compute();
  } finally {
    showDetails();
  }
}
function compute() {
  for (const id of ['top-profit', 'top-loss', 'top-mean']) {
    text(id, '—');
    $(id).className = '';
  }
  calc = null;
  text('save-msg', '');
  $('save').disabled = true;
  text('estimate', '');
  $('metrics').replaceChildren();
  $('evidence').replaceChildren();
  text('size-a', '今回');
  text('size-b', '比較');
  if (!data || !Number.isFinite(selectedTime)) {
    text('estimate', '市場データを取得すると試算できます。');
    return;
  }
  if (!Array.from($('draft').querySelectorAll('input')).every((input) => input.validity.valid)) {
    text('estimate', '各欄に有効な金額・条件を入力してください。');
    return;
  }
  const draft = readDraft();
  const entryPrice = data.perp.find((c) => c.time === selectedTime).close;
  const { side, takeProfitPrice, stopLossPrice } = draft;
  if (
    side === 'long'
      ? takeProfitPrice <= entryPrice || stopLossPrice >= entryPrice
      : takeProfitPrice >= entryPrice || stopLossPrice <= entryPrice
  ) {
    text('estimate', '利確・損切の価格を、選択した方向と想定入口に合わせてください。');
    return;
  }
  try {
    const sim = replay({ ...draft, spot: data.spot, perp: data.perp, asOf: selectedTime + 300000 });
    const exits = scenario({ ...draft, entryPrice });
    const other = scenario({ ...draft, entryPrice, notional: draft.compareNotional });
    calc = { sim, draft, entryPrice, exits, other };
    for (const [id, v] of [
      ['top-profit', exits.takeProfit],
      ['top-loss', exits.stopLoss],
      ['top-mean', sim.current.mean],
    ]) {
      text(id, number(v));
      $(id).className = v > 0 ? 'profit' : v < 0 ? 'loss' : '';
    }
    text('estimate', '推定保留　' + sim.reason);
    text('size-a', '今回 ' + number(draft.notional));
    text('size-b', '比較 ' + number(draft.compareNotional));
    metric($('metrics'), '利確価格での損益', exits.takeProfit, other.takeProfit);
    metric($('metrics'), '損切価格での損益', exits.stopLoss, other.stopLoss);
    for (const [label, key] of [
      ['勝った局面の平均', 'winMean'],
      ['負けた局面の平均', 'lossMean'],
      ['全局面の平均', 'mean'],
      ['下位10%の平均', 'worstDecileMean'],
    ])
      metric($('metrics'), label, sim.current[key], sim.comparison[key]);
    const daily = $('dailyPnl').valueAsNumber;
    const decisionTime = selectedTime + 300000;
    const sameDay =
      Math.floor(decisionTime / 86400000) ===
      Math.floor((decisionTime + draft.holdMinutes * 60000) / 86400000);
    if (Number.isFinite(daily) && !sameDay)
      metric($('metrics'), '当日損益（翌日決済のため保留）', null, null);
    if (Number.isFinite(daily) && sameDay && sim.evaluated)
      metric(
        $('metrics'),
        '下振れ後の当日損益（申告額基準）',
        daily + sim.current.worstDecileMean,
        daily + sim.comparison.worstDecileMean
      );
    const evidence = $('evidence');
    evidence.append(
      el('p', '対象 ' + utc(sim.period.start) + ' 〜 ' + utc(sim.period.end)),
      el(
        'p',
        '該当 ' +
          sim.signals +
          '件 · 評価 ' +
          sim.evaluated +
          '件 · 欠損 ' +
          sim.missing +
          '件 · 利益 ' +
          sim.current.wins +
          '件 · 損失 ' +
          sim.current.losses +
          '件'
      ),
      el('p', '後半の評価区間 ' + sim.holdout.count + '件 · 平均 ' + number(sim.holdout.mean)),
      el(
        'p',
        '評価母数 ' +
          sim.slots +
          '回 · 期末未確定 ' +
          sim.pending +
          '件 · 全局面の標準偏差 ' +
          number(sim.current.standardDeviation)
      ),
      ...sim.assumptions.map((str) => el('p', str))
    );
    if (sim.exitRule.exitMode === 'bracket') {
      evidence.append(
        el(
          'p',
          '出口ルールの除外　足の欠損・出来高不足 ' +
            sim.exclusions.missingBar +
            '件 · 同一足で両方に到達 ' +
            sim.exclusions.ambiguous +
            '件 · 水準を飛び越えた始値 ' +
            sim.exclusions.gap +
            '件'
        )
      );
    }
    if (sim.cases.length) {
      const list = el('details');
      list.append(el('summary', '直近の該当局面を確認'));
      for (const c of sim.cases.slice(-10).reverse())
        list.append(el('p', utc(c.time) + '　今回 ' + number(c.net) + '　比較 ' + number(c.comparisonNet)));
      evidence.append(list);
    }
    $('save').disabled = false;
  } catch (err) {
    text('estimate', '試算できません。' + err.message);
  }
}

async function load() {
  const req = ++revision,
    venue = $('venue').value,
    mode = $('mode').value;
  const historical = venue === 'bulk' && mode === 'live' && $('window').value !== 'latest';
  const fileMode = historical && $('window').value === 'archive';
  $('window-label').hidden = mode !== 'live' || venue !== 'bulk';
  $('archive-import').hidden = !fileMode;
  similarAt = null;
  $('dailyPnl').value = '';
  renderPresets($('presets'), { getDraft: readDraft, applyDraft: applyPreset, venue, mode });
  renderControlLab($('control-lab'), mode);
  data = null;
  selectedTime = null;
  defaults();
  drawMarket();
  calculate();
  renderPage();
  $('reload').hidden = mode !== 'live' || fileMode;
  $('provider-label').hidden = mode !== 'live' || fileMode;
  if (mode === 'live' && sourceSymbol && sourceSymbol !== 'SOL' && venue === sourceVenue) {
    text(
      'status',
      '取引所で選択中の ' +
        sourceSymbol +
        ' は市場データ未対応です。リプレイに切り替えるとSOLのデモを確認できます。'
    );
    return;
  }
  const routeNote =
    sourceVenue === venue && mode === 'live'
      ? (sourceSymbol
          ? '　取引所URLの銘柄 ' + sourceSymbol
          : '　取引所URLから銘柄を判別できないため、手動選択の SOL を表示。') +
        (sourceVenue === 'jupiter' && ['long', 'short'].includes(routeSide)
          ? '（方向の初期値はURLより取得）'
          : '')
      : '';
  text(
    'status',
    mode === 'demo' ? 'リプレイを準備しています。' : '公開市場の5分足を取得しています。' + routeNote
  );
  try {
    if (fileMode && !archive) {
      text('status', 'BULK SOL の相場ファイルを選択してください。選んだファイルはこのタブで読み込みます。');
      return;
    }
    const result =
      mode === 'demo'
        ? demoMarket(venue)
        : fileMode
          ? archive
          : await loadMarket(venue, {
              spotProvider: $('provider').value,
              ...(historical ? { endTime: Date.UTC(2026, 11, 7) } : {}),
            });
    if (req !== revision) return;
    if (!result.perp.length) throw new Error('対象期間の先物足は0件です。');
    data = result;
    const proposalCandle = Date.UTC(2026, 11, 6, 0, 25);
    selectedTime =
      historical && result.perp.some((bar) => bar.time === proposalCandle)
        ? proposalCandle
        : result.perp.at(-1).time;
    text(
      'status',
      mode === 'demo'
        ? 'リプレイ · 架空の相場と約定を使ったデモ　｜　5分足 · UTC'
        : (fileMode
            ? '持込履歴（出典はファイルの申告）'
            : historical
              ? '公開市場 · 企画書の検証期間'
              : '公開市場') +
            ' · ' +
            venueNames[venue] +
            '　｜　収録時の取得 ' +
            utc(result.fetchedAt) +
            '　｜　費用と約定条件は入力した仮定を使用' +
            routeNote
    );
    defaults();
    drawMarket();
    calculate();
    renderPage();
  } catch (err) {
    if (req === revision)
      text('status', '取得できませんでした。' + err.message + '　リプレイはオフラインで利用できます。');
  }
}
$('draft').oninput = (e) => {
  if (e.target.name === 'side') defaults();
  if (e.target.id === 'exitMode') updateExitControls();
  calculate();
};
$('draft').onsubmit = async (e) => {
  e.preventDefault();
  if (!calc) return;
  const { draft, sim, entryPrice, exits, other } = calc;
  const record = {
    ...draft,
    id: crypto.randomUUID(),
    time: Date.now(),
    venue: $('venue').value,
    mode: $('mode').value,
    symbol: 'SOL',
    entryPrice,
    preset: activePreset($('presets')),
    candleTime: selectedTime,
    asOf: selectedTime + 300000,
    mean: sim.current.mean,
    comparisonMean: sim.comparison.mean,
    evaluated: sim.evaluated,
    status: sim.status,
    exits,
    comparisonExits: other,
    assumptions: sim.assumptions,
    source: [data.spotSource, data.perpSource],
    dataMode: data.mode,
    results: {
      current: sim.current,
      comparison: sim.comparison,
      holdout: sim.holdout,
      period: sim.period,
      exitRule: sim.exitRule,
      exclusions: sim.exclusions,
      cases: sim.cases.map((c) => ({
        time: c.time,
        exitTime: c.exitTime,
        exitReason: c.exitReason,
        net: c.cashflows.net,
        comparisonNet: c.comparisonAmount,
      })),
    },
    dailyPnl: Number.isFinite($('dailyPnl').valueAsNumber) ? $('dailyPnl').valueAsNumber : null,
    version: 1,
  };
  const req = revision;
  $('save').disabled = true;
  try {
    await addPlan(record);
    await refreshPlans();
    if (req === revision) text('save-msg', '計画を保存しました。');
  } catch {
    if (req === revision) text('save-msg', '端末に保存できませんでした。空き容量を確認してください。');
  } finally {
    if (req === revision) $('save').disabled = !calc;
  }
};
for (const btn of document.querySelectorAll('[data-page]'))
  btn.onclick = () => {
    similarAt = null;
    if (location.hash === '#' + btn.dataset.page) renderPage();
    else location.hash = btn.dataset.page;
  };
window.addEventListener('hashchange', renderPage);
window.addEventListener('focus', refreshPlans);
function applyPreset(rule) {
  if (rule.side === 'long' || rule.side === 'short') {
    $('draft').elements.side.value = rule.side;
    defaults();
  }
  for (const key of [
    'notional',
    'compareNotional',
    'thresholdPct',
    'holdMinutes',
    'feeBps',
    'slippageBps',
    'carryBpsPerHour',
  ]) {
    if (rule[key] != null) $(key).value = rule[key];
  }
  $('exitMode').value = rule.exitMode ?? 'time';
  for (const id of ['targetPct', 'stopPct']) if (rule[id] != null) $(id).value = rule[id];
  updateExitControls();
  calculate();
}
$('similar').onclick = () => {
  similarAt = selectedTime;
  location.hash = 'journal';
};
$('provider').onchange = async () => {
  if ($('provider').value === 'local' && globalThis.chrome?.permissions) {
    try {
      const granted = await chrome.permissions.request({ origins: ['http://127.0.0.1/*'] });
      if (!granted) throw new Error();
    } catch {
      $('provider').value = 'public';
      text('status', 'ローカルAPIの読み取り許可を取得できませんでした。');
      return;
    }
  }
  load();
};
$('window').onchange = load;
$('archive-file').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  archive = null;
  load();
  const req = revision;
  try {
    if (file.size > maxArchiveBytes) throw new Error('2 MiB 以下のファイルを選んでください。');
    const parsed = parseArchive(await file.text());
    if (revision === req) {
      archive = parsed;
      load();
    }
  } catch (error) {
    if (revision === req) text('status', '相場ファイルを読み込めません。' + error.message);
  } finally {
    e.target.value = '';
  }
};
$('venue').onchange = load;
$('mode').onchange = load;
$('reload').onclick = load;
renderPage();
refreshPlans();
load();
