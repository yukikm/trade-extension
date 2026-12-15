import { confirmAction } from './confirm-action.js';
import { initFundamentalsSettings, mountFundamentals } from './fundamentals-page.js';
import { jupiterReceiptRevision } from './jupiter-receipt.js';
import { archiveCostSchedule, parseCostSchedule, quoteCurrency } from './historical-costs.js';
import { costPicker, replayCostDetails } from './historical-cost-ui.js';
import { publicMarketFetch, scopedMarketFetch } from './public-market-reads.js';
import { initCandleNewsSettings } from './candle-news-settings.js';
import { accountWrite, listenForAccountErasure, readAccountFence } from './account-erasure.js';
import { planAfterAccountErasure } from './account-erasure-db.js';
import { mountAccountErasure } from './account-erasure-ui.js';
import { mountPoolQuotes } from './pool-quote-ui.js';
import { mountVenueMargin } from './venue-margin-ui.js';
import { assessmentPicker, assessmentTitle, assessmentView } from './holdout-assessment-ui.js';
import { readAssessment } from './holdout-assessment.js';
import { mountExecution, savedExecution } from './execution-ui.js';
import { readBehaviorEvidence } from './behavior-review.js';
import { initNewsTimeline } from './news-timeline-ui.js';
import { mountSizeView } from './size-view.js';
import { sizeEntry } from './size-candidates.js';
import { compareDirections } from './direction-comparison.js';
import { initAssistanceSettings } from './assistance-settings.js';
import { publicFundamentals as publicComparisons } from './fundamentals-endpoint.js';
import { initExplanationSettings, mountExplanation, runOrderComparison } from './explanation-ui.js';
import { changePercent as pct, historyExplanation, marketExplanation, matchesOrderView, sizeExplanation, takeOrderView } from './pretrade-explanations.js';
import { pacificaOrderControl } from './pacifica-order-ui.js';
import { phoenixOrderControl } from './phoenix-order-ui.js';
import { jupiterReceiptControl } from './jupiter-receipt-ui.js';
import { jupiterReceiptConflicts } from './jupiter-match.js';
import { referenceControl } from './reference-ui.js';
import { isOrderAsset } from './markets.js';
import { isScheduledSignal } from './replay-signal.js';
import { showInterventions } from './interventions-ui.js';
import { tr } from './i18n.js';
import { planForDisplay } from './plan-labels.js';
import { demoMarket, loadMarket, loadChartMinute } from './market.js';
import { dailyOpeningTails, dailyOrderChanges, dailyProjection } from './daily-pnl.js';
import { candleContext, replay, scenario } from './analysis.js';
import { chartBar, matchChartBar, matchChartSelection, simulationBar } from './live-chart.js';
import { journalBaseline, storedHistory, historyRevisionKey, localHistoryChanges, refreshStoredHistory } from './review-history.js';
import { syncClickHistory } from './click-history.js';
import { takeClickReview } from './click-review.js';
import { reviewSpotCache } from './review-spot.js';
import { mountSimilarPreview, savedSimilar, regime } from './similar-preview.js';
import { replaySummary, periodGap } from './replay-summary.js';
import { formatVolumeRatio, hasSpotRegime } from './spot-regime.js';
import { reviewUsd } from './review-money.js';
import { renderChart } from './chart.js';
import { readReviewChat, disposeReview, planDestinations, renderReview, saveBulkLink } from './review-ui.js';
import { bulkClickLabel, bulkOrderPanel } from './bulk-order-ui.js';
import { parseArchive, maxArchiveBytes } from './archive.js';
import { renderMarketDetails } from './market-details.js';
import { renderPresets, activePreset, matchesLiveConditions } from './presets.js';
import { showVenueMetrics } from './venue-metrics.js';
import { renderControlLab } from './control-lab.js';
import './position-change.js';
import './position-estimate-ui.js';
import { freezeAssessment, freezePlanEvidence, packEvidence } from './plan-evidence.js';
import { encodeRecordedBooks } from './public-book-archive.js';
import { savedPlanEvidence } from './plan-evidence-ui.js';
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
const pages = { analysis: tr('注文前分析', 'Pre-trade analysis'), journal: tr('取引レビュー', 'Trade review'), plans: tr('保存した計画', 'Saved plans') };
// The portable HTML is a replay viewer. Even a copied exchange link must
// never enable live data, account lookup or order handoff in this build.
const replayOnly = document.documentElement.hasAttribute('data-replay-only');
if (replayOnly) {
  $('mode').querySelector('[value="live"]').remove();
  $('mode').closest('label').hidden = true;
}
const params = new URLSearchParams(location.search);
const requestedDemo = replayOnly || params.get('mode') === 'demo';
// A replay URL may select a market, but never consume an exchange handoff.
const query = requestedDemo ? new URLSearchParams() : params;
const sourceVenue = query.get('venue');
if (Object.hasOwn(venueNames, params.get('venue'))) $('venue').value = params.get('venue');
const requestedSymbol = params.get('symbol');
const sourceSymbol = requestedSymbol?.toUpperCase() ?? null;
function chooseAsset(symbol) {
  if (!isOrderAsset(symbol)) return false;
  const list = $('asset');
  if (![...list.options].some(option => option.value === symbol)) list.add(new Option(symbol, symbol));
  list.value = symbol;
  return true;
}
// An exchange can show fills even without a ticker in the URL. Preserve
// that scope for review without selecting a different asset for analysis.
const fromUnspecifiedMarket = !sourceSymbol && ['#journal','#plans'].includes(location.hash) &&
  Object.hasOwn(venueNames, sourceVenue) && Number.isInteger(globalThis.PerpAtlasDetail?.tabId ?? (await globalThis.chrome?.tabs?.getCurrent?.())?.openerTabId);
const historyOnly = !requestedDemo && !isOrderAsset(sourceSymbol) && (Boolean(sourceSymbol) || fromUnspecifiedMarket);
if (isOrderAsset(sourceSymbol)) chooseAsset(sourceSymbol);
else if (historyOnly) {
  // Leave every supported asset selectable, including the default SOL.
  const prompt = new Option(tr('銘柄を選択', 'Select an asset'), '');
  prompt.disabled = true;
  $('asset').prepend(prompt);
}
const selectedAsset = () => $('asset').value;
let manualMarket = false;
let linkedBar;
try {
  if (isOrderAsset(sourceSymbol) && query.has('bar')) linkedBar = chartBar(sourceVenue, JSON.parse(query.get('bar')), Date.now(), sourceSymbol);
} catch { /* Invalid links leave the chart unselected. */ }
const reviewLink = (query.has('review') || query.has('openedTrade')) && location.hash === '#journal';
$('mode').value = requestedDemo ? 'demo' : 'live';
initExplanationSettings();
initFundamentalsSettings($('fundamentals-settings'));
let comparisonCache, sizeView;
const newsTimeline=initNewsTimeline($('news-timeline'), {changed() {
  if ($('assistance-settings').open) void assistance.refresh();
}});
const assistance = initAssistanceSettings({readEvidence(feature) {
  if (feature === 'news') return page === 'analysis' ? newsTimeline.evidence() : null;
  if (feature === 'behavior') return page === 'journal' ? readBehaviorEvidence() : null;
  if (feature === 'chat') return page === 'journal' ? readReviewChat($('review-body')) : null;
  if (feature === 'size') return sizeView?.evidence();
  if (feature !== 'direction' || !calc || !data || page !== 'analysis') return null;
  if (comparisonCache?.source === calc) return comparisonCache.value;
  const context = { ...calc.draft, venue:data.exchange, symbol:data.symbol,
    costSchedule:data.mode === 'demo' ? null : replayCosts.get(), priceBasis:data.priceBasis,
    spot:data.spot, perp:data.perp, asOf:selectedCutoff() };
  const comparison = compareDirections(context);
  comparison.market = data.exchange + ' / ' + data.symbol;
  const value = { comparison, revision: JSON.stringify(comparison), values:{
    long_net:comparison.long.mean, short_net:comparison.short.mean, holdout_count:comparison.evaluation.count,
    verdict:comparison.verdict, reason:comparison.reason } };
  comparisonCache = {source:calc, value};
  return value;
}});
// Pairing now belongs only to the optional additional tools in the beta.
if (publicComparisons) $('assistance-settings').append($('ai-settings'));
initCandleNewsSettings();
async function prepareLiveHistory() {
  try { return await refreshStoredHistory(); }
  catch { return null; } // The journal reports unreadable or unavailable storage.
}
if (!requestedDemo) await prepareLiveHistory();
// An invalid or expired receipt still needs an explicit empty selection.
// Otherwise the journal would open the first account by default.
let focusTrade = reviewLink ? await takeClickReview(query.get('review'), sourceVenue, sourceSymbol) ?? {} : null;
if (reviewLink && query.has('review')) {
  const clean = new URL(location.href);
  clean.searchParams.delete('review');
  clean.searchParams.set('openedTrade', '1');
  history.replaceState(history.state, '', clean);
}

const orderToken = query.get('order');
let nativeOrder = isOrderAsset(sourceSymbol) ? await takeOrderView(orderToken, sourceVenue, sourceSymbol) : null;
let focusComparison = nativeOrder?.explain === true;
let missingOrder = Boolean(orderToken && !nativeOrder);
let requestedSimilar = Boolean(nativeOrder?.similar && location.hash === '#journal');
let similarLoading = false;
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
let loadLifetime, lastPublicRead;
let data,
  selectedTime,
  page,
  calc,
  revision = 0,
  plansRequest = 0;
const erasingAccounts = new Map();
let plans = [], reviewSelection = null, focusPlan = null;
// Deleting a plan or changing its matched order ID in IndexedDB does not
// generate a window storage event. Subscribe after the initial async reads.
const planChanges = new BroadcastChannel('perp-atlas/plan-changes');
planChanges.onmessage = () => {
  window.dispatchEvent(new Event('perp-plans-changed'));
  void refreshPlans();
};
let refreshImpact, preview, previewPreferences = {}, spotCache = reviewSpotCache();
const explanationMounts = [];
const marketBox = el('div'), historyBox = el('div'), sizeBox = el('div');
marketBox.id = 'explain-market';
historyBox.id = 'explain-history';
sizeBox.id = 'explain-size';
$('selected').parentElement.after(marketBox);
const comparisonChart = globalThis.PerpAtlasDetail ? setupPanelComparison() : null;
$('similar-outcomes').before(historyBox);
$('metrics').closest('.amount-scroll').after(sizeBox);

function revealEvidence(target) {
  const section = target.closest('details');
  if (section) section.open = true;
  if (!target.matches('summary, button')) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'center' });
}

function clearExplanations() {
  for (const dispose of explanationMounts.splice(0)) dispose();
}

