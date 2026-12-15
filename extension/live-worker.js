import { publicMarketFetch, scopedMarketFetch, subscribe } from './public-market-reads.js';
import { tr, currentLanguage } from './i18n.js';
import { isOrderAsset } from './markets.js';
import { decimal, numeric, UNIT, timestampDigits } from './decimal.js';
import { quoteLabels, candleLabels, planNotes } from './plan-labels.js';
// This service is used only by the extension worker. A venue is recovered from
// the sending tab; the page never supplies a fetch URL, a stored plan, or a price feed.
import { readLivePreset, livePresetProvenance } from './presets.js';
import { dailyOpeningTails, dailyOrderChanges, dailyProjection } from './daily-pnl.js';
import { nativeEntryPlan } from './native-plan.js';
import { orderIntent, watchableIntent } from './order-intent.js';
import { loadMarket, phoenixAssumption } from './market.js';
import { currentCandleWindow } from './click-candle.js';
import { entryNotional, priceIndex, replay, scenarioSettlement, scenarioValues } from './analysis.js';
import { hasSpotRegime, spotFeatures } from './spot-regime.js';
import { replayTerms } from './candle-replay.js';
import { reviewUsd } from './review-money.js';
import { replaySummary } from './replay-summary.js';
import { isReplaySignal, isScheduledSignal } from './replay-signal.js';
import { publicTradeQuotes } from './public-trade-quotes.js';
import { gmtradeTicker } from './gmtrade-live-market.js';
import { positionEstimates } from './position-estimate.js';
import { activeAssessment, assessmentReason, readAssessment } from './holdout-assessment.js';
import { loadOrderLot } from './order-lots.js';
import { accountWrite } from './account-erasure.js';
import { writePending,readPending,removePending } from './pending-evidence.js';
import { freezeAssessment,freezePlanEvidence,packEvidence,unpackEvidence } from './plan-evidence.js';
import { readPlanSimilar } from './plan-similar.js';
import { addPlan, getPlan } from './storage.js';

const BAR = 300_000;
const MINUTE = 60_000;
const TICKER = { ...publicTradeQuotes, gmtrade: gmtradeTicker };
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

