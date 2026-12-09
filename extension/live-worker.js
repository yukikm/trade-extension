// This service is used only by the extension worker. A venue is recovered from
// the sending tab; the page never supplies a fetch URL, a stored plan, or a price feed.
import { readLivePreset, livePresetProvenance } from './presets.js';
import { dailyProjection } from './daily-pnl.js';
import { nativeEntryPlan } from './native-plan.js';
import { loadMarket, PHOENIX_USD_ASSUMPTION } from './market.js';
import { entryNotional, replay, scenario } from './analysis.js';
import { gmtradeTicker } from './gmtrade-live-market.js';
import { addPlan, getPlan } from './storage.js';

const BAR = 300_000;
const MINUTE = 60_000;
const TICKER = {
  gmtrade: gmtradeTicker,
  bulk: { url: 'https://mainnet-api1.bulk.trade/api/v1/ticker/SOL-USD', read: bulkLastTrade },
  pacifica: { url: 'https://api.pacifica.fi/api/v1/trades?symbol=SOL', read: pacificaLastTrade },
  phoenix: { url: 'https://perp-api.phoenix.trade/v1/trades/SOL/fills?limit=20', read: phoenixLastTrade },
};
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function bulkLastTrade(row) {
  if (!row || row.symbol !== 'SOL-USD' || !['number', 'string'].includes(typeof row.lastPrice))
    throw new Error('BULKの市場・価格を照合できません。');
  const price = Number(row.lastPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('BULKの約定価格を読み取れません。');
  // BULK timestamps its ticker snapshots in Unix nanoseconds.
  const nanoseconds = typeof row.timestamp === 'string' && /^\d{1,20}$/.test(row.timestamp)
    ? Number(row.timestamp)
    : row.timestamp;
  const observedAt = Number.isInteger(nanoseconds) ? Math.floor(nanoseconds / 1_000_000) : NaN;
  return { price, observedAt, source: 'BULK 公開ticker・最終約定値' };
}

// When the newest fills share an exchange timestamp, their order within that
// timestamp is unspecified. They only identify a last price if they agree.
function uniqueFillPrice(fills, venue) {
  const prices = new Set(fills.map((row) =>
    typeof row.price === 'string' && /^\d+(?:\.\d+)?$/.test(row.price) ? Number(row.price) : NaN
  ));
  const [price] = prices;
  if (prices.size !== 1 || !finite(price) || price <= 0)
    throw new Error(venue + 'の最終約定価格を特定できません。');
  return price;
}

function pacificaLastTrade(payload) {
  if (payload?.success !== true || !Array.isArray(payload.data))
    throw new Error('Pacificaの約定履歴を読み取れません。');
  // The API scopes rows to the symbol in the URL. Its last_order_id belongs
  // to the whole response; individual fills are timestamped in milliseconds.
  const fills = payload.data.filter(
    (row) => row && ['fulfill_maker', 'fulfill_taker'].includes(row.event_type)
  );
  if (!fills.length || fills.some((row) =>
    !Number.isSafeInteger(row.created_at) || (row.symbol != null && row.symbol !== 'SOL')
  )) throw new Error('Pacificaの市場・約定時刻を照合できません。');
  const observedAt = fills.reduce((latest, row) => Math.max(latest, row.created_at), 0);
  const price = uniqueFillPrice(fills.filter((row) => row.created_at === observedAt), 'Pacifica');
  return { price, observedAt, source: 'Pacifica 公開約定履歴・最終約定値' };
}

function phoenixFillTime(fill) {
  if (fill?.marketSymbol !== 'SOL' || typeof fill.timestamp !== 'string') return null;
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(?:Z|[+-]\d\d:\d\d)$/.exec(fill.timestamp);
  if (!parts) return null;
  // Date.parse normalizes February 30 and 24:00. Round-trip the local calendar
  // and clock fields before applying the exchange's explicit UTC offset.
  const calendar = new Date(parts[1] + 'Z');
  if (!Number.isFinite(calendar.getTime()) || !calendar.toISOString().startsWith(parts[1] + '.')) return null;
  const ms = Date.parse(fill.timestamp);
  if (!Number.isSafeInteger(ms)) return null;
  // Keep fractional digits discarded by Date.parse when ordering exchange fills.
  const subMs = (parts[2] ?? '').slice(3).replace(/0+$/, '');
  return { ms, subMs };
}

function phoenixLastTrade(payload) {
  const fills = payload?.data;
  if (!Array.isArray(fills) || !fills.length || typeof payload.hasMore !== 'boolean')
    throw new Error('Phoenixの約定履歴を読み取れません。');
  const times = fills.map(phoenixFillTime);
  const compare = (a, b) => a.ms - b.ms || a.subMs.localeCompare(b.subMs, 'en');
  if (times.some((time, i) => !time || (i > 0 && compare(time, times[i - 1]) > 0)))
    throw new Error('Phoenixの市場・約定時刻を照合できません。');
  const isLatest = (time) => compare(time, times[0]) === 0;
  // The API orders by time descending. A page ending in the same timestamp
  // may omit another price in that group, even if the visible fills agree.
  if (payload.hasMore && isLatest(times.at(-1)))
    throw new Error('Phoenixの最新時刻の約定をすべて確認できません。');
  const price = uniqueFillPrice(fills.filter((_, i) => isLatest(times[i])), 'Phoenix');
  return { price, observedAt: times[0].ms, source: 'Phoenix Perp 公開約定履歴・最終約定値' };
}

async function fetchTicker(venue, fetcher, clock) {
  const provider = TICKER[venue];
  const response = await fetcher(provider.url, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error('取引所の価格照会に失敗しました。');
  const data = await response.json();
  const trade = provider.read(data);
  const { observedAt } = trade;
  const fetchedAt = clock();
  if (!Number.isSafeInteger(observedAt) || observedAt > fetchedAt || observedAt + MINUTE <= fetchedAt)
    throw new Error('最新の約定時刻を確認できません。');
  return {
    ...trade,
    venue,
    priceKind: provider.priceKind ?? 'last-trade',
    fetchedAt,
    candleTime: null,
    validUntil: observedAt + MINUTE,
  };
}

// Cache successful reads, coalesce concurrent requests, and briefly back off
// after upstream errors. Requests never await other tabs' UI or a page port.
function cachedRead(cache, key, clock, expiresAt, load) {
  const current = cache.get(key);
  if (current && clock() < current.expires) return current.promise;
  const record = { expires: Infinity };
  record.promise = Promise.resolve()
    .then(load)
    .then(
      (value) => {
        record.expires = expiresAt(value, clock());
        return value;
      },
      (err) => {
        record.expires = clock() + 10_000;
        throw err;
      }
    );
  cache.set(key, record);
  return record.promise;
}

function validateDraft(draft) {
  if (!draft || !['SOL', 'USD'].includes(draft.unit) || !['long', 'short'].includes(draft.side))
    throw new Error('注文欄の単位と売買方向を指定してください。');
  const {
    value,
    compareRatio = 0.5,
    targetPct = 2,
    stopPct = 1,
    feeBps = 3.5,
    slippageBps = 2,
    holdMinutes = 15, thresholdPct = 0.5, carryBpsPerHour = 0, exitMode = 'time',
    entryPrice,
  } = draft;
  if (
    !finite(value) ||
    value <= 0 ||
    value > 1e9 ||
    !finite(compareRatio) ||
    compareRatio <= 0 ||
    compareRatio > 100
  )
    throw new Error('有効な注文数量と比較倍率を指定してください。');
  if (![targetPct, stopPct].every((n) => finite(n) && n > 0 && n < 100))
    throw new Error('利確・損切幅は0%より大きく100%未満で指定してください。');
  if (![5, 15, 30, 60].includes(holdMinutes) || !['time', 'bracket'].includes(exitMode) ||
      ![thresholdPct, carryBpsPerHour].every((n) => finite(n) && n >= 0 && n <= 100))
    throw new Error('保有時間・現物変動幅・保有費用・過去の出口条件を確認してください。');
  if (![feeBps, slippageBps].every((n) => finite(n) && n >= 0 && n <= 100))
    throw new Error('片道の費用を0〜100 bpで指定してください。');
  if (
    entryPrice !== undefined &&
    entryPrice !== null &&
    (!finite(entryPrice) ||
      entryPrice <= 0 ||
      entryPrice > 1e9 ||
      (draft.entrySource != null && !['manual', 'limit-field'].includes(draft.entrySource)))
  )
    throw new Error('SOLの想定入口価格と出典を確認してください。');
  return {
    unit: draft.unit,
    side: draft.side,
    value,
    entryPrice,
    entrySource: draft.entrySource,
    compareRatio,
    targetPct,
    stopPct,
    feeBps,
    slippageBps, holdMinutes, thresholdPct, carryBpsPerHour, exitMode,
  };
}

export function createLiveService({
  fetcher = globalThis.fetch,
  clock = Date.now,
  load = loadMarket,
  savePlan = addPlan,
  readPreset = readLivePreset,
  readPlan = getPlan,
  session = globalThis.chrome?.storage?.session,
  uuid = () => crypto.randomUUID(),
} = {}) {
  const requests = new Map(),
    markets = new Map(),
    localSession = new Map(),
    queues = new Map(),
    views = new Map();
  const tabOf = (scope) => scope.split(':', 1)[0];
  const slot = (type, tabId) => 'perp-atlas/live/' + tabId + '/' + type;
  const historyKey = (venue) => 'perp-atlas/public-history/' + venue;

  // Quotes and pending plans belong to individual tabs and documents.
  async function write(type, scope, value, validUntil) {
    const key = slot(type, tabOf(scope));
    const receipt = { scope, validUntil, value };
    if (session) await session.set({ [key]: receipt });
    else localSession.set(key, receipt);
  }

  async function read(type, scope, clickedAt) {
    const key = slot(type, tabOf(scope));
    const receipt = session ? (await session.get(key))[key] : localSession.get(key);
    if (!receipt || receipt.scope !== scope) return null;
    const now = clock();
    // A native click can arrive after the worker wakes. Its plan describes
    // the estimate at that click; all interactive reads require a current receipt.
    const asOf = Number.isSafeInteger(clickedAt) ? Math.min(clickedAt, now) : now;
    if (receipt.validUntil <= asOf) {
      await erase(type, tabOf(scope));
      return null;
    }
    return receipt.value;
  }

  async function erase(type, tabId) {
    const key = slot(type, tabId);
    if (session) await session.remove(key);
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

  async function rememberHistory(venue, data, historyError, requestedAt) {
    // A reawakened worker may receive a failed refresh before its first estimate.
    // Recover the saved replay window before replacing it with an error.
    if (historyError && !markets.has(venue)) await getHistory(venue);
    const previous = markets.get(venue);
    if (historyError && previous?.data && !previous.historyError && previous.data.until + 2 * BAR > clock())
      return;
    if (previous?.requestedAt > requestedAt && (historyError || !previous.historyError)) return;
    if (previous && previous.data === data && previous.historyError === historyError) {
      previous.requestedAt = requestedAt;
      return;
    }
    markets.set(venue, { data, historyError, requestedAt, stats: new Map() });
    if (session) {
      // Keep one public three-day window per venue, shared by all its tabs.
      // This lets an awakened worker recalculate with changed fees and direction.
      const history =
        data && !historyError
          ? {
              until: data.until,
              spot: data.spot,
              perp: data.perp,
              spotSource: data.spotSource,
              perpSource: data.perpSource,
              priceBasis: data.priceBasis,
            }
          : null;
      await session.set({
        [historyKey(venue)]: {
          data: history,
          historyError: historyError ?? null,
          requestedAt,
          validUntil: history ? history.until + 2 * BAR : clock() + 15_000,
        },
      });
    }
  }

  async function getHistory(venue) {
    const current = markets.get(venue);
    if (current || !session) return current;
    const key = historyKey(venue);
    const saved = (await session.get(key))[key];
    // A refresh in another tab may have completed during the storage read.
    if (!markets.has(venue) && saved?.validUntil > clock())
      markets.set(venue, { ...saved, stats: new Map() });
    return markets.get(venue);
  }

  async function refresh(venue, scope) {
    const tabId = tabOf(scope);
    const view = views.get(tabId)?.scope === scope ? views.get(tabId) : { scope };
    views.set(tabId, view);
    const ticker =
      Object.hasOwn(TICKER, venue)
        ? cachedRead(
            requests,
            venue + '-ticker',
            clock,
            (quote, at) => Math.min(at + 15_000, quote.validUntil),
            () => fetchTicker(venue, fetcher, clock)
          )
        : Promise.resolve(null);
    const requestedAt = clock();
    const until = Math.floor(requestedAt / BAR) * BAR;
    const history = cachedRead(
      requests,
      venue + '-bars',
      clock,
      (data, at) => {
        const incomplete = data.historyError || data.perp.at(-1)?.time !== until - BAR;
        return Math.min(until + BAR, incomplete ? at + 15_000 : Infinity);
      },
      () => load(venue, { now: requestedAt, fetcher, allowPerpOnly: true })
    );
    const [tick, bars] = await Promise.allSettled([ticker, history]);
    const data = bars.status === 'fulfilled' ? bars.value : null;
    const historyError = bars.status === 'rejected' ? bars.reason.message : data.historyError;
    const latest = data?.perp.at(-1);
    await rememberHistory(venue, data, historyError, requestedAt);
    let market = tick.status === 'fulfilled' && tick.value?.validUntil > clock() ? tick.value : null;
    // A closed source candle can supply a reference close when the feed omits
    // volume. Traded-bar replay independently requires positive executed volume.
    if (!market && latest && latest.volume !== 0 &&
        clock() >= latest.time + BAR && clock() < latest.time + 2 * BAR) {
      market = {
        venue,
        price: latest.close,
        priceKind: 'candle-close',
        source: data.perpSource + '・5分足終値',
        observedAt: latest.time + BAR,
        fetchedAt: data.perpFetchedAt,
        candleTime: latest.time,
        validUntil: latest.time + 2 * BAR,
      };
    }
    if (!market || clock() >= market.validUntil) {
      await ordered(tabId, () => (views.get(tabId) === view ? erase('quote', tabId) : undefined));
      const reason = bars.status === 'rejected' ? historyError : '直近の確定5分足や新しい約定価格を取得できません。';
      throw new Error(reason + ' 指値欄または想定入口価格で試算できます。');
    }
    await ordered(tabId, () => {
      if (views.get(tabId) !== view) throw new Error('取引タブが移動しました。');
      return write('quote', scope, market, market.validUntil);
    });
    return { ok: true, market, historyError: historyError ?? null };
  }

  async function appliedPreset(venue, id, conditions) {
    if (typeof id !== 'string' || id.length > 400 || !conditions) return null;
    return livePresetProvenance(await readPreset(venue,id), venue, id, conditions);
  }

  async function calculate(venue, scope, draft) {
    const input = validateDraft(draft);
    if (['phoenix', 'jupiter'].includes(venue) && input.unit !== 'SOL')
      throw new Error('注文サイズをSOL単位に切り替えてください。');
    const now = clock();
    const reference =
      input.entryPrice != null
        ? {
            price: input.entryPrice,
            priceKind: input.entrySource === 'limit-field' ? 'limit-field' : 'manual',
            source: input.entrySource === 'limit-field' ? '注文画面の指値欄' : 'パネルで指定した想定価格',
            candleTime: null,
            fetchedAt: now,
            validUntil: now + 2 * MINUTE,
          }
        : await read('quote', scope);
    if (!reference || now >= reference.validUntil)
      throw new Error('価格を更新するか、指値欄または想定入口価格を指定してください。');
    const entryPrice = reference.price;
    const direction = input.side === 'long' ? 1 : -1;
    const notional = input.unit === 'SOL' ? input.value * entryPrice : input.value;
    const compareNotional = notional * input.compareRatio;
    if (![notional, compareNotional].every((n) => finite(n) && n >= 0.00000001 && n <= 1e9))
      throw new Error('想定元本・比較元本は0.00000001〜10億 USDの範囲で指定してください。');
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
      thresholdPct: input.thresholdPct,
      exitMode: input.exitMode,
      targetPct: input.targetPct,
      stopPct: input.stopPct,
    };
    // The model normally fixes USD spent at the slipped entry. A SOL order
    // instead fixes base units, so keep that exact quantity after entry slippage.
    const sizeExits = (size) => scenario({
      ...terms, notional: entryNotional(size, input.unit, input.side, input.slippageBps),
    });
    const exits = sizeExits(notional);
    const comparisonExits = sizeExits(compareNotional);
    const feed = await getHistory(venue);
    const data = feed?.data;
    let sim = null,
      historyReason = feed?.historyError ?? '公開市場の履歴を取得してください。';
    if (data && !feed.historyError && data.until > now - 2 * BAR) {
      const key = [terms.side, terms.feeBps, terms.slippageBps, terms.holdMinutes, terms.thresholdPct,
        terms.carryBpsPerHour, terms.exitMode, ...(terms.exitMode === 'bracket' ? [terms.targetPct, terms.stopPct] : [])].join('/');
      sim = feed.stats.get(key);
      if (!sim) {
        sim = replay({
          ...terms,
          notional: 1000,
          compareNotional: 500,
          spot: data.spot,
          perp: data.perp,
          asOf: data.until,
          priceBasis: data.priceBasis,
        });
        if (feed.stats.size >= 8) feed.stats.clear();
        feed.stats.set(key, sim);
      }
      historyReason = sim.reason;
    } else if (data && !feed.historyError) historyReason = '履歴の対象期間が古いため再取得してください。';
    // Replay fixes a USD notional at each historical entry; current SOL inputs
    // are compared at the USD notional equivalent shown in the panel.
    function sizedResult(exits, size) {
      const result = { ...exits };
      for (const field of ['winMean', 'lossMean', 'mean', 'worstDecileMean']) {
        const value = sim?.current[field];
        result[field] = finite(value) ? value * size / 1000 : null;
      }
      return result;
    }
    const current = sizedResult(exits, notional);
    const comparison = sizedResult(comparisonExits, compareNotional);
    const daily = dailyProjection({
      baseline: draft.dailyPnl, timeZone: draft.dailyTimeZone, asOf: now,
      enteredAt: draft.dailyEnteredAt, holdMinutes: terms.holdMinutes,
      current: current.worstDecileMean, comparison: comparison.worstDecileMean,
    });
    const validUntil = Math.min(reference.validUntil, daily?.validUntil ?? Infinity);
    const usdAssumption = venue === 'phoenix' ? PHOENIX_USD_ASSUMPTION : null;
    const result = {
      id: uuid(),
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
      evaluated: sim?.evaluated ?? 0,
      historyReason,
      priceBasis: data?.priceBasis,
      usdAssumption,
    };
    const preset = await appliedPreset(venue, draft.ruleId, input);
    result.preset = preset;
    const record = {
      ...terms,
      id: result.id,
      time: now,
      asOf: now,
      dailyProjection: daily,
      version: 1,
      venue,
      symbol: 'SOL',
      mode: 'live',
      dataMode: 'live-order',
      inputUnit: input.unit,
      inputValue: input.value,
      targetPct: input.targetPct,
      stopPct: input.stopPct,
      compareRatio: input.compareRatio,
      quote: reference,
      candleTime: reference.candleTime,
      exitMode: terms.exitMode,
      status: 'held',
      notional,
      compareNotional,
      mean: current.mean,
      comparisonMean: comparison.mean,
      evaluated: result.evaluated,
      exits,
      comparisonExits,
      preset,
      usdAssumption,
      assumptions: [
        ...(venue === 'jupiter' ? ['注文ボタンに表示された丸め済みのSOL建玉数量を使用。'] : []),
        ...(data?.priceBasis === 'oracle' ? ['過去平均はオラクル参照価格での仮想約定。出来高は未取得。'] : []),
        ...(usdAssumption ? [usdAssumption] : []),
        '片道手数料・スリッページ・1時間の保有費用は指定値を仮定。',
        historyReason,
      ],
      source: [reference.source, ...(sim ? [data.spotSource, data.perpSource] : [])],
    };
    await write('pending', scope, record, validUntil);
    return { ok: true, estimate: result };
  }

  function estimate(venue, scope, draft) {
    return ordered(tabOf(scope), async () => {
      try {
        return await calculate(venue, scope, draft);
      } catch (error) {
        await erase('pending', tabOf(scope));
        throw error;
      }
    });
  }

  function save(scope, id) {
    return ordered(tabOf(scope), async () => {
      const record = await read('pending', scope);
      if (!record || record.id !== id) throw new Error('試算を更新してから計画を保存してください。');
      if (!record.saved) {
        const validUntil = Math.min(record.quote.validUntil, record.dailyProjection?.validUntil ?? Infinity);
        // Check the timestamp written to the plan, including a cutoff crossed
        // between reading the session receipt and starting the IndexedDB write.
        const savedAt = clock();
        if (savedAt >= validUntil) throw new Error('試算を更新してから計画を保存してください。');
        try {
          await savePlan({ ...record, time: savedAt, savedAt });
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
  function capture(venue, scope, action) {
    return ordered(tabOf(scope), async () => {
      const pending = action.estimateId ? await read('pending', scope, action.clickedAt) : null;
      let record = nativeEntryPlan(venue, action, pending, clock());
      if (!record.capture.estimateId) record.preset = await appliedPreset(venue, action.ruleId, action.ruleInputs);
      try { await savePlan(record); }
      catch (error) {
        if (error.name !== 'ConstraintError') throw error;
        const original = await readPlan(record.id);
        if (!original?.capture || original.account !== record.account || original.venue !== venue ||
            original.time !== record.time || original.side !== record.side || original.inputValue !== record.inputValue ||
            original.inputUnit !== record.inputUnit || original.capture.purpose !== record.capture.purpose)
          throw Error('操作IDと保存済み計画の内容が一致しません。');
        record = original;
      }
      return {ok:true, id:record.id, estimated:Boolean(record.capture.estimateId)};
    });
  }
  function closeTab(tabId) {
    views.delete(String(tabId));
    return ordered(String(tabId), () => Promise.all([erase('pending', tabId), erase('quote', tabId)]));
  }
  function pendingDraft(scope, id) {
    return ordered(tabOf(scope), async () => {
      const record = await read('pending', scope);
      if (!record || record.id !== id) throw Error('取引所の注文欄で試算を更新してください。');
      return record;
    });
  }
  return { refresh, estimate, save, capture, closeTab, pendingDraft };
}