function showExplanations() {
  // Asynchronous assessment reads can rebuild the questions just after an
  // order handoff. Preserve focus only while the same trigger still owns it.
  const focused = [marketBox, sizeBox, historyBox].find(box =>
    box.querySelector('.ai-question') === document.activeElement);
  clearExplanations();
  if (page !== 'analysis' || !data || !Number.isFinite(selectedTime)) return;
  const replay = data.mode === 'demo', oracle = data.priceBasis === 'oracle';
  const add = (box, options, open) => {
    if (options) explanationMounts.push(mountExplanation(box, { ...options, open }));
    if (focused === box) box.querySelector('.ai-question')?.focus({ preventScroll: true });
  };
  add(marketBox, { ...marketExplanation({ selectedTime, context, replay, oracle }), oracle },
    next => revealEvidence($(next === 'open_volume' ? 'volume' : 'spot-change').parentElement));
  if (!calc) return;
  const { sim } = calc, book = $('execution-model').open;
  const execution = calc.nativeBookExecution ?? calc.execution;
  const sample = () => revealEvidence($('evidence').children[1] ?? $('evidence'));
  add(sizeBox, sizeExplanation({ sim, execution, book, replay, oracle }), next => {
    if (book) revealEvidence(next === 'open_costs' ? $('execution-result').nextElementSibling : $('execution-result'));
    else if (next === 'open_costs') revealEvidence($('evidence').querySelector('[data-cost]') ?? $('evidence'));
    else sample();
  });
  add(historyBox, historyExplanation({ sim, replay, oracle, snapshot: preview?.explanationSnapshot(), ...historySelection() }),
    next => next === 'open_sample' ? sample() : revealEvidence($('similar-outcomes').querySelector('summary')));
}

function clearPreview() {
  clearExplanations();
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
      expectedRevision: nativeOrder?.historyRevision,
      onChange: () => {
        sizeView?.sync();
        text('save-msg', '');
        showExplanations();
      }, openTrade: openSimilar,
    });
  }
  if (!preview?.update(historySelection())) showExplanations();
}
function selectedCutoff() {
  return nativeContext && nativeContext.simulationTime === selectedTime ? nativeContext.end : selectedTime + 300_000;
}
function historySelection() {
  const cutoff = selectedCutoff();
  return {
    start: nativeContext && nativeContext.simulationTime === selectedTime ? nativeContext.start : selectedTime,
    cutoff, symbol: data.symbol, side: $('draft').elements.side.value,
    ...previewPreferences,
  };
}
const number = (value) => (Number.isFinite(value) ? reviewUsd(value, false) : '—');
const count = value => Number.isSafeInteger(value) ? value.toLocaleString('ja-JP') + tr('件', '') : '—';
const utc = (time) =>
  Number.isFinite(time) ? new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—';