export async function fetchTicker(venue, symbol, fetcher, clock) {
  if (!isOrderAsset(symbol) || !Object.hasOwn(TICKER, venue) || (venue === 'gmtrade' && !gmtradeTicker.supports(symbol))) return null;
  const provider = TICKER[venue];
  const response = await fetcher(venue === 'gmtrade' ? provider.url : provider.url(symbol), {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw Object.assign(new Error(tr('取引所の価格照会に失敗しました。', 'The exchange price request failed.')), { status: response.status });
  const data = venue === 'bulk' ? JSON.parse(await response.text(), timestampDigits) : await response.json();
  const trade = provider.read(data, symbol);
  const { observedAt } = trade;
  const fetchedAt = clock();
  if (!Number.isSafeInteger(observedAt) || observedAt > fetchedAt || observedAt + MINUTE <= fetchedAt)
    throw new Error(tr('最新の約定時刻を確認できません。', 'Cannot confirm the latest trade time.'));
  return {
    ...trade,
    venue, symbol,
    priceKind: provider.priceKind ?? 'last-trade',
    fetchedAt,
    candleTime: null,
    validUntil: observedAt + MINUTE,
  };
}

// Cache successful reads, coalesce concurrent requests, and briefly back off
// after upstream errors. Requests never await other tabs' UI or a page port.
function cachedRead(cache, key, clock, expiresAt, load, deadline = Infinity, signal) {
  // Quotes, source names and temporary failures contain localized text.
  key = currentLanguage() + '/' + key;
  const current = cache.get(key);
  signal?.throwIfAborted();
  if (current && !current.controller.signal.aborted && clock() < current.expires) return subscribe(current, signal);
  // Even an in-flight request for the previous window expires at the next close.
  const record = { expires: deadline, controller: new AbortController(), users: 0 };
  record.promise = Promise.resolve()
    .then(() => load(record.controller.signal))
    .then(
      (value) => {
        record.expires = Math.min(deadline, expiresAt(value, clock()));
        return value;
      },
      (err) => {
        record.expires = Math.min(deadline, clock() + 10_000);
        throw err;
      }
    );
  cache.set(key, record);
  return subscribe(record, signal);
}

function marketKey(venue, symbol) {
  if (!isOrderAsset(symbol))
    throw new Error(tr('対象外の銘柄です。', 'Unsupported market.'));
  // Keep the original SOL cache key across worker upgrades.
  return symbol === 'SOL' ? venue : venue + '/' + symbol;
}

function validateDraft(draft, symbol) {
  if (!draft || ![symbol, 'USD'].includes(draft.unit) || !['long', 'short'].includes(draft.side))
    throw new Error(tr('注文欄の単位と売買方向を指定してください。', 'Choose an order size unit and direction.'));
  // A typed size describes a hypothetical entry, never the exchange ticket.
  // Reject mixed inputs rather than inheriting a stale position or limit.
  const manualSize = draft.manualSize === true;
  if (manualSize && (draft.orderDraft != null || draft.requestedUsd != null ||
      draft.entrySource === 'limit-field' || (draft.entrySource === 'manual' && draft.entryPrice == null)))
    throw new Error(tr('数量と価格を再確認してください。手入力の試算には取引所の注文欄を使えません。',
      'Check the size and price. A manual simulation cannot use linked order fields.'));
  const {
    value,
    compareRatio = 0.5,
    targetPct = 2,
    stopPct = 1,
    feeBps = 3.5,
    slippageBps = 2,
    holdMinutes = 15, signalMode = 'threshold', thresholdPct: threshold = 0.5, carryBpsPerHour = 0, exitMode = 'time',
    entryPrice,
  } = draft;
  const thresholdPct = signalMode === 'threshold' ? threshold : 0.5;
  if (!isReplaySignal(signalMode))
    throw new Error(tr('過去の局面の入口条件を確認してください。', 'Check the backtest entry signal.'));
  if (
    !finite(value) ||
    value <= 0 ||
    value > 1e9 ||
    !finite(compareRatio) ||
    compareRatio <= 0 ||
    compareRatio > 100
  )
    throw new Error(tr('有効な注文数量と比較倍率を指定してください。', 'Enter a valid size and comparison multiplier.'));
  if (![targetPct, stopPct].every((n) => finite(n) && n > 0 && n < 100))
    throw new Error(tr('利確・損切幅は0%より大きく100%未満で指定してください。', 'Take-profit and stop-loss distances must be greater than 0% and less than 100%.'));
  if (![5, 15, 30, 60].includes(holdMinutes) || !['time', 'bracket'].includes(exitMode) ||
      ![thresholdPct, carryBpsPerHour].every((n) => finite(n) && n >= 0 && n <= 100))
    throw new Error(tr('保有時間・現物変動幅・保有費用・過去の出口条件を確認してください。', 'Check the holding time, spot change, holding costs and exit rule.'));
  if (![feeBps, slippageBps].every((n) => finite(n) && n >= 0 && n <= 100))
    throw new Error(tr('片道の費用を0〜100 bpで指定してください。', 'Enter a cost of 0–100 bp per side.'));
  if (
    entryPrice !== undefined &&
    entryPrice !== null &&
    (!finite(entryPrice) ||
      entryPrice <= 0 ||
      entryPrice > 1e9 ||
      (draft.entrySource != null && !['manual', 'limit-field'].includes(draft.entrySource)))
  )
    throw new Error(tr(symbol + 'の想定入口価格と出典を確認してください。', 'Check the ' + symbol + ' entry price and its source.'));
  return {
    manualSize,
    unit: draft.unit,
    side: draft.side,
    value,
    entryPrice,
    entrySource: draft.entrySource,
    compareRatio,
    targetPct,
    stopPct,
    feeBps,
    slippageBps, holdMinutes, signalMode, thresholdPct, carryBpsPerHour, exitMode,
  };
}

export function createLiveService({
  fetcher = publicMarketFetch,
  clock = Date.now,
  load = loadMarket,
  savePlan = addPlan,
  readSimilar = readPlanSimilar,
  readLot = loadOrderLot,
  readPreset = readLivePreset,
  readPlan = getPlan,
  assess = activeAssessment,
  assessmentVersion = readAssessment,
  session = globalThis.chrome?.storage?.session,
  uuid = () => crypto.randomUUID(),
} = {}) {
  const requests = new Map(),
    markets = new Map(),
    localSession = new Map(),
    queues = new Map(),
    views = new Map(),
    revisions = new Map(),
    confirmations = new Map();
  const tabOf = (scope) => scope.split(':', 1)[0];
  const slot = (type, tabId) => 'perp-atlas/live/' + tabId + '/' + type;
  const historyKey = market => 'perp-atlas/public-history/' + market;

  // Quotes and pending plans belong to individual tabs and documents.
  async function write(type, scope, value, validUntil) {
    const key = slot(type, tabOf(scope));
    const receipt = { scope, validUntil, value };
    const commit = () => !session ? localSession.set(key,receipt) :
      type==='pending' ? writePending(session,key,receipt) : session.set({[key]:receipt});
    // The caller holds fences for the current and daily accounts. A separate
    // imported reference account also needs a fence around session writes.
    if (type === 'pending' && value.referenceAccount &&
        value.referenceAccount !== value.account && value.referenceAccount !== value.dailyAccount) {
      await accountWrite({venue:value.venue,account:value.referenceAccount},value.referenceGeneration,commit);
    } else await commit();
  }

  async function read(type, scope, clickedAt) {
    const key = slot(type, tabOf(scope));
    const receipt = !session ? localSession.get(key) :
      type==='pending' ? await readPending(session,key) : (await session.get(key))[key];
    if (!receipt || receipt.scope !== scope) return null;
    const now = clock();
    // A native click can arrive after the worker wakes. Its plan describes
    // the estimate at that click; all interactive reads require a current receipt.
    const asOf = Number.isSafeInteger(clickedAt) ? Math.min(clickedAt, now) : now;
    if (receipt.validUntil <= asOf) {
      if (clickedAt == null) await erase(type, tabOf(scope));
      return null;
    }
    return receipt.value;
  }

  async function erase(type, tabId) {
    const key = slot(type, tabId);
    if (session && type==='pending') await removePending(session,key);
    else if (session) await session.remove(key);
    else localSession.delete(key);
  }

  function ordered(tabId, action) {
    const previous = queues.get(tabId) || Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    queues.set(tabId, next);
    return next.finally(() => {
      if (queues.get(tabId) === next) queues.delete(tabId);
    });
  }

  async function rememberHistory(market, data, historyError, requestedAt) {
    const language = currentLanguage();
    // A reawakened worker may receive a failed refresh before its first estimate.
    // Recover the saved replay window before replacing it with an error.
    const previous = historyError ? await getHistory(market) : markets.get(market);
    if (language !== currentLanguage()) return;
    // Preserve a complete window across spot outages, and a usable perp
    // window across a failed request. Both expire at the next close.
    if (historyError && previous?.data && previous.data.until + BAR > clock() &&
        (!previous.historyError || (previous.data.spotUnavailable && !data?.spotUnavailable)))
      return;
    if (previous?.requestedAt > requestedAt && (historyError || !previous.historyError)) return;
    if (previous && previous.data === data && previous.historyError === historyError) {
      previous.requestedAt = requestedAt;
      return;
    }
    const entry={ data, historyError, requestedAt, language, stats: new Map() };
    markets.set(market,entry);
    if (session) {
      // Keep one public three-day window per market, shared across tabs.
      // This lets an awakened worker recalculate with changed fees and direction.
      const history =
        data && (!historyError || data.spotUnavailable)
          ? {
              exchange: data.exchange,
              symbol: data.symbol,
              mode: data.mode,
              intervalMs: data.intervalMs,
              retrievedAt: data.retrievedAt,
              fetchedAt: data.fetchedAt,
              spotFetchedAt: data.spotFetchedAt,
              perpFetchedAt: data.perpFetchedAt,
              availabilityBasis: data.availabilityBasis,
              until: data.until,
              spot: data.spot,
              spotUnavailable: data.spotUnavailable,
              perp: data.perp,
              spotSource: data.spotSource,
              spotSpec: data.spotSpec,
              perpSource: data.perpSource,
              priceBasis: data.priceBasis,
            }
          : null;
      // A full set of 15 windows exceeds Chrome's session memory quota as
      // nested objects. Store compressed JSON and keep the live arrays in memory.
      const packed=history && await packEvidence(JSON.stringify(history));
      if (markets.get(market)!==entry) return;
      await session.set({
        [historyKey(market)]: {
          language,
          data: packed,
          historyError: historyError ?? null,
          requestedAt,
          validUntil: history ? history.until + BAR : clock() + 15_000,
        },
      });
    }
  }

  async function getHistory(market) {
    const current = markets.get(market);
    if (current || !session) return current?.language === currentLanguage() ? current : undefined;
    const key = historyKey(market);
    const saved = (await session.get(key))[key];
    // An expired public window has no tab owner. Its original saved copies
    // live separately and remain available even after a failed refresh.
    if (!markets.has(market) && saved && saved.validUntil<=clock()) {
      await session.remove?.(key);
      return markets.get(market);
    }
    // A refresh in another tab may have completed during the storage read.
    if (!markets.has(market) && saved?.language === currentLanguage() && saved.validUntil > clock()) {
      let data = saved.data; // Previous SOL windows used plain objects.
      try {
        if (typeof data === 'string') data = JSON.parse(data);
        else if (data?.gzip) data=JSON.parse(await unpackEvidence(data));
      } catch { return; }
      if (data && (!isOrderAsset(data.symbol) || marketKey(data.exchange, data.symbol) !== market ||
          !Array.isArray(data.spot) || !Array.isArray(data.perp))) return;
      if (!markets.has(market)) markets.set(market, { ...saved, data, stats: new Map() });
    }
    const latest = markets.get(market);
    return latest?.language === currentLanguage() ? latest : undefined;
  }

  function readBars(venue, requestedAt, symbol = 'SOL', signal) {
    const until = Math.floor(requestedAt / BAR) * BAR;
    return cachedRead(
      requests,
      marketKey(venue, symbol) + '-bars',
      clock,
      (data, at) => {
        // A present latest candle alone is insufficient. The volume baseline
        // can also be incomplete and needs the same short retry interval.
        const incomplete = data.historyError || data.perp.at(-1)?.time !== until - BAR ||
          !hasSpotRegime(spotFeatures(priceIndex(data.spot, until), until - BAR, until));
        return incomplete ? at + 15_000 : Infinity;
      },
      async lifetime => {
        const data = await load(venue, { symbol, now: until, clock, fetcher: scopedMarketFetch(fetcher, lifetime), allowPerpOnly: true });
        if ((data.symbol ?? 'SOL') !== symbol || (data.exchange != null && data.exchange !== venue))
          throw new Error(tr('価格履歴の市場を照合できません。', 'Could not verify the market for the price history.'));
        return data;
      },
      until + BAR, signal
    );
  }

  function marketTicker(venue, symbol, signal) {
    if (!isOrderAsset(symbol) || !Object.hasOwn(TICKER, venue) || (venue === 'gmtrade' && !gmtradeTicker.supports(symbol))) return Promise.resolve(null);
    return cachedRead(requests, marketKey(venue, symbol) + '-ticker', clock,
      (quote, at) => Math.min(at + 15_000, quote.validUntil), lifetime =>
        fetchTicker(venue, symbol, scopedMarketFetch(fetcher, lifetime), clock), Infinity, signal);
  }

  async function refresh(venue, scope, symbol = 'SOL', signal) {
    const key = marketKey(venue, symbol);
    const language = currentLanguage();
    const tabId = tabOf(scope);
    const view = views.get(tabId)?.scope === scope ? views.get(tabId) : { scope };
    views.set(tabId, view);
    const ticker = marketTicker(venue, symbol, signal);
    let requestedAt = clock();
    let [tick, bars] = await Promise.allSettled([ticker, readBars(venue, requestedAt, symbol, signal)]);
    // A ticker can still be fresh after the bar window rolls over. Renew the
    // history once so that the panel need not wait for that ticker to expire.
    signal?.throwIfAborted();
    const receivedAt = clock();
    if (Math.floor(receivedAt / BAR) > Math.floor(requestedAt / BAR)) {
      requestedAt = receivedAt;
      [bars] = await Promise.allSettled([readBars(venue, requestedAt, symbol, signal)]);
    }
    signal?.throwIfAborted();
    const data = bars.status === 'fulfilled' ? bars.value : null;
    const historyError = bars.status === 'rejected' ? bars.reason.message : data.historyError;
    const latest = data?.perp.at(-1);
    if (language === currentLanguage()) await rememberHistory(key, data, historyError, requestedAt);
    // Closing and reopening the panel reuses the same document. The old
    // refresh can be canceled during history storage or in the tab queue.
    signal?.throwIfAborted();
    let market = tick.status === 'fulfilled' && tick.value?.validUntil > clock() ? tick.value : null;
    // A closed source candle can supply a reference close when the feed omits
    // volume. Traded-bar replay independently requires positive executed volume.
    if (!market && latest && latest.volume !== 0 &&
        clock() >= latest.time + BAR && clock() < latest.time + 2 * BAR) {
      market = {
        venue, symbol,
        price: latest.close,
        priceKind: 'candle-close',
        source: data.perpSource + tr(...candleLabels.close),
        observedAt: latest.time + BAR,
        fetchedAt: data.perpFetchedAt,
        candleTime: latest.time,
        validUntil: latest.time + 2 * BAR,
      };
    }
    if (!market || clock() >= market.validUntil) {
      await ordered(tabId, () => {
        signal?.throwIfAborted();
        if (views.get(tabId) === view) return erase('quote', tabId);
      });
      const reason = bars.status === 'rejected' ? historyError : tr('直近の確定5分足や新しい約定価格を取得できません。', 'No recent closed 5-minute candle or fresh trade price available.');
      throw new Error(reason + tr(' 指値欄または想定入口価格で試算できます。', ' Use a limit price or enter an estimated entry price.'));
    }
    await ordered(tabId, () => {
      signal?.throwIfAborted();
      if (views.get(tabId) !== view) throw new Error(tr('取引タブが移動しました。', 'The trading tab has navigated away.'));
      return write('quote', scope, market, market.validUntil);
    });
    return { ok: true, market, historyError: historyError ?? null, gaps: data?.gaps };
  }

  async function appliedPreset(venue, id, conditions) {
    if (typeof id !== 'string' || id.length > 400 || !conditions) return null;
    return livePresetProvenance(await readPreset(venue,id), venue, id, conditions);
  }

  async function calculate(venue, scope, draft, symbol, observed) {
    const key = marketKey(venue, symbol);
    const input = validateDraft(draft, symbol);
    if (!input.manualSize && ['phoenix', 'jupiter'].includes(venue) && input.unit !== symbol)
      throw new Error(tr('注文サイズを' + symbol + '単位に切り替えてください。', 'Switch the order size unit to ' + symbol + '.'));
    const now = clock();
    const reference =
      input.entryPrice != null
        ? {
            venue, symbol,
            price: input.entryPrice,
            priceKind: input.entrySource === 'limit-field' ? 'limit-field' : 'manual',
            source: input.entrySource === 'limit-field' ? tr(...quoteLabels.limit) : tr(...quoteLabels.manual),
            candleTime: null,
            fetchedAt: now,
            validUntil: now + 2 * MINUTE,
          }
        : await read('quote', scope);
    if (!reference || (reference.symbol ?? 'SOL') !== symbol || reference.venue !== venue || now >= reference.validUntil)
      throw new Error(tr('価格を更新するか、指値欄または想定入口価格を指定してください。', 'Refresh the price, select a limit field or enter an estimated entry price.'));
    const entryPrice = reference.price;
    const direction = input.side === 'long' ? 1 : -1;
    const notional = input.unit === symbol ? input.value * entryPrice : input.value;
    const compareNotional = notional * input.compareRatio;
    if (![notional, compareNotional].every((n) => finite(n) && n >= 0.00000001 && n <= 1e9))
      throw new Error(tr('想定元本・比較元本は0.00000001〜10億 USDの範囲で指定してください。', 'Enter both notionals between 0.00000001 and 1 billion USD.'));
    const takeProfitPrice = entryPrice * (1 + (direction * input.targetPct) / 100);
    const stopLossPrice = entryPrice * (1 - (direction * input.stopPct) / 100);
    const terms = {
      side: input.side,
      entryPrice,
      takeProfitPrice,
      stopLossPrice,
      feeBps: input.feeBps,
      slippageBps: input.slippageBps,
      holdMinutes: input.holdMinutes,
      carryBpsPerHour: input.carryBpsPerHour,
      signalMode: input.signalMode,
      thresholdPct: input.thresholdPct,
      exitMode: input.exitMode,
      targetPct: input.targetPct,
      stopPct: input.stopPct,
    };
    // The model normally fixes USD spent at the slipped entry. A base order
    // instead fixes base units, so keep that exact quantity after entry slippage.
    const limitEntry = reference.priceKind === 'limit-field';
    const settle = (size) => scenarioSettlement({
      ...terms, limitEntry, notional: entryNotional(size, input.unit, input.side, limitEntry ? 0 : input.slippageBps),
    });
    const currentSettlement = settle(notional);
    const exits = scenarioValues(currentSettlement);
    const comparisonExits = scenarioValues(settle(compareNotional));
    const feed = await getHistory(key);
    const data = feed?.data;
    let sim = null,
      historyReason = feed?.historyError ?? tr(...planNotes.load);
    // Every live estimate requires the current completed window.
    const needsWindow = terms.signalMode !== 'threshold';
    const cutoff = Math.floor(now / BAR) * BAR;
    const spotUnavailable = data?.until === cutoff && data.spotUnavailable === true;
    const noTradedBars = data?.until === cutoff && (!feed.historyError || spotUnavailable) &&
      data.priceBasis !== 'oracle' && data.perp.length > 0 && !data.perp.some(bar => bar.volume > 0);
    function forSizes(notional, compareNotional, signalMode = terms.signalMode) {
      if (!data || data.until !== cutoff || (feed.historyError && !(spotUnavailable && isScheduledSignal(signalMode))))
        return null;
      // Settle at the requested sizes. Rescaling a rounded fill from a
      // fixed-size replay can put its period mean on the wrong side of a cent.
      const key = [notional, compareNotional, signalMode, terms.side, terms.feeBps, terms.slippageBps, terms.holdMinutes, terms.thresholdPct,
        terms.carryBpsPerHour, terms.exitMode, ...(terms.exitMode === 'bracket' ? [terms.targetPct, terms.stopPct] : [])].join('/');
      let sim = feed.stats.get(key);
      if (!sim) {
        sim = replay({
          ...terms, signalMode,
          notional,
          compareNotional,
          spot: data.spot,
          perp: data.perp,
          asOf: data.until,
          priceBasis: data.priceBasis,
        });
        if (feed.stats.size >= 8) feed.stats.clear();
        feed.stats.set(key, sim);
      }
      return sim;
    }
    sim = forSizes(notional, compareNotional);
    // Choose by coverage alone, never by return. A saved or explicitly chosen
    // signal always keeps its original population, even if it yields zero cases.
    let fallbackFromSimilar;
    if (draft.autoHourly === true && !draft.ruleId && terms.signalMode === 'similar' && (sim || spotUnavailable)) {
      const similarCount = sim?.evaluated ?? 0;
      for (const mode of ['hourly', 'quarterHourly']) {
        if (sim?.evaluated >= 10) break;
        const scheduled = forSizes(notional, compareNotional, mode);
        // Below ten, keep the largest available sample, preferring the
        // original signal on a tie. Zero fills never create a fallback.
        if (scheduled?.evaluated > (sim?.evaluated ?? 0)) {
          fallbackFromSimilar = similarCount;
          terms.signalMode = mode;
          sim = scheduled;
        }
      }
    }
    if (sim) historyReason = sim.reason;
    else if (data && data.until !== cutoff && (!feed.historyError || data.spotUnavailable))
      historyReason = tr(...planNotes.stale);
    // Replay fixes a USD notional at each historical entry; current base inputs
    // are compared at the USD notional equivalent shown in the panel.
    function sizedResult(exits, stats) {
      return {
        ...exits,
        wins: stats?.wins ?? null,
        losses: stats?.losses ?? null,
        mean: stats?.mean ?? null,
        winMean: stats?.winMean ?? null,
        lossMean: stats?.lossMean ?? null,
        worstDecileMean: stats?.worstDecileMean ?? null,
      };
    }
    const current = sizedResult(exits, sim?.current);
    const comparison = sizedResult(comparisonExits, sim?.comparison);
    const link = draft.orderDraft?.observation;
    const snapshot = link && observed?.(link.account);
    const stale = () => new Error(tr('口座の明細が変わりました。再試算してください。','The account observation changed. Refresh the estimate.'));
    if (link && (!snapshot || snapshot.fetchedAt !== link.fetchedAt)) throw stale();
    const lot = snapshot && await readLot({venue,symbol,marketId:snapshot.marketId,fetcher,now:clock()});
    const positionComparison = draft.orderDraft && positionEstimates({
      snapshot, lot, symbol, size:draft.orderDraft.size, ticket:draft.orderDraft.ticket,
      selectedId:link?.selectedId, ratio:input.compareRatio, ratioPct:draft.orderDraft.ratioPct,
      quote:reference.priceKind !== 'manual' && ['pacifica','phoenix'].includes(venue) ? 'USDC' : 'USD',
      reference:draft.orderDraft.entryExact ?? entryPrice, terms, limitEntry,
    });
    if (draft.orderDraft?.ticket?.operation === 'reduceOnly' && !snapshot) throw stale();
    // The fixed evaluation uses quote budgets for a fresh market entry.
    // A base-sized, reducing or already-working order can have different fills.
    const size = draft.orderDraft?.size, ratio = draft.orderDraft?.ratioPct;
    const exact = value => numeric(value) ? decimal(value,{exact:true}) : null;
    const sizeUsd = exact(size?.raw), ratioPct = exact(ratio);
    const supported = input.unit === 'USD' && size?.kind === 'usd' && sizeUsd === decimal(notional) &&
      ratioPct > 0n && sizeUsd * ratioPct === decimal(compareNotional) * 100n * UNIT &&
      draft.orderDraft?.ticket?.orderType === 'market' && !limitEntry && positionComparison?.quote === 'USD' &&
      snapshot?.orders?.length === 0 && positionComparison.current.purpose === 'open' &&
      positionComparison.comparison.purpose === 'open';
    let assessment = null, assessmentNote;
    if (supported) {
      try {
        assessment = await assess({venue,symbol,mode:'live',...terms,orderType:'market',notional,compareNotional,asOf:now});
        assessmentNote = assessment ? assessment.reasons.map(assessmentReason).join(' / ') :
          tr('分析画面でこの市場の固定評価資料を採用してください。', 'Select fixed evaluation evidence for this market in Analysis.');
      } catch {
        assessmentNote = tr('固定評価資料を読み取れません。', 'Could not read the fixed evaluation evidence.');
      }
    } else if (input.manualSize) assessmentNote = tr('手入力の試算では、現在の建玉や未約定注文を考慮していません。',
      'Manual simulations exclude current positions and open orders.');
    else assessmentNote = tr('USD元本の成行と、両サイズが新規となる口座・未約定注文の状態を照合してください。',
      'Verify a USD-sized market order and an account with no working orders for which both sizes open new exposure.');
    if (draft.dailySource && (!draft.dailyAccount || draft.dailySource !== venue ||
        (!draft.dailyEvidence && draft.dailySource !== 'bulk')))
      throw new Error(tr('自動取得をもう一度有効にしてください。', 'Enable account tracking again.'));
    const scopeMismatch = draft.dailySource && snapshot && (snapshot.account !== draft.dailyAccount ||
      (snapshot.subaccount ?? 0) !== (draft.dailyEvidence?.subaccount ?? 0) ||
      (snapshot.pdaIndex ?? 0) !== (draft.dailyEvidence?.pdaIndex ?? 0));
    const tails = draft.dailyPnl != null ? dailyOpeningTails(assessment,[notional,compareNotional]) : null;
    const changes = dailyOrderChanges(positionComparison,tails);
    const daily = dailyProjection({
      baseline:draft.dailyPnl, timeZone:draft.dailyTimeZone, asOf:now, enteredAt:draft.dailyEnteredAt, holdMinutes:terms.holdMinutes,
      venue, account:draft.dailyAccount, evidence:draft.dailyEvidence, changes, scopeMismatch,
      bulk:venue === 'bulk' && draft.dailySource === 'bulk' ? {net:draft.dailyNetExact,validUntil:draft.dailyValidUntil} : null,
    });
    const validUntil = Math.min(assessment?.status === 'eligible' ? assessment.rule.validUntil : Infinity,
      snapshot?.validUntil ?? Infinity, reference.validUntil, daily?.validUntil ?? Infinity, needsWindow || sim ? cutoff + BAR : Infinity);
    const usdAssumption = venue === 'phoenix' ? phoenixAssumption() : null;
    const result = {
      id: uuid(),
      ...(Number.isSafeInteger(draft.inputRevision) && {inputRevision:draft.inputRevision}),
      assessment, assessmentNote,
      assessmentExclusions: assessment && Object.entries(assessment.exclusions)
        .map(([code,count]) => assessmentReason(code) + ' ' + count).join(' · '),
      ...(positionComparison && {positionComparison}),
      validUntil,
      dailyProjection: daily,
      entryPrice,
      entrySource: reference.source,
      candleTime: reference.candleTime,
      notional,
      compareNotional,
      takeProfitPrice,
      stopLossPrice,
      current,
      comparison,
      ...(fallbackFromSimilar != null && {fallbackFromSimilar}),
      evaluated: sim?.evaluated ?? 0,
      signalMode: terms.signalMode,
      reference: sim?.reference ?? null,
      historyReason,
      spotUnavailable,
      noTradedBars,
      priceBasis: data?.priceBasis,
      usdAssumption,
    };
    const preset = await appliedPreset(venue, draft.ruleId, input);
    result.preset = preset;
    const record = {
      ...terms, ...(draft.revision != null && {revision:draft.revision}), ...(limitEntry && {limitEntry:true}),
      ...(positionComparison && {positionComparison, revision:draft.revision, orderInput:draft.orderDraft.size,
        orderTicket:draft.orderDraft.ticket, ratioPercent:draft.orderDraft.ratioPct}),
      ...(snapshot && {account:snapshot.account, observation:{account:snapshot.account, generation:link.generation ?? null, fetchedAt:snapshot.fetchedAt}}),
      id: result.id,
      time: now,
      asOf: now,
      dailyProjection: daily,
      ...(daily?.source && draft.dailyAccount && { dailyAccount:draft.dailyAccount, dailyGeneration:draft.dailyGeneration ?? null }),
      version: 1,
      venue,
      symbol,
      mode: 'live',
      dataMode: 'live-order',
      ...(input.manualSize && { manualSize: true }),
      inputUnit: input.unit,
      inputValue: input.value,
      ...(Number.isSafeInteger(draft.inputRevision) && {inputRevision:draft.inputRevision}),
      targetPct: input.targetPct,
      stopPct: input.stopPct,
      compareRatio: input.compareRatio,
      quote: reference,
      candleTime: reference.candleTime,
      exitMode: terms.exitMode,
      status: assessment?.status === 'eligible' ? 'eligible' : 'held',
      assessment, assessmentNote,
      notional,
      compareNotional,
      mean: current.mean,
      comparisonMean: comparison.mean,
      evaluated: result.evaluated,
      reference: result.reference,
      historyReason,
      results: sim ? replaySummary(sim) : null,
      validUntil,
      exits,
      comparisonExits,
      preset,
      usdAssumption,
      assumptions: [
        ...(venue === 'jupiter' && !input.manualSize ? [tr('注文ボタンに表示された丸め済みの' + symbol + '建玉数量を使用。', 'Uses the rounded ' + symbol + ' position size on the order button.')] : []),
        ...(usdAssumption ? [usdAssumption] : []),
        ...(sim?.assumptions ?? [tr('片道手数料・スリッページ・1時間の保有費用は指定値を仮定。', 'Assumes the specified fee and slippage per side, and hourly holding cost.')]),
        historyReason,
      ],
      source: [reference.source, ...(sim && !isScheduledSignal(terms.signalMode) ? [data.spotSource] : []), ...(sim ? [data.perpSource] : [])],
    };
    const intent = orderIntent(snapshot,draft.orderDraft,record);
    if (intent) {
      // Never convert Jupiter's rounded token display or its collateral
      // into the signed USD size. Only an explicit pre-trade size qualifies.
      if (venue === 'jupiter' && typeof draft.requestedUsd === 'string' &&
          /^\d{1,13}(?:\.\d{1,6})?$/.test(draft.requestedUsd) && decimal(draft.requestedUsd)>0n)
        intent.requestedUsd = draft.requestedUsd;
      record.orderIntent = intent;
      result.canWatchSubmission = watchableIntent(venue,intent,record.inputUnit);
    }
    record.reproduction = await freezePlanEvidence(data,sim,{...terms,notional,compareNotional},cutoff,draft.revision ?? record.id);
    if (sim) Object.assign(record,await readSimilar({venue,symbol,side:terms.side,cutoff,data,account:record.account ?? record.dailyAccount}));
    if (draft.revision != null && revisions.get(scope) !== draft.revision) throw Error(tr('注文入力が更新されました。','Order inputs have changed.'));
    if (snapshot && (observed(link.account) !== snapshot || clock() >= validUntil)) throw stale();
    await write('pending', scope, record, validUntil);
    // Share only the aggregate for this estimate. The journal, account and
    // per-trade evidence stay in the extension worker.
    result.asOf = cutoff;
    result.terms = replayTerms(record);
    result.results = record.results;
    result.assumptions = sim?.assumptions;
    const similarSnapshot = record.similarSnapshot;
    if (similarSnapshot) {
      const { stats, coverage, tradeOnly } = similarSnapshot;
      result.similar = {
        count: stats.count, wins: stats.wins, tradeOnly: Boolean(tradeOnly),
        total: reviewUsd(stats.exact.total), mean: reviewUsd(stats.exact.mean),
        tail: reviewUsd(stats.exact.tailMean),
        eligible: coverage.eligible, available: coverage.available, matched: coverage.matched,
      };
    } else result.similarEvidenceState = record.similarEvidenceState;
    return { ok: true, estimate: result };
  }

  function estimate(venue, scope, draft, symbol = 'SOL', observed) {
    if (draft?.revision != null) {
      if (!Number.isSafeInteger(draft.revision) || draft.revision <= (revisions.get(scope) ?? -1))
        return Promise.reject(Error(tr('注文入力が更新されました。','Order inputs have changed.')));
      revisions.set(scope,draft.revision);
    }
    return ordered(tabOf(scope), async () => {
      try {
        return await calculate(venue, scope, draft, symbol, observed);
      } catch (error) {
        await erase('pending', tabOf(scope));
        throw error;
      }
    });
  }

  function currentDraft(scope, record, observed) {
    return record && (!revisions.has(scope) || record.revision === revisions.get(scope)) &&
      (!record.observation || observed?.(record.observation.account)?.fetchedAt === record.observation.fetchedAt);
  }

  // Resolve the source at the confirmation, before any asynchronous work on
  // the order. Pending tabs retain only their result and source fingerprint.
  async function pinAssessment(record) {
    if (!record.assessment) return record;
    const source = await assessmentVersion(record.venue,record.symbol);
    if (source?.digest !== record.assessment.digest) return null;
    const assessmentArchive = await freezeAssessment(source,record.assessment,{
      ...record,orderType:'market',asOf:record.assessment.asOf,
    });
    return {...record,assessmentArchive};
  }
  function save(scope, id, observed) {
    return ordered(tabOf(scope), async () => {
      const record = await read('pending', scope);
      if (!currentDraft(scope, record, observed) || record.id !== id ||
          (record.dailyProjection?.source === 'bulk' && !record.dailyAccount))
        throw new Error(tr('試算を更新してから計画を保存してください。', 'Refresh the estimate before saving a plan.'));
      if (!record.saved) {
        const validUntil = record.validUntil ?? Math.min(record.quote.validUntil, record.dailyProjection?.validUntil ?? Infinity);
        // Check the timestamp written to the plan, including a cutoff crossed
        // between reading the session receipt and starting the IndexedDB write.
        const pinned = await pinAssessment(record);
        if (!pinned)
          throw new Error(tr('固定評価資料が変わりました。試算を更新してください。', 'The evaluation evidence changed. Refresh the estimate.'));
        const savedAt = clock();
        if (savedAt >= validUntil) throw new Error(tr('試算を更新してから計画を保存してください。', 'Refresh the estimate before saving a plan.'));
        try {
          const generations = record.dailyAccount ? { [JSON.stringify([record.venue, record.dailyAccount])]: record.dailyGeneration } : {};
          if (record.referenceAccount) generations[JSON.stringify([record.venue,record.referenceAccount])] = record.referenceGeneration;
          if (record.observation) generations[JSON.stringify([record.venue, record.account])] = record.observation.generation;
          const manual = { ...pinned, time: savedAt, savedAt };
          // Keep the scope and direction seen before the order. This is
          // never a substitute for a trusted click or for its rule ledger.
          if (manual.venue === 'phoenix' && manual.observation) manual.subaccount = 'PDA 0 / 0';
          await savePlan(manual, generations);
        } catch (error) {
          // The worker might have stopped after committing the IndexedDB write
          // but before acknowledging the click. The UUID identifies that snapshot.
          if (error.name !== 'ConstraintError') throw error;
        }
        await write('pending', scope, { ...record, saved: true }, validUntil);
      }
      return { ok: true, id };
    });
  }
  // Pin the evidence for this activation at receipt. The native action itself
  // immediately invalidates the shared position, even while tabs.get is pending.
  function clickDraft(scope, action, observed) {
    if (!action?.estimateId) return null;
    const revision = revisions.get(scope);
    const position = observed?.(action.account);
    return read('pending', scope, action.clickedAt).then(async record => {
      if (record?.id !== action.estimateId || record.manualSize || (revision != null && record.revision !== revision) ||
          (record.observation && (record.observation.account !== action.account || position?.fetchedAt !== record.observation.fetchedAt)))
        return null;
      if (record.assessment?.status === 'eligible' &&
          (action.purpose !== 'open' || (action.orderType && action.orderType !== 'market'))) return null;
      return pinAssessment(record);
    }).catch(() => null);
  }
  // Checking whether the host opened a confirmation takes a task. The click
  // invalidates its account immediately, so hold the matching draft in memory
  // for that activation only. An opener never writes a plan.
  function expireConfirmation(key, token) {
    if (confirmations.get(key)?.token === token) confirmations.delete(key);
  }
  function prepareConfirmation(venue, scope, action, observed) {
    if (!action?.estimateId || typeof action.eventId !== 'string') return;
    const key = JSON.stringify([scope, action.eventId]);
    if (confirmations.size >= 100) confirmations.delete(confirmations.keys().next().value);
    const pin = {scope, venue, account:action.account, id:action.estimateId,
      purpose:action.purpose, orderType:action.orderType, token:Symbol(), until:clock()+5000,
      draft:clickDraft(scope,action,observed)};
    confirmations.set(key,pin);
    setTimeout(expireConfirmation,5000,key,pin.token);
  }
  function confirmationDraft(scope, action, observed) {
    const key = JSON.stringify([scope, action?.eventId]);
    const pin = confirmations.get(key);
    confirmations.delete(key);
    return pin && clock() < pin.until && action.account === pin.account && action.estimateId === pin.id &&
      action.purpose === pin.purpose && action.orderType === pin.orderType
      ? pin.draft : clickDraft(scope,action,observed);
  }
  async function forgetConfirmations(venue,account) {
    for (const [key, pin] of confirmations) {
      if (pin.venue === venue && (pin.account === account || (await pin.draft)?.dailyAccount === account) &&
          confirmations.get(key) === pin) confirmations.delete(key);
    }
  }
  function capture(venue, scope, action, observed, clickedDraft = clickDraft(scope, action, observed)) {
    return ordered(tabOf(scope), async () => {
      const pending = await clickedDraft;
      const symbol = action.symbol ?? 'SOL';
      const usesLegacyDaily = pending?.dailyProjection?.source === 'bulk' && !pending.dailyAccount;
      const sameOwner = !pending?.account || (pending.account === action.account &&
        (pending.observation?.generation ?? null) === (action.accountGeneration ?? null));
      let record = nativeEntryPlan(venue, action, !usesLegacyDaily && sameOwner && pending?.symbol === symbol ? pending : null, clock());
      if (!record.capture.estimateId) {
        const terms = action.ruleInputs;
        record.reproduction = await freezePlanEvidence(null,null,{...terms,side:record.side,signalMode:record.signalMode},action.clickedAt,action.ruleRevision ?? action.eventId);
        record.reproduction.state = 'no-estimate';
        record.preset = terms && (terms.signalMode ?? 'threshold') === record.signalMode
          ? await appliedPreset(venue, action.ruleId, terms) : null;
      }
      const generations = { [JSON.stringify([venue, record.account])]: action.accountGeneration ?? null };
      if (record.referenceAccount) generations[JSON.stringify([venue,record.referenceAccount])] = record.referenceGeneration;
      if (record.dailyAccount) generations[JSON.stringify([venue, record.dailyAccount])] = record.dailyGeneration;
      try { await savePlan(record, generations); }
      catch (error) {
        if (error.name !== 'ConstraintError') throw error;
        const original = await readPlan(record.id);
        if (!original?.capture || original.account !== record.account || original.venue !== venue || original.symbol !== symbol ||
            (original.signalMode ?? 'threshold') !== record.signalMode ||
            original.time !== record.time || original.side !== record.side || original.inputValue !== record.inputValue ||
            original.inputUnit !== record.inputUnit || original.capture.purpose !== record.capture.purpose ||
            original.capture.orderType !== record.capture.orderType ||
            original.capture.limitPrice !== record.capture.limitPrice ||
            original.capture.rawQuantity !== record.capture.rawQuantity || original.capture.displayedQuantity !== record.capture.displayedQuantity ||
            original.capture.ruleRevision !== record.capture.ruleRevision || original.capture.ruleVersion !== record.capture.ruleVersion ||
            JSON.stringify(original.capture.rules) !== JSON.stringify(record.capture.rules) ||
            JSON.stringify(original.capture.confirmation) !== JSON.stringify(record.capture.confirmation))
          throw Error(tr('操作IDと保存済み計画の内容が一致しません。', 'The action ID does not match the saved plan.'));
        record = original;
      }
      return {ok:true, id:record.id, estimated:Boolean(record.capture.estimateId)};
    });
  }
  function closeTab(tabId) {
    for (const [key, pin] of confirmations) if (tabOf(pin.scope) === String(tabId)) confirmations.delete(key);
    views.delete(String(tabId));
    for (const scope of revisions.keys()) if (tabOf(scope) === String(tabId)) revisions.delete(scope);
    return ordered(String(tabId), () => Promise.all([erase('pending', tabId), erase('quote', tabId)]));
  }
  function pendingDraft(scope, id, observed) {
    return ordered(tabOf(scope), async () => {
      const record = await read('pending', scope);
      if (!currentDraft(scope, record, observed) || record.id !== id) throw Error(tr('取引所の注文欄で試算を更新してください。', 'Refresh the estimate in the exchange order panel.'));
      return record;
    });
  }
  // Share the closed-candle cache without replacing the order quote or draft.
  const marketBars = (venue, signal) => readBars(venue, clock(), 'SOL', signal);
  // Peeking at a historical selection must not refresh the current market.
  async function cachedBars(venue, symbol = 'SOL') {
    const history = await getHistory(marketKey(venue, symbol));
    return !history?.historyError && currentCandleWindow(history?.data, venue, clock(), symbol) ? history.data : null;
  }
  return { refresh, estimate, save, capture, clickDraft, prepareConfirmation, confirmationDraft, forgetConfirmations, closeTab, pendingDraft, marketBars, cachedBars };
}
