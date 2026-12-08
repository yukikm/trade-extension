// This service is used only by the extension worker. A venue is recovered from
// the sending tab; the page never supplies a fetch URL, a stored plan, or a price feed.
import { loadMarket } from './market.js';
import { replay, scenario } from './analysis.js';
import { addPlan } from './storage.js';

const BAR = 300_000;
const MINUTE = 60_000;
const TICKER = 'https://mainnet-api1.bulk.trade/api/v1/ticker/SOL-USD';
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

async function fetchTicker(fetcher, clock) {
  const response = await fetcher(TICKER, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error('BULKの価格照会に失敗しました。');
  const row = await response.json();
  if (!row || row.symbol !== 'SOL-USD' || !['number', 'string'].includes(typeof row.lastPrice))
    throw new Error('BULKの市場・価格を照合できません。');
  const price = Number(row.lastPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('BULKの約定価格を読み取れません。');
  const fetchedAt = clock();
  return {
    venue: 'bulk',
    price,
    priceKind: 'last-trade',
    source: 'BULK 公開ticker・最終約定値',
    fetchedAt,
    candleTime: null,
    validUntil: fetchedAt + MINUTE,
  };
}

// Cache successful reads, coalesce concurrent requests, and briefly back off
// after upstream errors. Requests never await other tabs' UI or a page port.
function cachedRead(cache, key, clock, ttl, load) {
  const current = cache.get(key);
  if (current && clock() < current.expires) return current.promise;
  const record = { expires: Infinity };
  record.promise = Promise.resolve()
    .then(load)
    .then(
      (value) => {
        record.expires = clock() + (value?.historyError ? 15_000 : ttl);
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
    slippageBps,
  };
}

export function createLiveService({
  fetcher = globalThis.fetch,
  clock = Date.now,
  load = loadMarket,
  savePlan = addPlan,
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

  // chrome.storage.session lives only in browser memory. Keep one quote and
  // one pending calculation per tab across MV3 suspension, never full history.
  async function write(type, scope, value, validUntil) {
    const key = slot(type, tabOf(scope));
    const receipt = { scope, validUntil, value };
    if (session) await session.set({ [key]: receipt });
    else localSession.set(key, receipt);
  }

  async function read(type, scope) {
    const key = slot(type, tabOf(scope));
    const receipt = session ? (await session.get(key))[key] : localSession.get(key);
    if (!receipt) return null;
    if (receipt.validUntil <= clock()) {
      await erase(type, tabOf(scope));
      return null;
    }
    if (receipt.scope !== scope) return null;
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

  async function refresh(venue, scope) {
    const tabId = tabOf(scope);
    const view = views.get(tabId)?.scope === scope ? views.get(tabId) : { scope };
    views.set(tabId, view);
    const ticker =
      venue === 'bulk'
        ? cachedRead(requests, 'ticker', clock, 15_000, () => fetchTicker(fetcher, clock))
        : Promise.resolve(null);
    const history = cachedRead(requests, venue + '-bars', clock, BAR, () =>
      load(venue, { now: clock(), fetcher, allowPerpOnly: true })
    );
    const [tick, bars] = await Promise.allSettled([ticker, history]);
    const data = bars.status === 'fulfilled' ? bars.value : null;
    const historyError = bars.status === 'rejected' ? bars.reason.message : data.historyError;
    const latest = data?.perp.at(-1);
    let market = tick.status === 'fulfilled' ? tick.value : null;
    if (!market && latest && clock() < latest.time + 2 * BAR) {
      market = {
        venue,
        price: latest.close,
        priceKind: 'candle-close',
        source: data.perpSource + '・5分足終値',
        fetchedAt: data.perpFetchedAt,
        candleTime: latest.time,
        validUntil: latest.time + 2 * BAR,
      };
    }
    if (!market || clock() >= market.validUntil) {
      await ordered(tabId, () => (views.get(tabId) === view ? erase('quote', tabId) : undefined));
      throw new Error(
        (historyError || '新しい約定価格を取得できません。') + ' 指値欄または想定入口価格で試算できます。'
      );
    }
    const previous = markets.get(venue);
    markets.set(venue, {
      market,
      data,
      historyError,
      stats: previous?.data === data ? previous.stats : new Map(),
    });
    await ordered(tabId, () => {
      if (views.get(tabId) !== view) throw new Error('取引タブが移動しました。');
      return write('quote', scope, market, market.validUntil);
    });
    return { ok: true, market, historyError: historyError ?? null };
  }

  async function calculate(venue, scope, draft) {
    const input = validateDraft(draft);
    const now = clock(),
      feed = markets.get(venue);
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
      holdMinutes: 15,
      carryBpsPerHour: 0,
      thresholdPct: 0.5,
    };
    // The model normally fixes USD spent at the slipped entry. A SOL order
    // instead fixes base units, so keep that exact quantity after entry slippage.
    const fillFactor = input.unit === 'SOL' ? 1 + (direction * input.slippageBps) / 10_000 : 1;
    const exits = scenario({ ...terms, notional: notional * fillFactor });
    const comparisonExits = scenario({ ...terms, notional: compareNotional * fillFactor });
    const data = feed?.data;
    let sim = null,
      historyReason = feed?.historyError ?? '公開市場の履歴を取得してください。';
    if (data && !feed.historyError && data.until > now - 2 * BAR) {
      const key = [terms.side, terms.feeBps, terms.slippageBps].join('/');
      sim = feed.stats.get(key);
      if (!sim) {
        sim = replay({
          ...terms,
          notional: 1000,
          compareNotional: 500,
          spot: data.spot,
          perp: data.perp,
          asOf: data.until,
        });
        if (feed.stats.size >= 8) feed.stats.clear();
        feed.stats.set(key, sim);
      }
      historyReason = sim.reason;
    } else if (data && !feed.historyError) historyReason = '履歴の対象期間が古いため再取得してください。';
    // Replay fixes a USD notional at each historical entry; current SOL inputs
    // are compared at the USD notional equivalent shown in the panel.
    const mean = sim?.current.mean;
    const current = { ...exits, mean: finite(mean) ? (mean * notional) / 1000 : null };
    const comparison = { ...comparisonExits, mean: finite(mean) ? (mean * compareNotional) / 1000 : null };
    const result = {
      id: uuid(),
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
    };
    const record = {
      ...terms,
      id: result.id,
      time: now,
      asOf: now,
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
      exitMode: 'time',
      status: 'held',
      notional,
      compareNotional,
      mean: current.mean,
      comparisonMean: comparison.mean,
      evaluated: result.evaluated,
      exits,
      comparisonExits,
      preset: null,
      assumptions: ['片道手数料とスリッページは指定値、保有費用は0と仮定。', historyReason],
      source: [reference.source, ...(sim ? [data.spotSource, data.perpSource] : [])],
    };
    await write('pending', scope, record, reference.validUntil);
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
        try {
          await savePlan(record);
        } catch (error) {
          // The worker might have stopped after committing the IndexedDB write
          // but before acknowledging the click. The UUID identifies that snapshot.
          if (error.name !== 'ConstraintError') throw error;
        }
        await write('pending', scope, { ...record, saved: true }, record.quote.validUntil);
      }
      return { ok: true, id };
    });
  }
  function closeTab(tabId) {
    views.delete(String(tabId));
    return ordered(String(tabId), () => Promise.all([erase('pending', tabId), erase('quote', tabId)]));
  }
  return { refresh, estimate, save, closeTab };
}
