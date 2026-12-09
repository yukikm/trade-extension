import { demoMarket, loadMarket, loadChartMinute, PHOENIX_USD_ASSUMPTION } from './market.js';
import { dailyProjection } from './daily-pnl.js';
import { candleContext, replay, scenario } from './analysis.js';
import { chartBar, matchChartBar, matchChartSelection, simulationBar } from './live-chart.js';
import { historyKey } from './review-history.js';
import { reviewSpotCache } from './review-spot.js';
import { mountSimilarPreview, savedSimilar } from './similar-preview.js';
import { renderChart } from './chart.js';
import { disposeReview, planDestinations, renderReview } from './review-ui.js';
import { parseArchive, maxArchiveBytes } from './archive.js';
import { renderMarketDetails } from './market-details.js';
import { renderPresets, activePreset, matchesLiveConditions } from './presets.js';
import { showVenueMetrics } from './venue-metrics.js';
import { renderControlLab } from './control-lab.js';
import { addPlan, allPlans, removePlan } from './storage.js';

const $ = (id) => document.getElementById(id);
const dailyZones = new Set([Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', 'Asia/Tokyo', 'UTC']);
for (const zone of dailyZones) $('dailyZone').append(new Option(zone, zone));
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
let linkedBar;
try {
  if (sourceSymbol === 'SOL' && query.has('bar')) linkedBar = chartBar(sourceVenue, JSON.parse(query.get('bar')));
} catch { /* Invalid links leave the chart unselected. */ }
const requestedDemo = query.get('mode') === 'demo' && !sourceVenue;
$('mode').value = requestedDemo ? 'demo' : 'live';

let nativeOrder = null;
const orderToken = query.get('order');
if (orderToken && /^[a-f0-9-]{36}$/.test(orderToken) && sourceSymbol === 'SOL' && globalThis.chrome?.storage?.session) {
  const key = 'perp-atlas/order-view/' + orderToken;
  try {
    const receipt = (await chrome.storage.session.get(key))[key];
    if (receipt?.venue === sourceVenue && receipt.until > Date.now()) nativeOrder = receipt;
  } catch { /* The dashboard explains how to reopen unavailable order conditions. */ }
}
const missingOrder = Boolean(orderToken && !nativeOrder);
let requestedSimilar = Boolean(nativeOrder?.similar && location.hash === '#journal');
const routeSide = query.get('side');
if (sourceVenue === 'jupiter' && ['long', 'short'].includes(routeSide))
  $('draft').elements.side.value = routeSide;
let archive = null,
  context = {},
  nativeContext = null;
function showDetails() {
  renderMarketDetails($('market-details'), {
    data: page === 'analysis' && data?.mode === 'live' ? data : null,
    selectedTime,
    context,
    nativeContext: nativeContext?.simulationTime === selectedTime ? nativeContext : null,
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
let plans = [], reviewSelection = null, focusPlan = null;
let preview, previewPreferences = {}, spotCache = reviewSpotCache();
function clearPreview() {
  preview?.dispose();
  preview = null;
  $('similar-preview').hidden = true;
}
function showPreview() {
  if (page !== 'analysis' || !data || !Number.isFinite(selectedTime)) {
    clearPreview();
    return;
  }
  if ($('similar-preview').hidden) {
    preview = mountSimilarPreview({
      data, venue: $('venue').value, cache: spotCache, preferences: previewPreferences,
      onChange: () => text('save-msg', ''), openTrade: openSimilar,
    });
  }
  preview?.update(historySelection());
}
function selectedCutoff() {
  return nativeContext && nativeContext.simulationTime === selectedTime ? nativeContext.end : selectedTime + 300_000;
}
function historySelection() {
  const cutoff = selectedCutoff();
  return {
    start: nativeContext && nativeContext.simulationTime === selectedTime ? nativeContext.start : selectedTime,
    cutoff, side: $('draft').elements.side.value,
    ...previewPreferences,
  };
}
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
function dailyTime(asOf, timeZone) {
  const local = new Intl.DateTimeFormat('ja-JP', {
    timeZone, dateStyle: 'short', timeStyle: 'short',
  }).format(asOf);
  return local + ' ' + timeZone;
}
function dailyContext(daily) {
  return '自己申告 ' + number(daily.baseline) + '（' + dailyTime(daily.asOf, daily.timeZone) + '）';
}
function showDailyTime() {
  text('dailyAt', $('dailyPnl').disabled
    ? '分析する足が決まると入力できます。'
    : '基準時刻 ' + dailyTime(selectedCutoff(), $('dailyZone').value));
}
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
function renderPage({ preserveReview = false } = {}) {
  const requested = location.hash.slice(1);
  if (page === 'journal' && requested !== 'journal') disposeReview($('review-body'));
  page = Object.hasOwn(pages, requested) ? requested : 'analysis';
  for (const name of Object.keys(pages)) $(name).hidden = name !== page;
  for (const button of document.querySelectorAll('[data-page]')) {
    button.classList.toggle('active', button.dataset.page === page);
    button.setAttribute('aria-current', button.dataset.page === page ? 'page' : 'false');
  }
  showDetails();
  showPreview();
  text('title', pages[page]);
  document.title = pages[page] + ' · Perp Atlas';
  if (page === 'journal' && missingOrder && $('venue').value === sourceVenue && $('mode').value === 'live') {
    disposeReview($('review-body'));
  } else if (page === 'journal' && requestedSimilar && !data) {
    disposeReview($('review-body'));
    const all = el('button', '全履歴を表示');
    all.type = 'button';
    all.onclick = () => {
      requestedSimilar = false;
      renderPage();
    };
    $('review-body').append(el('p', '類似取引の表示には基準となる確定足が必要です。'), all);
  } else if (page === 'journal') {
    renderReview($('review-body'), {
      plans: contextPlans(),
      venue: $('venue').value,
      spot: data?.spot || [],
      perp: data?.perp || [],
      selection: reviewSelection,
      spotCache,
      focusPlan,
      preserveView: preserveReview,
      demo: $('mode').value === 'demo',
    });
    focusPlan = null;
  }
  if (page === 'plans') renderPlans();
  const tradeUrls = {
    bulk: 'https://app.bulk.trade/trade/SOL-USD',
    pacifica: 'https://app.pacifica.fi/trade/SOL',
    phoenix: 'https://www.phoenix.trade/SOL',
    gmtrade: 'https://gmtrade.xyz/trade/SOL-USD',
    jupiter: 'https://jup.ag/perps/long/SOL',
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
  let destinations;
  if (shown.length && $('mode').value === 'live' && !(missingOrder && $('venue').value === sourceVenue)) {
    try {
      destinations = planDestinations(shown);
    } catch {
      list.append(el('p', '取込履歴を読み込めないため、約定の照合状態を表示できません。'));
    }
  }
  for (const p of shown) {
    const box = el('article', undefined, 'plan-item');
    const scenarios = el('table');
    const amounts = el('div', undefined, 'amount-scroll');
    amounts.append(scenarios);
    scenarios.createCaption().textContent = '保存時の条件付き損益（費用控除後）';
    const head = scenarios.createTHead().insertRow();
    for (const label of ['出口', '今回', '比較']) head.append(el('th', label));
    const body = scenarios.createTBody();
    metric(body, '利確時', p.exits?.takeProfit, p.comparisonExits?.takeProfit);
    metric(body, '損切時', p.exits?.stopLoss, p.comparisonExits?.stopLoss);
    const daily = p.dailyProjection;
    if (daily) {
      metric(body, '下振れ後の当日損益', daily.current, daily.comparison);
    }
    if (p.capture) {
      const why = {open:'新規', increase:'増玉', reverse:'反転', 'open-or-increase':'新規または増玉'};
      box.append(el('p', '取引所の注文ボタン操作 · ' + (why[p.capture.purpose] || '新規分あり') +
        ' · 取引口座 ' + p.account + ' · ' + (p.capture.ruleVersion ? '休止ルール v' + p.capture.ruleVersion : 'このタブの休止条件')));
    }
    if (p.capture && p.status === 'no-estimate') {
      box.append(el('h3', venueNames[p.venue] + ' · SOL ' + (p.side === 'long' ? 'ロング' : 'ショート')),
        el('p', utc(p.time) + ' · 注文欄 ' + (p.capture.rawQuantity ?? p.inputValue) + ' ' + p.inputUnit),
        el('p', '操作時点の試算なし。約定は取引明細で照合できます。'),
        ...(p.preset ? [el('p','ルール ' + p.preset.name + ' v' + p.preset.version)] : []),
        el('p', '計画 ID　' + p.id));
    } else box.append(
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
      amounts,
      ...(daily ? [el('p', dailyContext(daily) + ' · ' + (daily.reason || '下位10%の平均を加算。他の建玉は固定。'))] : []),
      ...(p.venue === 'jupiter' && p.dataMode === 'live-order' ? [el('p','取引所の注文ボタンに表示された丸め済みのSOL建玉数量を使用。')] : []),
      ...(p.usdAssumption ? [el('p', p.usdAssumption)] : []),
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
    if (p.similarSnapshot) box.append(savedSimilar(p.similarSnapshot));
    if (destinations) {
      const state = destinations.get(p.id);
      if (state === 'closed' || state === 'open') {
        const open = el('button', state === 'open' ? '保有中の約定を見る' : '決済結果と比較する');
        open.onclick = () => {
          requestedSimilar = false;
          reviewSelection = null;
          focusPlan = p.id;
          location.hash = 'journal';
        };
        box.append(open);
      } else box.append(el('p', state === 'conflict' ? '取引レビューで照合内容を確認してください。' : '計画未照合'));
    }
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
    // Older Phoenix chart plans used the same conversion before it was stored in the record.
    plans = saved.map((plan) =>
      plan.venue === 'phoenix' && plan.mode === 'live' && !plan.usdAssumption
        ? { ...plan, usdAssumption: PHOENIX_USD_ASSUMPTION }
        : plan
    );
  } catch {
    text('status', 'この端末の保存済み計画を読み込めませんでした。');
  }
  if (page === 'plans' || page === 'journal') renderPage({ preserveReview: true });
}
function defaults() {
  const c = data?.perp.find((c) => c.time === selectedTime);
  const isLong = $('draft').elements.side.value === 'long';
  const take = Number($('targetPct').value || 2) / 100;
  const stop = Number($('stopPct').value || 1) / 100;
  for (const [id, factor] of [
    ['takeProfitPrice', isLong ? 1 + take : 1 - take],
    ['stopLossPrice', isLong ? 1 - stop : 1 + stop],
  ])
    $(id).value = c ? Number((c.close * factor).toPrecision(15)) : '';
}
function selectTime(time) {
  if (time !== selectedTime) $('dailyPnl').value = '';
  selectedTime = time;
  defaults();
  drawMarket();
  calculate();
}
function drawMarket() {
  const candle = data?.perp.find((c) => c.time === selectedTime);
  const linkedPeriod = $('chart-simulation');
  if (linkedPeriod && nativeContext && candle) {
    let source = '分析画面で選び直した5分足';
    if (nativeContext.simulationTime === selectedTime) {
      source = '取引所で選択した5分足';
      if (linkedBar.minutes === 1) source = '選択した1分足の終了時までに確定した5分足';
      if (linkedBar.minutes > 5) source = '区間内で最後に取得できた確定5分足';
    }
    linkedPeriod.textContent = '試算の入口は' + source + '（' + utc(selectedTime) + '開始）の終値です。類似取引の決済締切は ' +
      utc(selectedCutoff()) + ' です。';
  }
  renderChart($('chart'), { perp: data?.perp, spot: data?.spot, selectedTime, onSelect: selectTime });
  const ctx = (context =
    data && candle
      ? candleContext({ spot: data.spot, perp: data.perp, time: selectedTime, asOf: selectedCutoff() })
      : {});
  $('similar').disabled = !candle;
  $('dailyPnl').disabled = !candle;
  showDailyTime();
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
    showPreview();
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
    const sim = replay({ ...draft, priceBasis: data.priceBasis, spot: data.spot, perp: data.perp, asOf: selectedCutoff() });
    const exits = scenario({ ...draft, entryPrice });
    const other = scenario({ ...draft, entryPrice, notional: draft.compareNotional });
    const daily = dailyProjection({
      baseline: $('dailyPnl').value === '' ? null : $('dailyPnl').valueAsNumber,
      timeZone: $('dailyZone').value, asOf: selectedCutoff(), holdMinutes: draft.holdMinutes,
      current: sim.current.worstDecileMean, comparison: sim.comparison.worstDecileMean,
    });
    calc = { sim, draft, entryPrice, exits, other, daily };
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
    if (daily) {
      metric($('metrics'), '下振れ後の当日損益 · ' + dailyContext(daily) +
        (daily.reason ? ' · ' + daily.reason : ''), daily.current, daily.comparison);
    }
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
  const fromChart = mode === 'live' && venue === sourceVenue && query.has('bar') &&
    (venue !== 'bulk' || $('window').value === 'latest');
  const fromMarket = mode === 'live' && venue === sourceVenue && query.get('view') === 'market';
  const selectedBar = fromChart ? linkedBar : null;
  const chartEnd = selectedBar ? selectedBar.start + selectedBar.minutes * 60_000 : null;
  nativeContext = null;
  const linked = $('venue-candle');
  linked.hidden = !fromChart && !fromMarket;
  linked.replaceChildren();
  if (selectedBar) {
    linked.append(el('strong', venueNames[venue] + ' · SOL · 本番チャートの' + selectedBar.minutes + '分足'));
    linked.append(el('p', utc(selectedBar.start) + ' ～ ' + utc(chartEnd) +
      '　始値 ' + selectedBar.open + ' ／ 高値 ' + selectedBar.high + ' ／ 安値 ' + selectedBar.low + ' ／ 終値 ' + selectedBar.close));
  }
  if (fromChart) {
    const latest = el('a', '直近の市場を開く');
    const url = new URL(location.href);
    url.searchParams.delete('bar');
    latest.href = url.href;
    linked.append(latest);
  }
  const historical = venue === 'bulk' && mode === 'live' && $('window').value !== 'latest';
  const fileMode = historical && $('window').value === 'archive';
  $('window-label').hidden = mode !== 'live' || venue !== 'bulk';
  $('archive-import').hidden = !fileMode;
  reviewSelection = null;
  clearPreview();
  previewPreferences = {};
  spotCache = reviewSpotCache();
  $('dailyPnl').value = '';
  if (nativeOrder && venue === sourceVenue && mode === 'live') {
    if (!nativeOrder.applied) {
      applyPreset(nativeOrder.values);
      nativeOrder.applied = true;
    }
  } else {
    nativeOrder = null;
    requestedSimilar = false;
  }
  renderPresets($('presets'), {getDraft:readDraft, applyDraft:applyPreset, venue, mode,
    getOrderPreset:() => {
      const preset = nativeOrder?.preset;
      if (!preset?.conditions) return null;
      const inputs = {...readDraft(), targetPct:$('targetPct').valueAsNumber, stopPct:$('stopPct').valueAsNumber};
      return matchesLiveConditions(preset.conditions, inputs) ? preset : null;
    },
    onSelect:() => { if (nativeOrder) nativeOrder.preset = null; },
  });
  renderControlLab($('control-lab'), mode);
  const venueMetrics = $('venue-metrics');
  venueMetrics.replaceChildren();
  if (mode === 'live' && (venue !== sourceVenue || !sourceSymbol || sourceSymbol === 'SOL'))
    showVenueMetrics(venueMetrics,venue);
  data = null;
  selectedTime = null;
  defaults();
  drawMarket();
  calculate();
  renderPage();
  $('reload').hidden = mode !== 'live' || fileMode;
  $('provider-label').hidden = mode !== 'live' || fileMode;
  if (missingOrder && mode === 'live' && venue === sourceVenue) {
    text('status', '注文条件の有効期限が切れたか、読み込めませんでした。取引所の注文パネルから開き直してください。 ');
    const link = el('a', '注文条件を使わずに開く');
    const url = new URL(location.href);
    url.searchParams.delete('order');
    link.href = url.href;
    $('status').append(link);
    return;
  }
  if (fromChart && !selectedBar) {
    text('status', '選択足の市場・時刻・価格が不正です。取引所で選び直してください。');
    return;
  }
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
    function showMatch(matched) {
      const intervalChange = (bar) => bar ? pct((bar.close / bar.open - 1) * 100) : '取得できず';
      linked.append(el('p', '公開履歴と四本値が一致　｜　現物 ' + intervalChange(matched.spot) +
        ' ／ 先物 ' + intervalChange(matched.perp) + ' ／ 現物出来高（直前12本の中央値比） ' +
        (matched.volumeRatio == null ? '取得できず' : matched.volumeRatio.toFixed(2) + '×')));
      if (matched.previousClose !== null)
        linked.append(el('p', 'Phoenixの表示足は直前の終値を始値に使用。公開約定足の始値は ' + matched.perp.open + ' USD相当です。'));
    }
    let minuteMatch;
    if (selectedBar?.minutes === 1) {
      const minuteData = await loadChartMinute(venue, selectedBar.start);
      if (req !== revision) return;
      minuteMatch = matchChartBar(selectedBar, minuteData);
      showMatch(minuteMatch);
      for (const [title, href] of [['現物1分足（GeckoTerminal）', minuteData.spotUrl], ['取引所の1分足', minuteData.perpUrl]]) {
        const link = el('a', title);
        link.href = href;
        link.rel = 'noreferrer';
        link.target = '_blank';
        linked.append(link, '　');
      }
    }
    const result =
      mode === 'demo'
        ? demoMarket(venue)
        : fileMode
          ? archive
          : await loadMarket(venue, {
              spotProvider: $('provider').value,
              ...(historical ? { endTime: Date.UTC(2026, 11, 7) } : {}),
              ...(selectedBar ? { endTime: chartEnd, allowPerpOnly: true, chartMinutes: selectedBar.minutes } : {}),
            });
    if (req !== revision) return;
    if (!result.perp.length) throw new Error('対象期間の先物足は0件です。');
    if (selectedBar) {
      const matched = minuteMatch ?? await matchChartSelection(selectedBar, result);
      if (req !== revision) return;
      const simulationTime = simulationBar(selectedBar, result.perp);
      nativeContext = { ...matched, start: selectedBar.start, simulationTime };
      if (!minuteMatch) showMatch(matched);
      if (simulationTime == null) throw Error('選択時点で試算に使える確定5分足がありません。');
      const period = el('p');
      period.id = 'chart-simulation';
      linked.append(period);
      if (nativeOrder)
        linked.append(el('p', '注文パネルから引き継いだ入力 ' + nativeOrder.inputValue + ' ' +
          nativeOrder.inputUnit + ' ／ 読み込み時の元本 ' + number(nativeOrder.values.notional) +
          ' ／ 比較 ' + number(nativeOrder.values.compareNotional)));
    } else if (fromMarket) {
      const spot = result.spot.at(-1), perp = result.perp.at(-1);
      linked.append(el('strong', 'SOL 市況'), el('p', '現物終値 ' + number(spot?.close) + '（' + utc(spot?.time) +
        ' 開始） ／ 先物終値 ' + number(perp.close) + '（' + utc(perp.time) + ' 開始）'));
    }
    data = result;
    spotCache.setSource(data.spot);
    const proposalCandle = Date.UTC(2026, 11, 6, 0, 25);
    selectedTime = selectedBar ? nativeContext.simulationTime :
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
            routeNote +
            (result.usdAssumption ? '　' + result.usdAssumption : '')
    );
    if (requestedSimilar && location.hash === '#journal') reviewSelection = historySelection();
    defaults();
    drawMarket();
    calculate();
    renderPage({ preserveReview: true });
  } catch (err) {
    if (req === revision)
      text('status', '取得できませんでした。' + err.message + '　リプレイはオフラインで利用できます。');
  }
}
$('draft').oninput = (e) => {
  if (e.target.id === 'dailyZone') {
    $('dailyPnl').value = '';
    showDailyTime();
  }
  if (nativeOrder?.preset && ['notional','compareNotional','thresholdPct','holdMinutes','feeBps','slippageBps',
    'carryBpsPerHour','exitMode','targetPct','stopPct','takeProfitPrice','stopLossPrice'].includes(e.target.id)) {
    nativeOrder.preset = null;
    $('presets').querySelector('[role="status"]').textContent = '条件を変更したため、手動設定で試算します。';
  }
  if (e.target.name === 'side') defaults();
  if (e.target.id === 'exitMode') updateExitControls();
  calculate();
};
$('draft').onsubmit = async (e) => {
  e.preventDefault();
  if (!calc || $('save').disabled) return;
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
    asOf: selectedCutoff(),
    mean: sim.current.mean,
    comparisonMean: sim.comparison.mean,
    evaluated: sim.evaluated,
    status: sim.status,
    exits,
    comparisonExits: other,
    ...(data.usdAssumption ? { usdAssumption: data.usdAssumption } : {}),
    assumptions: data.usdAssumption ? [data.usdAssumption, ...sim.assumptions] : sim.assumptions,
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
    dailyPnl: calc.daily?.baseline ?? null,
    dailyProjection: calc.daily,
    similarSnapshot: preview?.snapshot() ?? null,
    version: 1,
  };
  // History, account and range can change without a new simulation.
  const submitted = calc;
  const stillShown = () => submitted === calc && (preview?.snapshot() ?? null) === record.similarSnapshot;
  $('save').disabled = true;
  try {
    await addPlan(record);
    await refreshPlans();
    if (stillShown()) text('save-msg', '計画を保存しました。');
  } catch {
    if (stillShown()) text('save-msg', '端末に保存できませんでした。空き容量を確認してください。');
  } finally {
    if (submitted === calc) $('save').disabled = false;
  }
};
for (const btn of document.querySelectorAll('[data-page]'))
  btn.onclick = () => {
    requestedSimilar = false;
    reviewSelection = null;
    if (location.hash === '#' + btn.dataset.page) renderPage();
    else location.hash = btn.dataset.page;
  };
window.addEventListener('hashchange', () => {
  // A completed read may already have rendered the new hash before this event.
  if (location.hash.slice(1) !== page) renderPage();
});
window.addEventListener('storage', event => {
  if ((event.key === null || event.key === historyKey) && page === 'analysis' && $('mode').value === 'live') {
    text('save-msg', '');
    clearPreview();
    showPreview();
  }
  if (page === 'plans' && $('mode').value === 'live') renderPlans();
});
window.addEventListener('focus', refreshPlans);
function applyPreset(rule) {
  if (rule.side === 'long' || rule.side === 'short') {
    $('draft').elements.side.value = rule.side;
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
  defaults();
  updateExitControls();
  calculate();
}
function openSimilar(positionId) {
  reviewSelection = { ...historySelection(), positionId };
  location.hash = 'journal';
}
$('similar').onclick = () => openSimilar();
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