function dailyTime(asOf, timeZone) {
  const local = new Intl.DateTimeFormat(tr('ja-JP', 'en-US'), {
    timeZone, dateStyle: 'short', timeStyle: 'short',
  }).format(asOf);
  return local + ' ' + timeZone;
}
function dailyContext(daily) {
  if (Object.hasOwn(venueNames,daily.source)) {
    const label = venueNames[daily.source] + tr(' 自動取得 ', ' automatic P&L ');
    const scope = daily.account && [daily.account, ...(daily.source === 'phoenix' ? ['PDA ' + daily.pdaIndex + ' / ' + daily.subaccount] : [])].join(' · ');
    const bounds = Number.isSafeInteger(daily.start) && Number.isSafeInteger(daily.end)
      ? dailyTime(daily.start,daily.timeZone) + ' – ' + dailyTime(daily.end,daily.timeZone) : null;
    return [label + number(daily.baseline),scope,dailyTime(daily.enteredAt,daily.timeZone),bounds,daily.coverage,daily.valuationNote,daily.projectionNote].filter(Boolean).join(' · ');
  }
  return tr('自己申告 ', 'Reported P&L ') + number(daily.baseline) + tr('（', ' (') + dailyTime(daily.asOf, daily.timeZone) + tr('）', ')') + (daily.projectionNote ? ' · ' + daily.projectionNote : '');
}
function showDailyTime() {
  text('dailyAt', $('dailyPnl').disabled
    ? tr('分析する足が決まると入力できます。', 'Select a candle to enter realized P&L.')
    : tr('基準時刻 ', 'As of ') + dailyTime(selectedCutoff(), $('dailyZone').value));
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
function signalDescription({ signalMode, reference, thresholdPct }) {
  if (signalMode === 'quarterHourly') return tr('直近72時間、15分ごとに入る', 'Entries every 15 minutes over the last 72 hours');
  if (signalMode === 'hourly') return tr('直近72時間の毎時00分', 'Hourly entries over the last 72 hours');
  if (signalMode !== 'similar') return tr('現物15分変動幅 ', '15-minute spot move ') + thresholdPct + '%';
  return reference
    ? tr('類似局面 · ', 'Similar setups · ') + utc(reference.time) + tr(' 開始の現物5分足が', ' spot candle (5 min) · ') + regime(reference)
    : tr('類似局面 · 基準の現物5分足を照合できません', 'Similar setups · Unable to verify the reference spot candle');
}

function periodComparison(results) {
  const { earlier, later } = results.split;
  const block = el('div', undefined, 'replay-periods');
  const scroll = el('div', undefined, 'amount-scroll');
  const table = el('table', undefined, 'numbers');
  table.createCaption().textContent = tr('期間別の1回平均（費用控除後）', 'Average net P&L by period');
  const header = table.createTHead().insertRow();
  for (const label of [tr('判定期間', 'Period'), tr('今回', 'Current'), tr('比較', 'Comparison')]) {
    const cell = el('th', label);
    cell.scope = 'col';
    header.append(cell);
  }
  const body = table.createTBody();
  function addRow(label, a, b, signed = true) {
    const row = body.insertRow();
    const heading = el('th', label);
    heading.scope = 'row';
    row.append(heading);
    for (const value of [a, b]) {
      const cell = row.insertCell();
      cell.textContent = reviewUsd(value, signed);
      if (signed && Number(value)) cell.className = value > 0 ? 'profit' : 'loss';
    }
  }
  addRow(tr('前半 · ', 'Earlier · ') + count(earlier.count), earlier.exact.mean, earlier.exact.comparisonMean);
  addRow(tr('後半 · ', 'Later · ') + count(later.count), later.exact.mean, later.exact.comparisonMean);
  addRow(tr('平均の開き', 'Absolute difference'), periodGap(results.split, 'mean'), periodGap(results.split, 'comparisonMean'), false);
  scroll.append(table);
  const crossing = results.evaluated - earlier.count - later.count;
  block.append(scroll, el('small', tr('後半は ', 'The final period starts at ') + utc(results.period.holdoutStart) +
    tr(' からの約30%。', ' and covers about 30% of the timeline. ') + (crossing ? tr('境界をまたぐ', 'Trades crossing the boundary (count: ') + crossing + tr('件は全体にのみ含めます。', ') are included only in the overall results. ') : '') +
    (earlier.count && later.count ? tr('平均の開きは丸める前の金額で計算します。', 'The difference uses unrounded averages.') : tr('両期間に評価例がそろうと平均の開きを表示します。', 'Both periods need at least one result to compare averages.'))));
  return block;
}

function sampleCounts(results) {
  return tr('判定 ', 'Signals checked ') + results.slots.toLocaleString('ja-JP') + tr('回 · 現物不足 ', ' · Missing spot data ') + count(results.missingSpot) +
    tr(' · 該当 ', ' · Matches ') + count(results.signals) + tr('のうち評価 ', ' · Evaluated ') + count(results.evaluated) +
    tr('、期末未確定 ', ' · Still open at cutoff ') + count(results.pending) + tr('、執行条件で除外 ', ' · Excluded by fill conditions ') + count(results.missingPerp);
}
function contextPlans() {
  return plans.filter((p) => p.mode === $('mode').value && p.venue === $('venue').value);
}
function navigate(page) {
  // A subframe hash navigation must not add entries to the exchange's Back stack.
  if (globalThis.PerpAtlasDetail) location.replace('#' + page);
  else location.hash = page;
}
function renderPage({ preserveReview = false, marketArrived = false } = {}) {
  const requested = location.hash.slice(1);
  const reusePlans = marketArrived && page === 'plans' && requested === 'plans';
  // The worker may have saved a click while this dashboard stayed focused.
  if (page && page !== requested && (requested === 'plans' || requested === 'journal')) void refreshPlans();
  if (page === 'journal' && requested !== 'journal') disposeReview($('review-body'));
  const previousPage = page;
  if (globalThis.PerpAtlasDetail && previousPage && previousPage !== requested) window.scrollTo(0, 0);
  page = Object.hasOwn(pages, requested) ? requested : 'analysis';
  if (previousPage !== page) showFundamentals(fundamentalTarget);
  sizeView?.sync();
  if ($('assistance-settings').open) void assistance.refresh();
  showReplayGuide();
  const symbol = selectedAsset();
  $('status').hidden = ['journal','plans'].includes(page) && !symbol && historyOnly && !missingOrder && !query.has('bar');
  $('asset-label').hidden = page !== 'analysis' && !(page === 'journal' && $('mode').value === 'demo');
  if ($('asset-label').hidden) closePicker();
  $('add-asset').hidden = $('asset-label').hidden || !$('asset-picker').hidden;
  mountAccountErasure($('account-erasure'), page === 'journal' && $('mode').value === 'live' ? $('venue').value : null);
  showInterventions($('interventions'), page === 'journal' && $('mode').value === 'live' ? $('venue').value : null);
  for (const name of Object.keys(pages)) $(name).hidden = name !== page;
  for (const button of document.querySelectorAll('[data-page]')) {
    button.classList.toggle('active', button.dataset.page === page);
    button.setAttribute('aria-current', button.dataset.page === page ? 'page' : 'false');
  }
  showDetails();
  showPreview();
  text('title', pages[page]);
  document.title = pages[page] + ' · Perp Atlas';
  if (page === 'journal' && !manualMarket && missingOrder && $('venue').value === sourceVenue && $('mode').value === 'live') {
    disposeReview($('review-body'));
  } else if (page === 'journal' && requestedSimilar && (!data ||
      !hasSpotRegime(spotCache.context(data.spot)({ symbol, openedAt:selectedCutoff() })))) {
    disposeReview($('review-body'));
    const message = el('p', similarLoading
      ? tr(symbol + 'の値動きと出来高を確認中…', 'Checking ' + symbol + ' price moves and volume…')
      : tr(symbol + 'の値動きと出来高が揃わず、似た取引を絞り込めません。',
        'Not enough ' + symbol + ' price and volume data to find similar trades.'));
    message.setAttribute('role','status');
    $('review-body').append(message);
    if (!similarLoading) {
      const retry = el('button', tr('相場を再取得', 'Reload market data'));
      retry.type = 'button';
      retry.onclick = () => load({ refreshMarket:true, keepPosition:true });
      $('review-body').append(retry);
    }
    const all = el('button', tr('全履歴を表示', 'Show full history'));
    all.type = 'button';
    all.onclick = () => {
      requestedSimilar = false;
      reviewSelection = null;
      renderPage();
    };
    $('review-body').append(all);
  } else if (page === 'journal') {
    renderReview($('review-body'), {
      previewChat:()=>assistance.previewChat(),
      plans: contextPlans(),
      venue: $('venue').value,
      spot: data?.spot || [],
      perp: data?.perp || [],
      selection: reviewSelection,
      spotCache, sourceSymbol: symbol, activitySymbol: symbol || sourceSymbol,
      focusPlan, focusTrade,
      preserveView: preserveReview,
      demo: $('mode').value === 'demo',
    });
    focusPlan = null;
    focusTrade = null;
  }
  // Saved plan data has its own refresh cycle. A delayed quote must not
  // detach an open replay or an in-flight order check on this page.
  if (page === 'plans' && !reusePlans) renderPlans();
  showTradeLink();
}
function showTradeLink() {
  const symbol = selectedAsset();
  const side = $('draft').elements.side.value === 'short' ? 'short' : 'long';
  const tradeUrls = {
    bulk: 'https://app.bulk.trade/trade/SOL-USD',
    pacifica: 'https://app.pacifica.fi/trade/SOL',
    phoenix: 'https://www.phoenix.trade/SOL',
    gmtrade: 'https://gmtrade.xyz/trade/SOL-USD',
    jupiter: 'https://jup.ag/perps/' + side + '/SOL',
  };
  const hostPage = symbol && tradeUrls[$('venue').value]?.replace('SOL', $('venue').value === 'jupiter' && symbol !== 'SOL' ? 'SOL-' + symbol : symbol);
  $('native-entry').hidden = page !== 'analysis' || $('mode').value !== 'live' || !hostPage;
  if (hostPage) {
    $('trade-tab').href = hostPage;
    text('trade-tab', venueNames[$('venue').value] + tr(' の' + symbol + '注文画面を開く ↗', ' ' + symbol + ' trading page ↗'));
  }
}
function renderPlans() {
  const list = $('plan-list');
  list.replaceChildren();
  const shown = contextPlans().sort((a, b) => b.time - a.time);
  text('plan-count', shown.length + tr(' 件', shown.length === 1 ? ' plan' : ' plans'));
  if (!shown.length) {
    const empty = el('div', undefined, 'plans-empty');
    const link = el('a', tr('注文前分析を開く →', 'Open pre-trade analysis →'));
    link.href = '#analysis';
    empty.append(el('p', tr('この取引所・データモードの計画はまだありません。', 'No plans for this exchange and mode yet.')), link);
    list.append(empty);
  }
  let destinations;
  if (shown.length && $('mode').value === 'live' && !(!manualMarket && missingOrder && $('venue').value === sourceVenue)) {
    try {
      destinations = planDestinations(shown);
    } catch {
      list.append(el('p', tr('取込履歴を読み込めないため、約定の照合状態を表示できません。', 'Could not load the imported history to match fills.')));
    }
  }
  const jupiterConflicts = jupiterReceiptConflicts(plans);
  for (const p of shown) {
    const box = el('article', undefined, 'plan-item');
    if (p.positionComparison) {
      const position = el('section');
      globalThis.PerpAtlasPositionEstimateUI.render(position,p.positionComparison);
      box.append(position);
    }
    const scenarios = el('table');
    const amounts = el('div', undefined, 'amount-scroll');
    amounts.append(scenarios);
    scenarios.createCaption().textContent = p.positionComparison ? tr('全量を新規と仮定した参考試算','Reference assuming the entire order opens new exposure') : tr('保存時の条件付き損益（費用控除後）', 'Estimated net P&L at save time');
    const head = scenarios.createTHead().insertRow();
    for (const label of [tr('出口', 'Exit'), tr('今回', 'Current'), tr('比較', 'Comparison')]) head.append(el('th', label));
    const body = scenarios.createTBody();
    metric(body, tr('利確時', 'At take profit'), p.exits?.takeProfit, p.comparisonExits?.takeProfit);
    metric(body, tr('損切時', 'At stop loss'), p.exits?.stopLoss, p.comparisonExits?.stopLoss);
    const daily = p.dailyProjection;
    if (daily) {
      metric(body, tr('下振れ後の当日損益', 'Daily P&L after downside'), daily.current, daily.comparison);
    }
    if (p.capture) {
      const why = {unknown:tr('用途未確認','Purpose unverified'), reduce:tr('縮小','Reduce'), close:tr('全決済','Close'), open:tr('新規', 'Open'), increase:tr('増玉', 'Add'), reverse:tr('反転', 'Reverse'), 'open-or-increase':tr('新規または増玉', 'Open or add')};
      box.append(el('p', tr('取引所の注文ボタン操作 · ', 'Exchange order button · ') + (why[p.capture.purpose] || tr('新規分あり', 'Includes new exposure')) +
        (p.venue === 'bulk' ? ' · ' + bulkClickLabel(p) : '') +
        tr(' · 取引口座 ', ' · Account ') + p.account + ' · ' + (p.capture.ruleVersion ? tr('休止ルール v', 'Order safeguards v') + p.capture.ruleVersion : tr('このタブの休止条件', 'Safeguards for this tab'))));
    }
    if (!p.capture && p.orderIntent) box.append(el('p',tr(
      '注文前に手動で保存した計画です。','Manually saved pre-trade plan.')));
    if (p.capture && p.status === 'no-estimate') {
      box.append(el('h3', venueNames[p.venue] + ' · ' + p.symbol + ' ' + (p.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short'))),
        el('p', utc(p.time) + tr(' · 注文欄 ', ' · Order field ') + (p.capture.rawQuantity ?? p.capture.displayedQuantity ?? p.inputValue) + ' ' + p.inputUnit),
        el('p', tr('操作時点の試算なし。約定は取引明細で照合できます。', 'No estimate at the time of the action. Check fills in Trade review.')),
        ...(p.capture.confirmation ? [el('p', p.capture.confirmation.route + ' · ' +
          (p.capture.confirmation.activation === 'enter-click' ? 'Enter' : tr('ボタン', 'Button')) +
          tr(' · 入力版 ', ' · Input revision ') + p.capture.confirmation.inputRevision)] : []),
        ...(p.preset ? [el('p',tr('ルール ', 'Rule ') + p.preset.name + ' v' + p.preset.version)] : []),
        el('p', tr('計画 ID　', 'Plan ID ') + p.id));
    } else box.append(
      el(
        'h3',
        venueNames[p.venue] +
          ' · ' + p.symbol + ' ' +
          (p.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short')) +
          tr('　', ' ') +
          number(p.notional)
      ),
      el(
        'p',
        tr('保存 ', 'Saved ') +
          utc(p.time) +
          (p.dataMode === 'live-order'
            ? (p.manualSize ? tr('　｜　手入力 ', '  | Manual size ') : tr('　｜　注文欄 ', '  | Order field ')) +
              p.inputValue +
              ' ' +
              p.inputUnit +
              tr('　｜　入口 ', '  | Entry ') +
              (p.quote?.source || tr('出典不明', 'Unknown source'))
            : (p.dataMode === 'archive' ? tr(' · 持込履歴', ' · Imported history') : '') + tr('　｜　選択足 ', '  | Candle ') + utc(p.candleTime))
      ),
      el(
        'p',
        tr('入口 ', 'Entry ') +
          number(p.entryPrice) +
          tr('　利確 ', ' · Take profit ') +
          number(p.takeProfitPrice) +
          tr('　損切 ', ' · Stop loss ') +
          number(p.stopLossPrice) +
          tr('　比較元本 ', ' · Comparison notional ') +
          number(p.compareNotional)
      ),
      ...(p.orderTicket?.operation === 'reduceOnly' ? [] : [amounts]),
      ...(daily ? [el('p', dailyContext(daily) + ' · ' + (daily.reason || (daily.changes ? tr('独立評価の当日受払の下位10%平均を加算。', 'Adds the worst 10% mean of same-day independent net receipts.') : tr('新規入口の下位10%の平均を加算。他の建玉は固定。', 'Adds the worst 10% average for a fresh entry, holding other positions fixed.'))))] : []),
      ...(p.venue === 'jupiter' && p.dataMode === 'live-order' && !p.manualSize ? [el('p',tr('取引所の注文ボタンに表示された丸め済みの' + p.symbol + '建玉数量を使用。', 'Uses the rounded ' + p.symbol + ' position size shown on the exchange order button.'))] : []),
      ...(p.usdAssumption ? [el('p', p.usdAssumption)] : []),
      el(
        'p',
        tr('過去の出口条件　', 'Backtest exit rule · ') +
          (p.exitMode === 'bracket'
            ? tr('利確幅 ', 'Take profit ') + p.targetPct + tr('% ／ 損切幅 ', '% / Stop loss ') + p.stopPct + tr('% または保有期限', '% or time limit')
            : tr('保有時間で決済', 'Exit after holding period'))
      ),
      el(
        'p',
        tr('保有 ', 'Hold ') +
          p.holdMinutes +
          tr('分 · ', ' min · ') + signalDescription(p) +
          tr(' · 手数料 ', ' · Fee ') +
          p.feeBps +
          tr(' bp · 滑り ', ' bp · Slippage ') +
          p.slippageBps +
          tr(' bp · 時間あたり保有費用 ', ' bp · Hourly holding cost ') +
          p.carryBpsPerHour +
          ' bp'
      ),
      el(
        'p',
        tr('保存時の参考試算 ', 'Estimate at save time · ') +
          count(p.evaluated) +
          tr(' · 平均 ', ' · Average ') +
          number(p.mean) +
          tr(' · 比較 ', ' · Comparison ') +
          number(p.comparisonMean) +
          (p.assessment?.status === 'eligible' ? ' · '+assessmentTitle(p.assessment) : p.execution?.basis === 'order-receipts' ? tr(' · 注文記録の比較あり',' · Order receipt comparison saved') : p.execution?.status === 'conditional' ? tr(' · 板の試算あり', ' · Depth model saved') : tr(' · 期待値は推定保留', ' · Expected value unavailable'))
      ),
      el(
        'p',
        tr('ルール ', 'Rule ') +
          (p.preset ? p.preset.name + ' v' + p.preset.version : tr('手動設定', 'Manual settings')) +
          tr('　｜　計画 ID　', '  | Plan ID ') +
          p.id
      )
    );
    if (p.results?.split && p.results.slots) {
      const details = el('details');
      details.append(el('summary', tr('保存時の市場再生 · 期間別の成績', 'Saved replay · Results by period')),
        el('p', utc(p.results.period.start) + ' 〜 ' + utc(p.results.period.end)),
        el('p', sampleCounts(p.results)), periodComparison(p.results));
      if (p.signalMode === 'similar') details.append(el('p', tr('判定の5分後に入り、保有期間が重なる局面も個別に試算しています。', 'Simulated entry 5 minutes after each signal. Overlapping positions count separately.')));
      box.append(details);
    }
    if (!p.evaluated && p.historyReason) box.append(el('p', p.historyReason));
    box.append(savedPlanEvidence(p));
    if (p.assessment) box.append(assessmentView(p.assessment));
    let costSchedule = null;
    if (p.costSchedule) {
      try { costSchedule = parseCostSchedule(JSON.stringify(p.costSchedule)); }
      catch { box.append(el('p',tr('保存した費用資料を読み取れません。','Saved cost evidence could not be read.'))); }
    }
    if (p.historicalCosts?.length) box.append(replayCostDetails(p.historicalCosts, costSchedule));
    if (p.execution) box.append(savedExecution(p.execution, costSchedule, p.venue));
    if (p.similarSnapshot) box.append(savedSimilar(p.similarSnapshot));
    if (destinations) {
      const state = destinations.matches.get(p.id);
      const tracking = destinations.tracking.get(p.id);
      jupiterReceiptControl(box, p, jupiterConflicts.has(p.id), async () => {
        planChanges.postMessage('reference');
        await refreshPlans();
      },state);
      referenceControl(box, p, state, async () => {
        planChanges.postMessage('reference');
        const index = [...list.children].indexOf(box);
        await refreshPlans();
        if (page === 'plans') list.children[index]?.querySelector('.entry-reference summary')?.focus({ preventScroll:true });
      }, plans);
      const orderUpdated = async () => {
        planChanges.postMessage('reference');
        await refreshPlans();
      };
      if (p.venue === 'pacifica' && p.entryReference) box.append(pacificaOrderControl(p,plans,orderUpdated));
      if (p.venue === 'phoenix') box.append(phoenixOrderControl(p,plans,orderUpdated));
      if (p.bulkReceipt && !tracking?.orderId) box.append(el('p',
        tr('BULK応答の注文IDを取得済み。取引レビューで履歴を取り込むと照合します。',
          'BULK returned an order ID. Import history in Trade review to verify it.')));
      if (tracking) box.append(bulkOrderPanel(tracking, async (orderId, remove, current) => {
        await saveBulkLink(p.id, orderId, remove, destinations.revision, current);
        const index = [...list.children].indexOf(box);
        await refreshPlans();
        if (page !== 'plans') return;
        if (box.isConnected) renderPlans();
        list.children[index]?.querySelector('.bulk-order-match button, .bulk-order-match select')?.focus({ preventScroll: true });
      }));
      if (state === 'closed' || state === 'open') {
        const open = el('button', state === 'open' ? tr('保有中の約定を見る', 'View fills for open position') : tr('決済結果と比較する', 'Compare with realized P&L'));
        open.onclick = () => {
          requestedSimilar = false;
          reviewSelection = null;
          focusPlan = p.id;
          navigate('journal');
        };
        box.append(open);
      } else if (!tracking || state === 'conflict') box.append(el('p', state === 'conflict' ? tr('取引レビューで照合内容を確認してください。', 'Check the match in Trade review.') : tr('計画未照合', 'Plan unmatched')));
    }
    const button = el('button', tr('この計画を削除', 'Delete plan'));
    button.onclick = async () => {
      if (await confirmAction(tr('この計画を端末から削除しますか？', 'Delete this plan from this device?'))) {
        try {
          await removePlan(p.id);
          planChanges.postMessage('deleted');
          await refreshPlans();
        } catch {
          text('status', tr('計画を削除できませんでした。', 'Could not delete the plan.'));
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
    let saved = await allPlans();
    for (const scope of erasingAccounts.values()) saved = saved.map(p => planAfterAccountErasure(p, scope)).filter(Boolean);
    if (
      req !== plansRequest ||
      (plans.length === saved.length && plans.every((p, i) => p.id === saved[i].id &&
        p.pacificaOrderRevision === saved[i].pacificaOrderRevision &&
        p.phoenixOrderRevision === saved[i].phoenixOrderRevision && p.gmSubmissionRevision === saved[i].gmSubmissionRevision && p.entryReference === saved[i].entryReference && p.bulkReceipt?.orderId === saved[i].bulkReceipt?.orderId &&
        jupiterReceiptRevision(p) === jupiterReceiptRevision(saved[i]) &&
        p.receiptAccount === saved[i].receiptAccount &&
        p.referenceAccount === saved[i].referenceAccount && p.dailyAccount === saved[i].dailyAccount &&
        p.similarEvidenceState === saved[i].similarEvidenceState))
    )
      return;
    plans = saved.map(planForDisplay);
  } catch {
    text('status', tr('この端末の保存済み計画を読み込めませんでした。', 'Could not load plans on this device.'));
  }
  if (page === 'plans' || page === 'journal') renderPage({ preserveReview: true });
}
function defaults() {
  const c = data?.perp.find((c) => c.time === selectedTime);
  const isLong = $('draft').elements.side.value === 'long';
  // A disabled bracket may still contain an unfinished or out-of-range edit.
  const width = (field) => Number(field.value && field.validity.valid ? field.value : field.defaultValue) / 100;
  const take = width($('targetPct'));
  const stop = width($('stopPct'));
  for (const [id, factor] of [
    ['takeProfitPrice', isLong ? 1 + take : 1 - take],
    ['stopLossPrice', isLong ? 1 - stop : 1 + stop],
  ])
    $(id).value = c ? Number((c.close * factor).toPrecision(15)) : '';
}
// A matched exchange interval can exist without a usable simulation bar.
// Keep its public read receipts and lifetime independent of the trade form.
let fundamentalTarget, fundamentals, chartReselected = false;
function showFundamentals(target, selectedByUser = false) {
  fundamentals?.dispose();
  fundamentals = null;
  fundamentalTarget = target;
  if (!target || page !== 'analysis') return;
  const generation = revision;
  fundamentals = mountFundamentals($('fundamentals'), {
    context: target, demo: target.mode === 'demo', selectedByUser,
    valid: () => generation === revision && fundamentalTarget === target && page === 'analysis' &&
      $('mode').value === target.mode && selectedAsset() === target.asset && $('venue').value === target.venue,
  });
}
function marketTarget(source, start, bar) {
  if (!['live', 'demo'].includes(source?.mode) || !Number.isSafeInteger(start)) return null;
  const minutes = bar?.minutes ?? 5, end = start + minutes * 60_000;
  return { kind: 'dashboard', mode: source.mode, venue: source.exchange, asset: source.symbol,
    start, end, time: end, minutes, bar, reads: source.fundamentalsReads, until: source.until,
    spotProvider: minutes === 1 ? 'public' : $('provider').value };
}
// The exchange already has a chart. Leave the selected candle, comparison
// figures and matching trades visible even when the chart is collapsed.
function setupPanelComparison() {
  const metrics = $('selected').parentElement;
  metrics.id = 'candle-metrics';
  const spread = el('div');
  const value = el('strong');
  value.id = 'spot-spread';
  spread.append(el('span'), value, el('small'));
  $('selected').after(spread, $('volume').parentElement);
  const baseline = el('small', tr('直前12本の中央値比', 'vs. prior 12-bar median'));
  $('volume').after(baseline);
  const disclosure = el('details');
  disclosure.id = 'comparison-chart';
  const summary = el('summary', tr('比較チャートを表示', 'Show comparison chart'));
  disclosure.append(summary, $('chart'));
  metrics.after(disclosure);
  disclosure.ontoggle = () => {
    summary.textContent = disclosure.open ? tr('比較チャートを閉じる', 'Hide comparison chart')
      : tr('比較チャートを表示', 'Show comparison chart');
    if (disclosure.open) drawChart();
  };
  marketBox.after($('similar-preview'));
  return disclosure;
}
function updatePanelComparison(ctx, candle) {
  comparisonChart.hidden = !candle;
  $('candle-metrics').hidden = !candle;
  const oracle = data?.priceBasis === 'oracle';
  const unit = data?.mode === 'live' ? quoteCurrency(data.exchange) : 'USD';
  const spread = $('spot-spread');
  const sameUnit = unit === 'USD';
  spread.previousElementSibling.textContent = sameUnit ? tr('現物終値との乖離', 'Close vs. spot') : tr('騰落率差', 'Return gap');
  const delta = Number.isFinite(ctx.spotChangePct) && Number.isFinite(ctx.perpChangePct)
    ? ctx.perpChangePct - ctx.spotChangePct : null;
  spread.textContent = sameUnit ? pct(ctx.spotSpreadPct) : pct(delta).replace('%', ' pt');
  spread.nextElementSibling.textContent = oracle ? tr('オラクル − 現物', 'Oracle − spot') :
    sameUnit ? tr('先物 − 現物', 'Perp − spot') : tr('先物騰落 − 現物騰落', 'Perp return − spot return');
  spread.parentElement.title = sameUnit ? tr('現物終値を基準にした終値の差', 'Close difference as a percentage of spot close')
    : tr('先物（USDC）の騰落率 − 現物（USD）の騰落率', 'Perp return (USDC) minus spot return (USD)');
  text('selected', tr('試算の5分足 · ', '5-min candle · ') + utc(selectedTime));
  $('market-asset').nextElementSibling.textContent = '/ ' + unit;
  text('last', unit === 'USD' ? number(candle?.close) : candle ? candle.close.toLocaleString('en-US', {maximumSignificantDigits:8}) : '—');
  $('last').nextElementSibling.textContent = (oracle ? tr('オラクル終値', 'Oracle close') : tr('先物終値', 'Perp close')) + ' · ' + unit;
}
function drawChart() {
  if (comparisonChart && !comparisonChart.open) return;
  renderChart($('chart'), { perp: data?.perp, spot: data?.spot, selectedTime, onSelect: selectTime,
    oracle: data?.priceBasis === 'oracle', unit: data?.mode === 'live' ? quoteCurrency(data.exchange) : 'USD' });
}
function selectTime(time) {
  chartReselected = true;
  if (time !== selectedTime || selectedCutoff() !== time + 300_000) $('dailyPnl').value = '';
  nativeContext = null;
  showFundamentals(marketTarget(data, time), true);
  selectedTime = time;
  defaults();
  drawMarket();
  calculate();
}
function drawMarket() {
  newsTimeline.update(data,selectedCutoff());
  const candle = data?.perp.find((c) => c.time === selectedTime);
  const linkedPeriod = $('chart-simulation');
  if (linkedPeriod && candle) {
    let source = tr('分析画面で選び直した5分足', '5-minute candle selected in analysis');
    if (nativeContext?.simulationTime === selectedTime) {
      source = tr('取引所で選択した5分足', '5-minute candle selected on the exchange');
      if (linkedBar.minutes === 1) source = tr('選択した1分足の終了時までに確定した5分足', 'last 5-minute candle closed by the end of the selected minute');
      if (linkedBar.minutes > 5) source = tr('区間内で最後に取得できた確定5分足', 'latest closed 5-minute candle in this range');
    }
    linkedPeriod.textContent = tr('試算の入口は', 'Entry is the closing price of the ') + source + tr('（', ' (') + utc(selectedTime) + tr('開始）の終値です。類似取引の決済締切は ', ' start). Similar trades must close by ') +
      utc(selectedCutoff()) + tr(' です。', '.');
  }
  drawChart();
  const ctx = (context =
    data && candle
      ? candleContext({ spot: data.spot, perp: data.perp, venue: data.exchange, mode: data.mode, time: selectedTime, asOf: selectedCutoff() })
      : {});
  $('similar').disabled = !candle;
  $('dailyPnl').disabled = !candle;
  showDailyTime();
  text('contract', venueNames[$('venue').value] + tr(' · 無期限先物', ' · Perpetual'));
  text('spot-change', pct(ctx.spotChangePct));
  $('perp-change').previousElementSibling.textContent = data?.priceBasis === 'oracle'
    ? tr('オラクル騰落', 'Oracle change') : tr('先物騰落', 'Perp change');
  text('perp-change', pct(ctx.perpChangePct));
  text('volume', Number.isFinite(ctx.volumeRatio) ? formatVolumeRatio(ctx.volumeRatio) + '×' : '—');
  if (comparisonChart) updatePanelComparison(ctx, candle);
  else {
    text('last', number(data?.perp.at(-1)?.close));
    text('selected', candle ? tr('選択足 ', 'Selected ') + utc(selectedTime) : tr('選択足 —', 'Selected —'));
  }
  text('entry', tr('想定入口は選択足の終値 ', 'Assumed entry at the selected close of ') + number(candle?.close));
  const footer = $('sources');
  footer.replaceChildren();
  if (data) {
    for (const [label, url] of [
      [data.spotSource, data.spotUrl],
      [data.perpSource, data.perpUrl],
    ]) {
      if (footer.childNodes.length) footer.append(tr('　/　', '  /  '));
      if (data.mode === 'live' && url?.startsWith('https://')) {
        const link = el('a', label);
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        footer.append(link);
      } else footer.append(label);
    }
    if (data.mode !== 'demo')
      footer.append(tr('　欠損 現物 ', ' · Missing spot candles ') + data.missingSpot + tr('本・先物 ', ' · Perp candles ') + data.missingPerp + tr('本', ''));
  }
}
function updateSignalControls() {
  const similar = $('signalMode').value === 'similar';
  const scheduled = isScheduledSignal($('signalMode').value);
  $('threshold-field').hidden = $('thresholdPct').disabled = similar || scheduled;
  text('signal-note', $('signalMode').value === 'quarterHourly'
    ? tr('直近72時間の毎時00・15・30・45分に入ります。現物の値動きや出来高は使いません。', 'Enter every 15 minutes for 72 hours without a spot move or volume filter.')
    : scheduled
    ? tr('直近72時間の毎時00分に入ります。値動き・出来高では絞りません。', 'Enter on the hour over the last 72 hours, without a spot move or volume filter.')
    : similar
    ? tr('現物5分足の騰落方向と出来高区分が一致したら、5分後に入ります。', 'Enter 5 minutes after a match on spot candle direction and relative volume.')
    : tr('UTC毎時20分に、売買方向への変動幅を判定します。', 'At 20 minutes past each UTC hour, check the move in the selected direction.'));
  text('replay-label', similar ? tr('類似局面の仮想損益平均', 'Avg. P&L for similar setups') : tr('市場再生の1回平均', 'Avg. replay P&L'));
}
// Keep a candle opened without an order in sync with its inline backtest.
if (linkedBar && !orderToken) {
  $('signalMode').value = 'similar';
  updateSignalControls();
}
function updateExitControls() {
  const disabled = $('exitMode').value !== 'bracket';
  $('bracket-fields').hidden = disabled;
  for (const id of ['targetPct', 'stopPct']) $(id).disabled = disabled;
}
function readDraft({ includeExitWidths = false } = {}) {
  const d = { side: $('draft').elements.side.value, signalMode: $('signalMode').value, exitMode: $('exitMode').value };
  d.holdMinutes = Number($('holdMinutes').value);
  d.thresholdPct = d.signalMode === 'threshold' ? $('thresholdPct').valueAsNumber : 0.5;
  if (includeExitWidths || d.exitMode === 'bracket') {
    d.targetPct = $('targetPct').valueAsNumber;
    d.stopPct = $('stopPct').valueAsNumber;
  }
  for (const id of [
    'notional',
    'compareNotional',
    'feeBps',
    'slippageBps',
    'carryBpsPerHour',
    'takeProfitPrice',
    'stopLossPrice',
  ])
    d[id] = $(id).valueAsNumber;
  return d;
}
// Preserve the input digits when comparing a notional with the last level.
function bookDraft() {
  const amount = field => field.validity.valid ? field.value : null;
  return {
    side: $('draft').elements.side.value,
    notional: amount($('notional')),
    compareNotional: amount($('compareNotional')),
  };
}
function metric(table, label, a, b) {
  const tr = el('tr');
  tr.append(el('td', label));
  for (const v of [a, b]) tr.append(el('td', number(v), v > 0 ? 'profit' : v < 0 ? 'loss' : undefined));
  table.append(tr);
}
const renderPoolQuotes = mountPoolQuotes($('pool-quote-model'), calculate, storedHistory);
const independent = assessmentPicker($('holdout-assessment'), calculate);
const replayCosts = costPicker($('historical-costs'), calculate);
const renderExecution = mountExecution($('execution-model'), calculate);
const renderMargin = mountVenueMargin($('venue-margin-model'), calculate);
sizeView = mountSizeView({container:$('holdout-assessment'), context() {
  if (!calc || !data || page !== 'analysis' || data.mode !== $('mode').value) return null;
  const selected=preview?.owner?.();
  let owner=null;
  if (data.mode==='live' && selected) {
    try {
      const file=storedHistory(), revision=journalBaseline(file,data.exchange,selected.account);
      if (revision && selected.revision === file.revision) owner={venue:data.exchange,account:selected.account,revision};
    } catch { /* Without a verified owner, keep the inputs on this device. */ }
  }
  return {market:data.exchange+' / '+data.symbol, mode:data.mode, asOf:selectedCutoff(), side:calc.draft.side,
    entry:sizeEntry(data.perp.find(c => c.time === selectedTime),calc.entryPrice),
    holdMinutes:calc.draft.holdMinutes, carryBpsPerHour:$('carryBpsPerHour').value,
    stop:$('stopLossPrice').value, feeBps:$('feeBps').value, slippageBps:$('slippageBps').value, owner};
},changed:()=>{if ($('assistance-settings').open) void assistance.refresh();}});
window.addEventListener('perp-behavior-changed',()=>{
  if ($('assistance-settings').open) void assistance.refresh();
  else assistance.invalidate();
});
window.addEventListener('perp-account-erasing',()=>sizeView.clear());
localHistoryChanges.addEventListener('change',()=>sizeView.clear());
// Wait for the final sample before continuing the order panel's AI click.
// Reopening the page cannot repeat a consumed comparison.
function focusOrderComparison() {
  if (!focusComparison || !nativeOrder || page !== 'analysis' || independent.pending) return;
  focusComparison = false;
  const same = matchesOrderView(nativeOrder, calc?.sim);
  if (!same) $('status').append(tr('　注文パネルの集計と異なります。再取得した市場データで計算し直しました。',
    ' The sample differs from the order panel. Results were recalculated with refreshed market data.'));
  const chooseAccount = (nativeOrder.focusHistory || (nativeOrder.preview && nativeOrder.historyRevision != null)) &&
    !$('similar-filters').hidden && !$('similar-account').value;
  if (chooseAccount) return $('similar-account').focus();
  if (nativeOrder.openMatches) {
    const details = $('similar-outcomes');
    if (!details.hidden && same) details.open = true;
    const heading = $('similar-heading');
    heading.tabIndex = -1;
    heading.focus({preventScroll:true});
    heading.scrollIntoView({block:'start'});
    return;
  }
  const historyQuestion = nativeOrder.focusHistory && historyBox.querySelector('.ai-question');
  const question = historyQuestion || sizeBox.querySelector('.ai-question');
  question?.focus();
  if (nativeOrder.preview && same && question && (!nativeOrder.focusHistory || historyQuestion)) {
    if (publicComparisons) {
      if (!nativeOrder.compareNow || nativeOrder.until <= Date.now()) return;
      runOrderComparison(question);
    } else question.click();
    question.scrollIntoView({block:'start'});
  }
}

let positionChange;
function calculate() {
  try {
    positionChange?.sync({
      reference: data?.perp.find(bar => bar.time === selectedTime)?.close,
      orderSide: $('draft').elements.side.value, fee: $('feeBps').value, slip: $('slippageBps').value,
    });
    compute();
    renderPoolQuotes(data, calc, selectedCutoff(), bookDraft());
    renderMargin(data, calc, selectedCutoff(), bookDraft());
    const adjusted = renderExecution(data, calc, selectedCutoff(), bookDraft(), replayCosts.get());
    if (adjusted?.basis==='order-receipts' && adjusted.status==='conditional')
      text('estimate',tr('足の参考値と、下の注文・決済記録による共通局面の平均を確認できます。',
        'See the candle reference values and the matched means from the imported orders and settlements below.'));
    else if (adjusted?.status === 'conditional')
      text('estimate', tr('下表は固定の滑りを使った参考値です。板と清算条件を使った結果は下の再試算欄に表示しています。',
        'The table uses fixed slippage. See the depth and liquidation section for repriced results.'));
    const assessment=calc?.assessment;
    if (!calc) independent.apply(data,null,selectedCutoff());
    if (calc) {
      if (assessment) text('estimate',assessmentTitle(assessment));
      if (independent.pending) $('save').disabled=true;
    }
    refreshImpact?.();
  } finally {
    sizeView?.sync();
    comparisonCache = null;
    if ($('assistance-settings').open) void assistance.refresh();
    showReplayResult();
    showDetails();
    showPreview();
    if (nativeOrder?.awaitComparison) focusOrderComparison();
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
  text('sample', '');
  $('metrics').replaceChildren();
  $('evidence').replaceChildren();
  text('size-a', tr('今回', 'Current'));
  text('size-b', tr('比較', 'Comparison'));
  if (!data || !Number.isFinite(selectedTime)) {
    text('estimate', tr('市場データを取得すると試算できます。', 'Load market data to calculate an estimate.'));
    return;
  }
  if ($('draft').querySelector(':invalid')) {
    text('estimate', tr('各欄に有効な金額・条件を入力してください。', 'Check the amounts and settings in each field.'));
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
    text('estimate', tr('利確・損切の価格を、選択した方向と想定入口に合わせてください。', 'Check that take-profit and stop-loss prices match the direction and entry price.'));
    return;
  }
  try {
    if (isScheduledSignal(draft.signalMode) && data.historyError && !data.spotUnavailable) throw Error(data.historyError);
    const sim = replay({ ...draft, venue: data.exchange, symbol: data.symbol, costSchedule: data.mode === 'demo' ? null : replayCosts.get(), priceBasis: data.priceBasis, spot: data.spot, perp: data.perp, asOf: selectedCutoff() });
    const exits = scenario({ ...draft, entryPrice });
    const other = scenario({ ...draft, entryPrice, notional: draft.compareNotional });
    const assessmentContext = {...draft,...bookDraft(),venue:data.exchange,symbol:data.symbol,mode:data.mode,asOf:selectedCutoff()};
    const assessment = independent.apply(data,assessmentContext,assessmentContext.asOf);
    const tails = dailyOpeningTails(assessment,[draft.notional,draft.compareNotional]);
    const fresh = {purpose:'open',realized:'0',closingFee:'0'};
    const daily = dailyProjection({
      baseline: $('dailyPnl').value === '' ? null : $('dailyPnl').valueAsNumber,
      timeZone: $('dailyZone').value, asOf: selectedCutoff(), holdMinutes: draft.holdMinutes,
      changes:dailyOrderChanges({quote:'USD',current:fresh,comparison:fresh},tails),
    });
    calc = { sim, draft, entryPrice, exits, other, daily, assessment, assessmentContext };
    for (const [id, v] of [
      ['top-profit', exits.takeProfit],
      ['top-loss', exits.stopLoss],
      ['top-mean', sim.current.mean],
    ]) {
      text(id, number(v));
      $(id).className = v > 0 ? 'profit' : v < 0 ? 'loss' : '';
    }
    text('estimate', tr('推定保留　', 'Expected value unavailable · ') + sim.reason);
    text('sample', signalDescription({ ...draft, reference: sim.reference }) +
      tr(' · 評価 ', ' · Evaluated ') + count(sim.evaluated) + (sim.signalMode === 'similar' && !sim.reference
        ? tr('。現物足がそろった別の時刻を選んでください。', '. Select a time with enough spot history.') : ''));
    text('size-a', tr('今回 ', 'Current ') + number(draft.notional));
    text('size-b', tr('比較 ', 'Comparison ') + number(draft.compareNotional));
    metric($('metrics'), tr('利確価格での損益', 'P&L at take profit'), exits.takeProfit, other.takeProfit);
    metric($('metrics'), tr('損切価格での損益', 'P&L at stop loss'), exits.stopLoss, other.stopLoss);
    for (const [label, key] of [
      [tr('勝った局面の平均', 'Average win'), 'winMean'],
      [tr('負けた局面の平均', 'Average loss'), 'lossMean'],
      [tr('全局面の平均', 'Average across all setups'), 'mean'],
      [tr('下位10%の平均', 'Worst 10% avg.'), 'worstDecileMean'],
    ])
      metric($('metrics'), label, sim.current[key], sim.comparison[key]);
    if (daily) {
      metric($('metrics'), tr('下振れ後の当日損益 · ', 'Daily P&L after downside · ') + dailyContext(daily) +
        (daily.reason ? ' · ' + daily.reason : ''), daily.current, daily.comparison);
    }
    const evidence = $('evidence');
    evidence.append(
      ...(sim.slots ? [el('p', tr('対象 ', 'Period ') + utc(sim.period.start) + ' 〜 ' + utc(sim.period.end)),
        el('p', sampleCounts(sim)), periodComparison(replaySummary(sim))] : [el('p', tr('判定できる期間がありません。', 'No period available for evaluation.'))]),
      el('p', tr('利益 ', 'Wins ') + count(sim.current.wins) + tr(' · 損失 ', ' · Losses ') + count(sim.current.losses) +
        tr(' · 損益ゼロ ', ' · Breakeven ') + count(sim.evaluated - sim.current.wins - sim.current.losses) +
        tr(' · 今回の標準偏差 ', ' · Std. deviation at current size ') + number(sim.current.standardDeviation)),
      ...sim.assumptions.map((str, index) => {
        const row = el('p', str);
        if (index === sim.assumptions.length - 3) row.dataset.cost = '';
        return row;
      })
    );
    if (sim.costEvidence?.length) evidence.append(replayCostDetails(sim.costEvidence, replayCosts.get()));
    if (sim.exitRule.exitMode === 'bracket') {
      evidence.append(
        el(
          'p',
          tr('出口ルールの除外　足の欠損・出来高不足 ', 'Excluded exits · Missing candles or low volume ') +
            sim.exclusions.missingBar +
            tr('件 · 同一足で両方に到達 ', ' · Both levels hit in one candle ') +
            sim.exclusions.ambiguous +
            tr('件 · 水準を飛び越えた始値 ', ' · Open gapped past a level ') +
            sim.exclusions.gap +
            tr('件', '')
        )
      );
    }
    if (sim.cases.length) {
      const list = el('details');
      list.append(el('summary', tr('直近の該当局面を確認', 'Review recent matches')));
      for (const c of sim.cases.slice(-10).reverse()) {
        const volume = sim.signalMode === 'similar' ? tr(' · 出来高は中央値', ' · Volume ') + (c.volumeRatio >= 1 ? tr('以上', '≥ median') : tr('未満', '< median')) : '';
        const entry = isScheduledSignal(sim.signalMode) ? utc(c.entryTime) + tr(' エントリー', ' entry')
          : utc(c.time) + tr(' 判定 · 現物 ', ' signal · Spot ') + pct(c.changePct) + volume;
        list.append(el('p', entry +
          tr('　今回 ', ' · Current ') + reviewUsd(c.cashflows.net) + tr('　比較 ', ' · Comparison ') + reviewUsd(c.comparisonAmount)));
      }
      evidence.append(list);
    }
    $('save').disabled = false;
  } catch (err) {
    text('estimate', tr('試算できません。', 'Cannot calculate an estimate. ') + err.message);
  }
}

async function load({ refreshMarket = false, keepPosition = false } = {}) {
  loadLifetime?.abort();
  loadLifetime = new AbortController();
  const { signal } = loadLifetime;
  const fetcher = scopedMarketFetch(publicMarketFetch, signal);
  const req = ++revision,
    venue = $('venue').value,
    mode = $('mode').value;
  // A market refresh must not replace a linked position (or an expired
  // link's empty account selection) with the first account in the journal.
  const preserveReview = refreshMarket && reviewLink && page === 'journal' &&
    mode === 'live' && venue === sourceVenue && !reviewSelection;
  const linkedMarket = !manualMarket && mode === 'live' && venue === sourceVenue;
  const unsupported = linkedMarket && historyOnly;
  if (unsupported) $('asset').value = '';
  else if (!$('asset').value) $('asset').value = 'SOL';
  const symbol = selectedAsset();
  replayCosts.section.hidden = mode === 'demo';
  text('market-asset', symbol || '—');
  text('ticket-symbol', symbol ? symbol + '-PERP' : '—');
  document.querySelector('.solmark').dataset.asset = symbol;
  document.querySelector('.solmark').dataset.initial = symbol.slice(0, 2);
  const fromChart = !chartReselected && linkedMarket && query.has('bar') &&
    (venue !== 'bulk' || $('window').value === 'latest');
  const fromMarket = linkedMarket && query.get('view') === 'market';
  const selectedBar = fromChart ? linkedBar : null;
  const chartEnd = selectedBar ? selectedBar.start + selectedBar.minutes * 60_000 : null;
  nativeContext = null;
  showFundamentals(null);
  const linked = $('venue-candle');
  linked.hidden = !fromChart && !fromMarket;
  linked.replaceChildren();
  if (selectedBar) {
    linked.append(el('strong', venueNames[venue] + ' · ' + symbol + tr(' · 本番チャートの', ' · Exchange chart · ') + selectedBar.minutes + tr('分足', '-minute candle')));
    linked.append(el('p', utc(selectedBar.start) + ' ～ ' + utc(chartEnd) +
      tr('　始値 ', ' · Open ') + selectedBar.open + tr(' ／ 高値 ', '  / High ') + selectedBar.high + tr(' ／ 安値 ', '  / Low ') + selectedBar.low + tr(' ／ 終値 ', '  / Close ') + selectedBar.close));
  }
  if (fromChart) {
    const latest = el('a', tr('直近の市場を開く', 'Open latest market'));
    const url = new URL(location.href);
    url.searchParams.delete('bar');
    latest.href = url.href;
    linked.append(latest);
  }
  const historical = symbol === 'SOL' && venue === 'bulk' && mode === 'live' && $('window').value !== 'latest';
  const windowKey = JSON.stringify([venue, symbol, $('provider').value, $('window').value, chartEnd, mode]);
  if (lastPublicRead?.windowKey !== windowKey) lastPublicRead = null;
  const fileMode = historical && $('window').value === 'archive';
  $('window-label').hidden = mode !== 'live' || venue !== 'bulk' || symbol !== 'SOL';
  $('archive-import').hidden = !fileMode;
  reviewSelection = null;
  clearPreview();
  previewPreferences = {};
  if (!preserveReview) spotCache = reviewSpotCache(symbol);
  $('dailyPnl').value = '';
  if (nativeOrder && linkedMarket && symbol === sourceSymbol) {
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
      return matchesLiveConditions(preset.conditions, readDraft({ includeExitWidths: true })) ? preset : null;
    },
    onSelect:() => { if (nativeOrder) nativeOrder.preset = null; },
  });
  renderControlLab($('control-lab'), mode, symbol);
  // A different market, venue or data source must not inherit an old cost basis.
  if (!keepPosition) {
    positionChange?.root.remove();
    positionChange = isOrderAsset(symbol) ? globalThis.PerpAtlasPositionChange.create({ symbol }) : null;
    if (positionChange) $('draft').after(positionChange.root);
  }
  const venueMetrics = $('venue-metrics');
  refreshImpact = null;
  venueMetrics.replaceChildren();
  if (mode === 'live' && !unsupported)
    refreshImpact = showVenueMetrics(venueMetrics, venue, symbol, bookDraft, signal);
  data = null;
  selectedTime = null;
  defaults();
  drawMarket();
  calculate();
  similarLoading = requestedSimilar;
  renderPage({ preserveReview });
  $('reload').hidden = mode !== 'live' || fileMode || !symbol;
  $('provider-label').hidden = mode !== 'live' || fileMode || !symbol;
  if (missingOrder && linkedMarket) {
    text('status', tr('注文条件の有効期限が切れたか、読み込めませんでした。取引所の注文パネルから開き直してください。 ', 'The order settings expired or could not be loaded. Reopen analysis from the exchange panel. '));
    const link = el('a', tr('注文条件を使わずに開く', 'Continue without order settings'));
    const url = new URL(location.href);
    url.searchParams.delete('order');
    link.href = url.href;
    $('status').append(link);
    return;
  }
  if (fromChart && !selectedBar) {
    text('status', tr('選択足の市場・時刻・価格が不正です。取引所で選び直してください。', 'Invalid candle market, time or price. Select a candle again on the exchange.'));
    return;
  }
  if (unsupported) {
    text(
      'status',
      !sourceSymbol ? tr('注文前分析には銘柄を選んでください。', 'Select a market for pre-trade analysis.')
        : tr('銘柄コードを確認できません。注文前分析で銘柄を入力してください。', 'Invalid ticker. Enter the market symbol in Pre-trade analysis.')
    );
    return;
  }
  const routeNote =
    linkedMarket
      ? (sourceSymbol
          ? tr('　取引所で選択した銘柄 ', ' · Selected exchange market · ') + sourceSymbol
          : tr('　取引所の銘柄を判別できないため、手動選択の SOL を表示。', ' · Exchange market unknown. Showing manually selected SOL.')) +
        (sourceVenue === 'jupiter' && ['long', 'short'].includes(routeSide)
          ? tr('（方向の初期値はURLより取得）', ' · Initial direction from URL')
          : '')
      : '';
  text(
    'status',
    mode === 'demo' ? tr('リプレイを準備しています。', 'Preparing replay…') : tr('公開市場の5分足を取得しています。', 'Loading public 5-minute candles…') + routeNote
  );
  try {
    if (fileMode && !archive) {
      text('status', tr('BULK SOL の相場ファイルを選択してください。選んだファイルはこのタブで読み込みます。', 'Select the BULK SOL market file. It will be read only in this tab.'));
      return;
    }
    function showMatch(matched) {
      const intervalChange = (bar) => bar ? pct((bar.close / bar.open - 1) * 100) : tr('取得できず', 'Unavailable');
      const basis = ['jupiter', 'gmtrade'].includes(venue) ? tr(' ／ オラクル ', '  / Oracle ') : tr(' ／ 先物 ', '  / Perp ');
      linked.append(el('p', tr('公開履歴と四本値が一致　｜　現物 ', 'OHLC matches public data | Spot ') + intervalChange(matched.spot) +
        basis + intervalChange(matched.perp) + tr(' ／ 現物出来高（直前12本の中央値比） ', '  / Spot volume vs. prior 12-candle median ') +
        (matched.volumeRatio == null ? tr('取得できず', 'Unavailable') : formatVolumeRatio(matched.volumeRatio) + '×')));
      if (matched.previousClose !== null)
        linked.append(el('p', tr('Phoenixの表示足は直前の終値を始値に使用。公開約定足の始値は ', 'Phoenix uses the prior close as the displayed open. Public trade candle open: ') + matched.perp.open + tr(' USD相当です。', ' USD equivalent.')));
    }
    let minuteMatch;
    if (selectedBar?.minutes === 1) {
      const minuteData = await loadChartMinute(venue, selectedBar.start, {symbol, fetcher});
      if (req !== revision) return;
      minuteMatch = matchChartBar(selectedBar, minuteData);
      showMatch(minuteMatch);
      showFundamentals(marketTarget({ ...minuteData, mode, exchange: venue, symbol }, selectedBar.start, selectedBar));
      for (const [title, href] of [[tr('現物1分足（GeckoTerminal）', '1-minute spot candle (GeckoTerminal)'), minuteData.spotUrl], [tr('取引所の1分足', 'Exchange 1-minute candle'), minuteData.perpUrl]]) {
        if (!href) continue;
        const link = el('a', title);
        link.href = href;
        link.rel = 'noreferrer';
        link.target = '_blank';
        linked.append(link, tr('　', ' '));
      }
    }
    const result =
      mode === 'demo'
        ? demoMarket(venue, symbol)
        : fileMode
          ? archive
          : await loadMarket(venue, {
              symbol, fetcher, spotProvider: $('provider').value,
              ...(selectedBar || isScheduledSignal(nativeOrder?.values?.signalMode ?? $('signalMode').value)
                ? { allowPerpOnly: true } : {}),
              ...(historical ? { endTime: Date.UTC(2026, 11, 7) } : {}),
              ...(selectedBar ? { endTime: chartEnd, chartMinutes: selectedBar.minutes } : {}),
            });
    if (req !== revision) return;
    if (!selectedBar && !result.perp.length) throw new Error(tr('対象期間の先物足は0件です。', 'No perp candles for the selected period.'));
    if (selectedBar) {
      const matched = minuteMatch ?? await matchChartSelection(selectedBar, result, fetcher);
      if (req !== revision) return;
      const simulationTime = simulationBar(selectedBar, result.perp);
      nativeContext = { ...matched, start: selectedBar.start, simulationTime };
      if (!minuteMatch) {
        showMatch(matched);
        showFundamentals(marketTarget(result, selectedBar.start, selectedBar));
      }
      if (simulationTime == null) throw Error(tr('選択時点で試算に使える確定5分足がありません。', 'No closed 5-minute candle is available at the selected time.'));
      const period = el('p');
      period.id = 'chart-simulation';
      linked.append(period);
      if (nativeOrder)
        linked.append(el('p', (nativeOrder.manualSize ? tr('シミュレーションの手入力 ', 'Manual simulation size ') :
          tr('注文パネルから引き継いだ入力 ', 'From the order panel: ')) + nativeOrder.inputValue + ' ' +
          nativeOrder.inputUnit + tr(' ／ 読み込み時の元本 ', '  / Notional on load ') + number(nativeOrder.values.notional) +
          tr(' ／ 比較 ', '  / Comparison ') + number(nativeOrder.values.compareNotional)));
    } else if (fromMarket && comparisonChart) {
      linked.hidden = true;
    } else if (fromMarket) {
      const spot = result.spot.at(-1), perp = result.perp.at(-1);
      linked.append(el('strong', symbol + tr(' 市況', ' market')), el('p', tr('現物終値 ', 'Spot close ') + number(spot?.close) + tr('（', ' (') + utc(spot?.time) +
        tr(' 開始） ／ 先物終値 ', ' start) / Perp close ') + number(perp.close) + tr('（', ' (') + utc(perp.time) + tr(' 開始）', ' start)')));
    }
    if (focusComparison && nativeOrder && (nativeOrder.until <= Date.now() ||
        nativeOrder.venue !== result.exchange || nativeOrder.symbol !== result.symbol)) {
      focusComparison = false;
      nativeOrder = null;
      missingOrder = true;
      text('status', tr('比較する注文条件が失効しました。取引所の注文パネルから開き直してください。',
        'Comparison expired. Reopen it from the exchange panel.'));
      return;
    }
    if (mode!=='demo') {
      await spotCache.restore(symbol);
      if (req!==revision) return;
    }
    data = result;
    if (mode === 'live' && !fileMode) {
      const lastBar = result.perp.at(-1);
      lastPublicRead = {windowKey, close:lastBar.close, candleEnd:lastBar.time + 300_000,
        at:result.retrievedAt};
    }
    spotCache.setSource(data.spot);
    const proposalCandle = Date.UTC(2026, 11, 6, 0, 25);
    selectedTime = selectedBar ? nativeContext.simulationTime :
      historical && result.perp.some((bar) => bar.time === proposalCandle)
        ? proposalCandle
        : result.perp.at(-1).time;
    if (!selectedBar) showFundamentals(marketTarget(result, selectedTime));
    text(
      'status',
      mode === 'demo'
        ? tr('リプレイ · 架空の相場と約定を使ったデモ　｜　5分足 · UTC', 'Replay · Synthetic market and fills | 5-minute candles · UTC') + ' · ' + symbol
        : (fileMode
            ? tr('持込履歴（出典はファイルの申告）', 'Imported history (source as stated in file)')
            : historical
              ? tr('公開市場 · 企画書の検証期間', 'Public market · Reference period')
              : tr('公開市場', 'Public market')) +
            ' · ' +
            venueNames[venue] + ' · ' + symbol +
            tr('　｜　収録時の取得 ', ' | Retrieved at recording time ') +
            utc(result.fetchedAt) +
            tr('　｜　費用と約定条件は入力した仮定を使用', ' | Costs and fills use your assumptions') +
            routeNote +
            (result.usdAssumption ? tr('　', ' ') + result.usdAssumption : '')
    );
    if (result.gaps) $('status').append(' · ' + result.gaps);
    similarLoading = false;
    if (requestedSimilar && location.hash === '#journal') reviewSelection = historySelection();
    defaults();
    drawMarket();
    calculate();
    renderPage({ preserveReview: true, marketArrived: true });
    if (focusComparison && nativeOrder) {
      nativeOrder.awaitComparison = true;
      focusOrderComparison();
    }
  } catch (err) {
    if (req !== revision) return;
    similarLoading = false;
    if (requestedSimilar && page === 'journal' && !data) renderPage();
    text('status', tr('市場データを取得できませんでした。', 'Could not load market data. ') + err.message);
    // A missing venue feed must not hide licensed news for this asset. Use
    // the last closed spot interval only when no specific bar was requested.
    if (!fromChart && !historical && mode === 'live' && isOrderAsset(symbol) && !fundamentalTarget) {
      const end = Math.floor(Date.now() / 300_000) * 300_000;
      showFundamentals({ kind:'spot', mode, venue, asset:symbol, minutes:5, start:end - 300_000, end, time:end });
    }
    if (lastPublicRead?.windowKey === windowKey) {
      const {at, close, candleEnd} = lastPublicRead;
      $('status').append(tr('　前回取得時の参考終値 ', ' · Previous close (reference only) ') + close +
        ' · ' + utc(candleEnd) + tr('　最終取得 ', ' · Last retrieved ') + utc(at));
    }
  }
}
$('draft').oninput = (e) => {
  if (e.target.id === 'dailyZone') {
    $('dailyPnl').value = '';
    showDailyTime();
  }
  if (nativeOrder?.preset && ['notional','compareNotional','signalMode','thresholdPct','holdMinutes','feeBps','slippageBps',
    'carryBpsPerHour','exitMode','targetPct','stopPct','takeProfitPrice','stopLossPrice'].includes(e.target.id)) {
    nativeOrder.preset = null;
    $('presets').querySelector('[role="status"]').textContent = tr('条件を変更したため、手動設定で試算します。', 'Settings changed. Using manual inputs.');
  }
  if (e.target.name === 'side') {
    defaults();
    showTradeLink();
  }
  if (e.target.id === 'signalMode') updateSignalControls();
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
    symbol: data.symbol,
    entryPrice,
    preset: activePreset($('presets')),
    candleTime: selectedTime,
    asOf: selectedCutoff(),
    reference: sim.reference,
    ...($('execution-model').open && calc.execution && {execution:calc.execution,...(calc.executionFile && {executionFile:calc.executionFile})}),
    ...(calc.assessment && {assessment:calc.assessment}),
    ...(sim.costEvidence && { historicalCosts: sim.costEvidence }),
    ...((sim.costEvidence || ($('execution-model').open && calc.execution?.costBasis === 'schedule')) && { costSchedule: archiveCostSchedule(replayCosts.get()) }),
    historyReason: sim.reason,
    mean: sim.current.mean,
    comparisonMean: sim.comparison.mean,
    evaluated: sim.evaluated,
    status: calc.assessment?.status === 'eligible' ? 'eligible' : sim.status,
    exits,
    comparisonExits: other,
    ...(data.usdAssumption ? { usdAssumption: data.usdAssumption } : {}),
    assumptions: data.usdAssumption ? [data.usdAssumption, ...sim.assumptions] : sim.assumptions,
    source: [data.spotSource, data.perpSource],
    dataMode: data.mode,
    results: {
      ...replaySummary(sim),
      current: sim.current,
      comparison: sim.comparison,
      holdout: sim.holdout,
      exitRule: sim.exitRule,
      cases: sim.cases.map((c) => ({
        time: c.time,
        ...(sim.signalMode === 'similar' ? { changePct: c.changePct, volumeRatio: c.volumeRatio } : {}),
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
  const receiptOwner = record.execution?.basis === 'order-receipts' ? calc.executionOwner : null;
  if (receiptOwner) record.receiptAccount = receiptOwner.account;
  const skippedExecution = $('execution-model').open && !record.execution;
  const stillShown = () => submitted === calc && (preview?.snapshot() ?? null) === record.similarSnapshot;
  $('save').disabled = true;
  try {
    const schedule = sim.costEvidence || record.execution?.costBasis === 'schedule' ? replayCosts.get() : null;
    if (record.assessment) {
      const current=await readAssessment(record.venue,record.symbol);
      if (!stillShown() || current?.digest!==record.assessment.digest) {
        calculate();
        text('save-msg',tr('評価資料が更新されました。現在の結果を確認してください。','Evaluation data changed. Review the current results.'));
        return;
      }
      record.assessmentArchive = await freezeAssessment(current,record.assessment,submitted.assessmentContext);
    }
    record.reproduction = await freezePlanEvidence(data,sim,draft,record.asOf,record.id,schedule);
    if (record.execution?.automatic)
      record.executionFile = await packEvidence(encodeRecordedBooks(record.venue,record.symbol,record.asOf,submitted.recordedBookSource));
    if (record.executionFile) record.reproduction.executionFingerprint = record.executionFile.sha256;
    if (!stillShown()) throw Error('inputs_changed');
    const owner = record.similarSnapshot && preview?.owner?.();
    const generations = {};
    const save = () => {
      if (!stillShown() || (owner && localStorage.getItem(historyRevisionKey) !== JSON.stringify(owner.revision)))
        throw Error('history_changed');
      return addPlan(record, generations);
    };
    const saveWithHistory = async () => {
      if (!owner) return save();
      record.referenceAccount = owner.account;
      if (owner.account === receiptOwner?.account) return save();
      const scope = {venue:record.venue,account:owner.account};
      const generation = await readAccountFence(scope);
      generations[JSON.stringify([scope.venue,scope.account])] = generation;
      return accountWrite(scope,generation,save);
    };
    if (receiptOwner) {
      generations[JSON.stringify([receiptOwner.venue,receiptOwner.account])] = receiptOwner.generation;
      await accountWrite(receiptOwner,receiptOwner.generation,saveWithHistory);
    } else await saveWithHistory();
    await refreshPlans();
    if (stillShown()) text('save-msg', skippedExecution
      ? tr('計画を保存しました。板の試算は含まれていません。', 'Plan saved without a depth estimate.')
      : tr('計画を保存しました。', 'Plan saved.'));
  } catch (error) {
    if (stillShown() && error.name==='AssessmentChangedError') text('save-msg',error.message);
    else if (stillShown()) text('save-msg', tr('端末に保存できませんでした。空き容量を確認してください。', 'Could not save on this device. Check available space.'));
  } finally {
    if (submitted === calc) $('save').disabled = false;
  }
};
for (const btn of document.querySelectorAll('[data-page]'))
  btn.onclick = () => {
    requestedSimilar = false;
    reviewSelection = null;
    if (location.hash === '#' + btn.dataset.page) renderPage({ preserveReview: reviewLink });
    else navigate(btn.dataset.page);
  };
listenForAccountErasure();
window.addEventListener('perp-account-erasing', ({detail}) => {
  ++plansRequest;
  const key = JSON.stringify([detail.venue, detail.account]);
  if (detail.committed) erasingAccounts.delete(key);
  else erasingAccounts.set(key, detail);
  const keep = plans.map(plan => planAfterAccountErasure(plan, detail));
  if (keep.some((plan, i) => plan !== plans[i])) {
    plans = keep.filter(Boolean);
    if (page === 'plans' || page === 'journal') renderPage({ preserveReview:true });
  }
  if (detail.committed) void refreshPlans();
});
window.addEventListener('hashchange', () => {
  // A completed read may already have rendered the new hash before this event.
  if (location.hash.slice(1) !== page) renderPage();
});
function refreshHistoryViews(history) {
  if ($('mode').value !== 'live') return;
  if (page === 'analysis') {
    if (preview?.keepAfterErasure(history)) return;
    text('save-msg', '');
    clearPreview();
    showPreview();
  }
  if (page === 'plans') {
    renderPlans();
    void refreshPlans();
  }
}
localHistoryChanges.addEventListener('change', ({ detail }) => {
  if ($('mode').value === 'live') renderPoolQuotes(data, calc, selectedCutoff(), bookDraft());
  if (detail.fromJournal) refreshHistoryViews(detail.history);
});
window.addEventListener('storage', async event => {
  if (event.key === null || event.key === historyRevisionKey) {
    if ($('mode').value !== 'live' || event.newValue?.startsWith('pending/')) return;
    const history = await prepareLiveHistory();
    if (history && $('mode').value === 'live')
      localHistoryChanges.dispatchEvent(new CustomEvent('change', { detail: { history, fromJournal: true } }));
  } else if (page === 'plans' && $('mode').value === 'live') renderPlans();
});
window.addEventListener('focus', refreshPlans);
function applyPreset(rule) {
  if (rule.side === 'long' || rule.side === 'short') {
    $('draft').elements.side.value = rule.side;
    showTradeLink();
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
  $('signalMode').value = rule.signalMode ?? 'threshold';
  for (const id of ['targetPct', 'stopPct']) if (rule[id] != null) $(id).value = rule[id];
  defaults();
  updateSignalControls();
  updateExitControls();
  calculate();
}
function showReplayGuide() {
  const fromReview = page === 'journal' && reviewSelection;
  const show = data?.mode === 'demo' && Number.isFinite(selectedTime) && (page === 'analysis' || fromReview);
  $('replay-guide').hidden = !show;
  if (!show) return;
  $('replay-candle').hidden = $('replay-review').hidden = !!fromReview;
  $('replay-origin').hidden = !fromReview;
  if (fromReview) {
    const side = reviewSelection.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short');
    text('replay-origin', tr('元の注文案 ', 'Original draft · ') + side + ' · ' + utc(reviewSelection.start));
  }
}
function showReplayResult() {
  const box = $('replay-result');
  const visible = data?.mode === 'demo' && calc?.sim.signalMode === 'similar';
  box.hidden = !visible;
  const output = box.querySelector('[role="status"]');
  if (!visible) {
    output.textContent = '';
    return;
  }
  const { sim, draft } = calc;
  if (!sim.evaluated) {
    output.textContent = tr('評価できる類似局面がありません。チャートでもっと後の足を選んでください。',
      'No similar setups to evaluate. Select a later candle on the chart.');
    return;
  }
  const heading = tr('類似局面の仮想損益平均 · 固定の滑り', 'Avg. simulated P&L · similar setups, fixed slippage');
  output.textContent = heading + ' · ' + count(sim.evaluated) + tr('', ' setups') + '\n' +
    tr('今回 ', 'Current ') + number(draft.notional) + ' → ' + number(sim.current.mean) + '\n' +
    tr('比較 ', 'Comparison ') + number(draft.compareNotional) + ' → ' + number(sim.comparison.mean);
}
function openSimilar(positionId) {
  reviewSelection = { ...historySelection(), positionId };
  navigate('journal');
  if (data.mode === 'demo' && !positionId) {
    renderPage();
    $('title').tabIndex = -1;
    $('title').focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}
$('similar').onclick = () => openSimilar();
$('replay-candle').onclick = () => {
  if (comparisonChart && !comparisonChart.open) {
    comparisonChart.open = true;
    drawChart();
  }
  const slider = $('chart').querySelector('[role="slider"]');
  slider.focus({ preventScroll: true });
  slider.scrollIntoView({ block: 'nearest' });
};
$('replay-review').onclick = () => openSimilar();
$('replay-compare').onclick = () => {
  if (page === 'journal') {
    reviewSelection = null;
    navigate('analysis');
    renderPage();
  }
  // Only this explicit action changes the signal. Manual navigation retains the draft.
  if ($('signalMode').value !== 'similar') {
    $('signalMode').value = 'similar';
    $('signalMode').dispatchEvent(new Event('input', { bubbles: true }));
  }
  $('compareNotional').focus({ preventScroll: true });
  $('compareNotional').select();
  $('compareNotional').scrollIntoView({ block: 'center' });
};
$('replay-table').onclick = () => revealEvidence($('metrics').closest('table'));
const refreshMarket = () => load({ refreshMarket: true });
$('provider').onchange = async () => {
  if ($('provider').value === 'local' && globalThis.chrome?.permissions) {
    try {
      const granted = await chrome.permissions.request({ origins: ['http://127.0.0.1/*'] });
      if (!granted) throw new Error();
    } catch {
      $('provider').value = 'public';
      text('status', tr('ローカルAPIの読み取り許可を取得できませんでした。', 'Local API access was not granted.'));
      return;
    }
  }
  refreshMarket();
};
$('window').onchange = refreshMarket;
$('archive-file').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  archive = null;
  refreshMarket();
  const req = revision;
  try {
    if (file.size > maxArchiveBytes) throw new Error(tr('2 MiB 以下のファイルを選んでください。', 'Select a file no larger than 2 MiB.'));
    const parsed = parseArchive(await file.text());
    if (revision === req) {
      archive = parsed;
      refreshMarket();
    }
  } catch (error) {
    if (revision === req) text('status', tr('相場ファイルを読み込めません。', 'Could not read the market file. ') + error.message);
  } finally {
    e.target.value = '';
  }
};
function rememberReplayMarket() {
  if (replayOnly || $('mode').value !== 'demo') return;
  // Language changes reload the document. Keep that reload offline and
  // discard any one-use receipt or chart context from the previous market.
  const url = new URL(location.href);
  url.search = new URLSearchParams({ mode: 'demo', venue: $('venue').value, symbol: selectedAsset() || 'SOL' });
  history.replaceState(history.state, '', url);
}
// Keep an ordinary Back navigation tied to the original market and draft.
window.addEventListener('perp-language-reload', rememberReplayMarket);
function closePicker() {
  $('asset-picker').hidden = true;
  $('add-asset').hidden = $('asset-label').hidden;
  $('add-asset').setAttribute('aria-expanded', 'false');
  $('asset-code').value = '';
  $('asset-code').setCustomValidity('');
}
$('add-asset').onclick = () => {
  $('add-asset').hidden = true;
  $('add-asset').setAttribute('aria-expanded', 'true');
  $('asset-picker').hidden = false;
  $('asset-code').focus();
};
$('asset-cancel').onclick = () => { closePicker(); $('add-asset').focus(); };
$('asset-code').oninput = event => event.target.setCustomValidity('');
$('asset-code').onkeydown = event => { if (event.key === 'Escape') { event.preventDefault(); $('asset-cancel').click(); } };
$('asset-picker').onsubmit = event => {
  event.preventDefault();
  const code = $('asset-code'), entered = code.value.trim();
  if (!/^[\x21-\x7e]+$/.test(entered) || !chooseAsset(entered.toUpperCase())) {
    code.setCustomValidity(tr('取引所の銘柄コードを英数字と . _ - で32文字以内で入力してください。例 1000PEPE',
      'Enter the exchange ticker in up to 32 letters, numbers, dots, dashes or underscores, e.g. 1000PEPE.'));
    code.reportValidity();
    return;
  }
  $('asset').dispatchEvent(new Event('change'));
  $('asset').focus();
};
$('asset').onchange = () => {
  closePicker();
  manualMarket = true;
  $('window').value = 'latest';
  $('provider').value = 'public';
  load();
};
$('add-asset').disabled = false;
$('venue').onchange = load;
$('mode').onchange = async () => {
  // Never turn a replay link into a live-data link on navigation or reload.
  if ($('mode').value === 'live') {
    // Drop the replay balance and its pending save before the asynchronous
    // journal refresh. No live observation exists on this market switch yet.
    loadLifetime?.abort();
    showFundamentals(null);
    const changing = ++revision;
    data = null;
    selectedTime = null;
    $('dailyPnl').value = '';
    drawMarket();
    calculate();
    await prepareLiveHistory();
    if ($('mode').value !== 'live' || changing !== revision) return;
    void syncClickHistory();
  } else rememberReplayMarket();
  load();
};
$('reload').onclick = () => load({ refreshMarket: true, keepPosition: true });
if ($('mode').value === 'live') void syncClickHistory();
refreshPlans();
// load() renders synchronously before fetching market data. Mount the journal
// just once so it retains the one-use position selection.
load();
