import { candleCoverage } from './market-coverage.js';
import { captureMarketReads, publicMarketFetch } from './public-market-reads.js';
import { tr } from './i18n.js';
import { candleLabels, planNotes, marketNotes, marketHttpNote } from './plan-labels.js';
// Timestamps identify the UTC start of a five-minute bar. Volume is USD on
// GeckoTerminal and base units on the perp feeds. Never add the two volumes together.
import { jupiterPerpRequest } from './jupiter-market.js';
import { gmtradeCandleRequest } from './gmtrade-live-market.js';
import { isOrderAsset, replayScale } from './markets.js';
import { discoveredSpotSeries, matchesSpotPair, spotSeries, spotSearchUrl } from './spot-series.js';
import { reviewPoolRequest, reviewMarkets } from './review-markets.js';
import { numeric } from './decimal.js';
import { candlePrices, parseCandles } from './candle-prices.js';

const INTERVAL = 300_000;
const COUNT = 864;
const VENUES = Object.freeze({
  bulk: 'BULK',
  pacifica: 'Pacifica',
  phoenix: 'Phoenix Perp',
  jupiter: 'Jupiter Perps',
  gmtrade: 'GMTrade',
});
const spotLabel = () => tr('CoinGecko（GeckoTerminal）· Orca SOL/USDC · USD 換算', 'CoinGecko (GeckoTerminal) · Orca SOL/USDC · USD equivalent');
const tradeSources = new Set([VENUES.bulk, VENUES.pacifica, VENUES.phoenix]);
export const phoenixAssumption = () => tr(...planNotes.phoenix);

function makeUrl(base, query) {
  const url = new URL(base);
  url.search = new URLSearchParams(query);
  return url;
}

async function getRows(url, source, fetcher, extract, signal, clock = Date.now) {
  let payload;
  let response;
  try {
    response = await fetcher(url.href, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000),
    });
    if (response.ok) payload = parseCandles(await response.text(), { parallel: source === VENUES.jupiter });
  } catch {
    throw new Error(source + tr(...marketNotes.network));
  }
  if (!response.ok) {
    if (url.origin === 'http://127.0.0.1:8787' &&
        (await response.json().catch(() => null))?.code === 'market_capacity')
      throw new Error(tr('ローカル市場の保持上限に達しました。既に読み込んだ銘柄を選び直してください。',
        'The local market capacity is full. Select a market already loaded.'));
    const after = response.headers?.get('Retry-After');
    const delay = after && (/^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now());
    throw Object.assign(new Error(source + tr(...marketHttpNote(response.status))), {
      status: response.status, rateHandled: response.headers?.get('X-Perp-Atlas-Rate-Handled') === '1', retryAfterMs:Number.isFinite(delay) ? Math.max(0,delay) : null,
    });
  }
  const rows = extract(payload);
  if (!Array.isArray(rows)) throw new Error(source + tr(...marketNotes.format));
  return { rows, receivedAt: clock(), fetchedAt: Number.isSafeInteger(payload?.fetchedAt) ? payload.fetchedAt : null };
}

function number(value) {
  return numeric(value) ? Number(value) : NaN;
}

// The chart needs numeric OHLC and gaps. Exit replay also needs to know
// which gaps are conflicts, and any opening digits lost in Number conversion.
const reviewSeries = new WeakMap();
export const exitPriceBars = bars => reviewSeries.get(bars) ?? bars;

function normalize(rows, unpack, from, until, knownThrough, { interval = INTERVAL, trade = false, exit = false } = {}) {
  const bars = new Map();
  const unusable = new Map();
  let precisePrices = false;
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const fields = unpack(raw);
    if (!fields) continue;
    const [time, open, high, low, close] = fields.slice(0, 5).map(number);
    const volume = fields[5] == null ? null : number(fields[5]);
    if (!Number.isSafeInteger(time) || time % interval !== 0 || time < from || time >= until) continue;
    if (![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) continue;
    if (high < Math.max(open, close) || low > Math.min(open, close)) continue;
    if (volume !== null && (!Number.isFinite(volume) || volume < 0)) continue;
    const [availableAt = time + interval, availabilityBasis = 'assumed', revision] = fields.slice(6);
    if (!Number.isSafeInteger(availableAt) || availableAt < time + interval) continue;
    if (!['published', 'observed', 'assumed'].includes(availabilityBasis)) continue;
    const key = time + '/' + availableAt;
    // The chart and its entry price must refer to one point-in-time version.
    // Keep only the time of a late revision so a backfill cannot replace it.
    if ((trade || exit) && availableAt > time + interval) {
      unusable.set(key, { time, availableAt });
      continue;
    }
    if (availableAt > knownThrough) continue;
    const prices = candlePrices(fields[1], fields[4]);
    if (!prices) {
      unusable.set(key, { time, availableAt });
      continue;
    }
    const bar = { time, ...prices, high, low, volume, availableAt, availabilityBasis };
    if (bar.openExact != null || bar.closeExact != null) precisePrices = true;
    if (typeof revision === 'string') bar.revision = revision;
    // A response with conflicting revisions provides no publication times.
    const prev = bars.get(key);
    if (prev && ['open', 'openExact', 'high', 'low', 'close', 'closeExact', 'volume'].some((k) => prev[k] !== bar[k])) {
      unusable.set(key, { time, availableAt });
    } else {
      bars.set(key, bar);
    }
  }
  for (const key of unusable.keys()) bars.delete(key);
  const order = (a, b) => a.time - b.time || a.availableAt - b.availableAt;
  const series = Array.from(bars.values()).sort(order);
  if ((trade || exit) && (unusable.size || precisePrices)) {
    const exits = series.map(bar => bar.openExact == null && bar.closeExact == null ? bar :
      { ...bar, open: bar.openExact ?? bar.open, close: bar.closeExact ?? bar.close });
    const output = exit ? exits : series;
    // A timestamp without prices is observed but not fillable in indexExitBars.
    const blocked = new Map();
    for (const bar of unusable.values()) {
      if (!bars.has(bar.time + '/' + (bar.time + interval))) blocked.set(bar.time, bar);
    }
    reviewSeries.set(output, blocked.size ? [...exits, ...blocked.values()].sort(order) : exits);
    return output;
  }
  return series;
}

function perpRequest(exchange, from, until, contract = exchange === 'bulk' ? 'SOL-USD' : 'SOL', minutes = 5, limit) {
  if (exchange === 'jupiter') return jupiterPerpRequest(from, until, minutes, contract);
  // GMTrade includes the current, unfinished candle in its latest-N response.
  if (exchange === 'gmtrade') return gmtradeCandleRequest(minutes, contract, limit && limit + 1);
  const trade = (r, fields) => {
    if (r.isFinal != null && r.isFinal !== true) return null;
    return [...fields, r.availableAt, r.availabilityBasis, r.revision];
  };
  if (exchange === 'phoenix') {
    return {
      url: makeUrl('https://perp-api.phoenix.trade/v1/candles_v2/' + contract, {
        timeframe: minutes + 'm',
        from,
        to: until,
        limit: limit ?? COUNT,
        includePartial: false,
      }),
      extract: (data) =>
        data?.symbol === contract &&
        data.timeframe === minutes + 'm' &&
        data.from === from &&
        data.to === until &&
        data.bars,
      unpack: (r) => {
        if (r.isFinal !== true || r.externalSource != null) return null;
        // A candle reporting no fills cannot provide a new traded price.
        const count = r.tradeCount == null ? null : number(r.tradeCount);
        if (count != null && (!Number.isSafeInteger(count) || count < 0)) return null;
        if (count === 0 && r.volume != null && number(r.volume) !== 0) return null;
        const volume = count === 0 ? 0 : r.volume;
        return trade(r, [r.time, r.open, r.high, r.low, r.close, volume]);
      },
    };
  }
  const unpack = (r) => {
    // BULK and Pacifica use an exclusive end timestamp. Do not turn a
    // mismatched interval or an explicit lack of trades into a verified fill.
    if (r.T != null && number(r.T) !== number(r.t) + minutes * 60_000) return null;
    const count = r.n == null ? null : number(r.n);
    if (count != null && (!Number.isSafeInteger(count) || count < 0)) return null;
    if (count === 0 && r.v != null && number(r.v) !== 0) return null;
    return trade(r, [r.t, r.o, r.h, r.l, r.c, count === 0 ? 0 : r.v]);
  };
  if (exchange === 'pacifica') {
    return {
      url: makeUrl('https://api.pacifica.fi/api/v1/kline', {
        symbol: contract,
        interval: minutes + 'm',
        start_time: from,
        end_time: until - 1,
      }),
      extract: (data) => data?.success === true && data.data,
      unpack: (r) => (r.s === contract && r.i === minutes + 'm' ? unpack(r) : null),
    };
  }
  if (exchange === 'bulk') {
    return {
      url: makeUrl('https://mainnet-api1.bulk.trade/api/v1/klines', {
        symbol: contract,
        interval: minutes + 'm',
        startTime: from,
        endTime: until - 1,
        limit: limit ?? COUNT,
      }),
      extract: (data) => data,
      unpack: (r) => {
        if (Array.isArray(r)) return r.slice(0, 6);
        if ([r.s, r.symbol].some(s => s != null && s !== contract) ||
            [r.i, r.interval].some(i => i != null && i !== minutes + 'm')) return null;
        return unpack(r);
      },
    };
  }
  throw new Error(
    (Object.hasOwn(VENUES, exchange) ? VENUES[exchange] : tr('対象取引所', 'Selected exchange')) + tr(' の先物足は未接続です。', ' perp candles are not supported.')
  );
}

// Twelve completed 5m candles plus the preceding close for the hourly change.
// This read never needs a spot pool, account identifier or user-supplied URL.
export async function loadRecentPerp(venue, symbol, { now, fetcher = publicMarketFetch }) {
  if (!Object.hasOwn(VENUES, venue) || !isOrderAsset(symbol)) return null;
  const until = Math.floor(now / INTERVAL) * INTERVAL;
  const from = until - 13 * INTERVAL;
  const contract = venue === 'bulk' ? symbol + '-USD' : symbol;
  const spec = perpRequest(venue, from, until, contract, 5, 13);
  const source = VENUES[venue];
  const { rows } = await getRows(spec.url, source, fetcher, spec.extract);
  return normalize(rows, spec.unpack, from, until, until, { trade: tradeSources.has(source) });
}

// Resolve once per read, then pin that pool for every baseline page. Search
// and OHLCV both use the caller's transport, including worker receipt replay.
async function resolveSpot(symbol, fetcher, signal) {
  if (!isOrderAsset(symbol)) throw Error(tr('銘柄を確認してください。', 'Check the market symbol.'));
  if (reviewMarkets[symbol]) return reviewMarkets[symbol];
  const { rows } = await getRows(spotSearchUrl(symbol), 'GeckoTerminal', fetcher, payload => [payload], signal);
  const spec = discoveredSpotSeries(symbol, rows[0]);
  if (!spec) throw Error(tr('現物プールの銘柄を一意に照合できません。', 'Could not uniquely identify the spot token.'));
  return spec;
}

function spotRequest(spec, provider, from, until, now, limit, minutes = 5) {
  const { symbol } = spec;
  if (provider === 'local') {
    return {
      url: makeUrl('http://127.0.0.1:8787/v1/markets/' + spec.market + '/bars', {
        quote: 'USD',
        intervalMs: INTERVAL,
        from,
        to: until,
        knownThrough: now,
      }),
      source: tr('ローカル市場API', 'Local market API'),
      extract: (p) => {
        if (p?.freshness === 'stale')
          throw new Error(tr('ローカル市場APIの現物足は期限切れです。再取得してください。', 'Local spot candles have expired. Refresh the data.'));
        return (
          p?.market === spec.market &&
          (p.seriesId == null || p.seriesId === spec.market + ':spot:usd:5m') &&
          p.priceKind === 'spot' &&
          p.quote === 'USD' &&
          p.intervalMs === INTERVAL &&
          p.freshness === 'fresh' &&
          p.data
        );
      },
      unpack: (r) =>
        r.closed === true && r.endAt === r.startAt + INTERVAL && r.availableAt != null
          ? [
              r.startAt,
              r.open,
              r.high,
              r.low,
              r.close,
              r.volume,
              r.availableAt,
              r.availabilityBasis,
              r.revision,
            ]
          : null,
    };
  }
  if (provider !== 'public') throw new Error(tr('現物データの取得元を確認してください。', 'Check the spot data source.'));
  if (symbol !== 'SOL') return reviewPoolRequest(symbol, until, limit, minutes, spec);
  return {
    url: makeUrl('https://api.geckoterminal.com/api/v2/networks/solana/pools/' + spec.pool + '/ohlcv/minute', {
      aggregate: minutes,
      before_timestamp: until / 1000 - 1,
      limit,
      currency: 'usd',
      token: spec.token,
    }),
    source: 'CoinGecko',
    extract(p) {
      if (!matchesSpotPair(spec, p?.meta)) return null;
      return p?.data?.attributes?.ohlcv_list;
    },
    unpack: (r) => (Array.isArray(r) ? [number(r[0]) * 1000, ...r.slice(1, 6)] : null),
  };
}

// Three days of entry times plus the 12 preceding bars used by the volume
// median. This read contains only the public pool ID and the window end.
export async function loadSpotWindow(until, { now = Date.now(), fetcher = publicMarketFetch, signal, asset = 'SOL', count = COUNT + 12 } = {}) {
  if (!Number.isSafeInteger(count) || count < 1 || count > COUNT + 12 ||
      !Number.isSafeInteger(until) || until % INTERVAL || until > now || until < count * INTERVAL)
    throw new Error(tr('照合する現物足の期間を確認してください。', 'Check the spot candle period.'));
  const from = until - count * INTERVAL;
  const spotSpec = await resolveSpot(asset, fetcher, signal);
  const spec = spotRequest(spotSpec, 'public', from, until, now, count);
  const { rows } = await getRows(spec.url, spec.source, fetcher, spec.extract, signal);
  return Object.defineProperty(normalize(rows, spec.unpack, from, until, now), 'spotSpec', { value: spotSpec });
}

// The order date stays local. The public API receives a UTC trading day
// for the named contract and the same traded-price series as the dashboard.
export function bulkExitMarket(symbol) {
  if (isOrderAsset(symbol)) return symbol + '-USD';
  return typeof symbol === 'string' && symbol.endsWith('-USD') && isOrderAsset(symbol.slice(0, -4)) ? symbol : null;
}

export function exitContract(venue, symbol, priceBasis = 'trade') {
  if (priceBasis === 'oracle') return ['jupiter', 'gmtrade'].includes(venue) && isOrderAsset(symbol) ? symbol : null;
  if (priceBasis !== 'trade') return null;
  if (venue === 'bulk') return bulkExitMarket(symbol);
  return ['phoenix', 'pacifica'].includes(venue) && isOrderAsset(symbol) ? symbol : null;
}

export function loadBulkExitDay(symbol, exitTime, options) {
  return loadExitDay('bulk', symbol, exitTime, options);
}

export async function loadExitDay(venue, symbol, exitTime, { now = Date.now(), fetcher = publicMarketFetch, signal, priceBasis } = {}) {
  if (!Number.isSafeInteger(exitTime) || exitTime < 0 || exitTime % INTERVAL || exitTime + INTERVAL > now)
    throw new Error(tr('出口時刻の5分足が確定していません。', 'The 5-minute exit candle has not closed.'));
  const day = 86400000;
  // GMTrade returns one rolling window per token, with no date argument.
  const recent = venue === 'gmtrade';
  const from = recent ? Math.max(0, now - now % INTERVAL - 1000 * INTERVAL) : exitTime - exitTime % day;
  const until = Math.min(recent ? now : from + day, Math.floor(now / INTERVAL) * INTERVAL);
  const contract = exitContract(venue, symbol, priceBasis);
  if (!contract) throw new Error(tr('出口を照合する取引所と契約を特定できません。', 'Cannot identify the exchange or contract for this exit.'));
  const spec = perpRequest(venue, from, until, contract);
  const { rows } = await getRows(spec.url, VENUES[venue], fetcher, spec.extract, signal);
  return normalize(rows, spec.unpack, from, until, now, { exit: true });
}

// Verify a specific venue chart minute and its twelve preceding spot
// candles. The separate five-minute replay continues to use loadMarket.
export async function loadChartMinute(exchange, start, { now = Date.now(), fetcher = publicMarketFetch, symbol = 'SOL' } = {}) {
  const reads = { now, tokens: [] };
  fetcher = captureMarketReads(fetcher, reads);
  const minute = 60000;
  const end = start + minute;
  if (!Number.isSafeInteger(start) || start % minute || start < Date.UTC(2020, 0, 1) || end > now)
    throw new Error(tr('選択した1分足が確定していません。', 'The selected 1-minute candle is still forming.'));
  const from = start - 12 * minute;
  if (!isOrderAsset(symbol)) throw Error(tr('銘柄を確認してください。', 'Check the market symbol.'));
  let spotSpec, spotRequestUrl;
  const perpSpec = perpRequest(exchange, from, end, exchange === 'bulk' ? symbol + '-USD' : symbol, 1);
  async function read(spec, source) {
    const result = await getRows(spec.url, source, fetcher, spec.extract);
    return normalize(result.rows, spec.unpack, from, end, end, { interval: minute });
  }
  let spotError;
  const [spot, perp] = await Promise.all([
    resolveSpot(symbol, fetcher).then(spec => {
      spotSpec = spec;
      const request = spotRequest(spec, 'public', from, end, now, 13, 1);
      spotRequestUrl = request.url.href;
      return read(request, 'GeckoTerminal');
    }).catch(error => { spotError = error.message; return []; }),
    read(perpSpec, VENUES[exchange]),
  ]);
  return { exchange, symbol, intervalMs: minute, spotSpec, spot, perp, retrievedAt: Date.now(),
    ...(reads.tokens.length && { fundamentalsReads: reads }),
    gaps: candleCoverage(spot, perp, from, end, minute), ...(spotError && { spotError }),
    spotUrl: spotRequestUrl, perpUrl: perpSpec.url.href };
}

export async function loadMarket(
  exchange = 'bulk',
  {
    now = Date.now(),
    fetcher = publicMarketFetch,
    spotProvider = 'public',
    clock = Date.now,
    symbol = 'SOL',
    endTime = now,
    allowPerpOnly = !Object.hasOwn(spotSeries, symbol),
    chartMinutes = 5,
    chartOnly = false,
  } = {}
) {
  if (!isOrderAsset(symbol) || !['public', 'local'].includes(spotProvider))
    throw new Error(tr('銘柄と現物データの取得元を確認してください。', 'Check the asset and spot data source.'));
  if (!Number.isSafeInteger(now) || now < COUNT * INTERVAL) throw new Error(tr('取得時刻を確認してください。', 'Check the retrieval time.'));
  if (!Number.isSafeInteger(endTime) || endTime > now || endTime < COUNT * INTERVAL)
    throw new Error(tr('取得期間を確認してください。', 'Check the date range.'));
  if (!Number.isSafeInteger(chartMinutes) || chartMinutes < 1 || chartMinutes > 1440 ||
      (chartMinutes !== 1 && chartMinutes % 5)) throw new Error(tr('選択した時間足を確認してください。', 'Check the timeframe.'));
  // A chart preview needs one interval plus the twelve used for relative
  // volume. Longer baselines are paged separately below, as in the dashboard.
  const barCount = chartOnly ? Math.min(COUNT, Math.ceil(13 * chartMinutes / 5)) : COUNT;
  const reads = { now, chartMinutes, tokens: [] };
  fetcher = captureMarketReads(fetcher, reads);
  const until = Math.floor(endTime / INTERVAL) * INTERVAL;
  const from = until - barCount * INTERVAL;
  // GMTrade returns the latest N candles regardless of the requested end.
  // Keep its full historical reach even when inspecting a single older candle.
  const limit = exchange === 'gmtrade' ? undefined : barCount;
  const contract = exchange === 'bulk' ? symbol + '-USD' : symbol;
  const perpSpec = perpRequest(exchange, from, until, contract, 5, limit);
  let spotSpec, request;
  const spotFor = (start, end, count) => spotRequest(spotSpec, spotProvider, start, end, now, count);
  const source = VENUES[exchange];
  const [spotResult, perpResult] = await Promise.all([
    resolveSpot(symbol, fetcher).then(spec => {
      spotSpec = spec;
      request = spotFor(from, until, barCount);
      return getRows(request.url, request.source, fetcher, request.extract, undefined, clock);
    }).catch((error) => {
      if (!allowPerpOnly) throw error;
      return { rows: [], error: error.message };
    }),
    getRows(perpSpec.url, source, fetcher, perpSpec.extract, undefined, clock),
  ]);
  const spot = normalize(spotResult.rows, request?.unpack, from, until, now);
  if (spotSpec) Object.defineProperty(spot, 'spotSpec', { value: spotSpec });
  const perp = normalize(perpResult.rows, perpSpec.unpack, from, until, now, { trade: true });
  // A preview can independently verify a longer Pacifica kline even if the
  // requested 5m feed is empty. A replay still requires its component bars.
  const nativePreview = (chartOnly || allowPerpOnly) && exchange === 'pacifica' && chartMinutes > 5 && !perpResult.rows.length;
  if (!perp.length && !nativePreview) throw new Error(source + tr(...marketNotes.empty));
  if (!spot.length && !allowPerpOnly) throw new Error(request.source + tr(...marketNotes.empty));
  const spotTimes = new Set(spot.map((bar) => bar.time));
  const overlaps = perp.some((bar) => spotTimes.has(bar.time));
  if (!allowPerpOnly && !overlaps) throw new Error(tr('現物と先物の足に共通する時刻がありません。', 'Spot and perp candles have no matching timestamps.'));
  // Long chart intervals need more than the replay's three days to compare
  // their spot volume with twelve previous intervals. Each API accepts up to 1000 bars.
  const spotFetchedAt = spotProvider === 'local' ? spotResult.fetchedAt ?? spotResult.receivedAt : spotResult.receivedAt;
  const baselineFrom = until - 13 * chartMinutes * 60_000;
  const earlierSpot = [];
  let spotError = spotResult.error;
  for (let end = from; spot.length && end > baselineFrom;) {
    const start = Math.max(baselineFrom, end - 1000 * INTERVAL);
    const spec = spotFor(start, end, (end - start) / INTERVAL);
    try {
      const { rows } = await getRows(spec.url, spec.source, fetcher, spec.extract);
      earlierSpot.push(...normalize(rows, spec.unpack, start, end, until));
    } catch (error) {
      spotError = error.message;
      break; // The selected OHLC and replay remain available without a volume baseline.
    }
    end = start;
  }
  return {
    exchange,
    symbol,
    mode: 'live',
    ...(reads.tokens.length && { fundamentalsReads: reads }),
    ...(exchange === 'phoenix' ? { usdAssumption: phoenixAssumption() } : {}),
    ...(allowPerpOnly && !overlaps
      ? { historyError: spotResult.error || tr(...planNotes.noOverlap),
          // Only a validated perp series can support a scheduled replay.
          // A native-only chart preview may have no 5-minute bars at all.
          ...(perp.length > 0 && { spotUnavailable: true }) }
      : {}),
    spot,
    spotSpec,
    perp,
    ...(earlierSpot.length ? { earlierSpot } : {}),
    ...(chartOnly && spotError && { spotError }),
    from,
    until,
    fetchedAt: Math.min(perpResult.receivedAt, spotFetchedAt ?? perpResult.receivedAt),
    spotFetchedAt: spotFetchedAt ?? null,
    perpFetchedAt: perpResult.receivedAt,
    spotSource: !spotSpec ? symbol + tr(' 現物プール未特定', ' spot pool unavailable') : spotProvider === 'local'
      ? 'CoinGecko · ' + spotSpec.label + tr(' · ローカル市場API経由', ' · via local market API')
      : symbol === 'SOL' ? spotLabel() : request.source,
    priceBasis: ['gmtrade', 'jupiter'].includes(exchange) ? 'oracle' : 'trade',
    perpSource: perpSpec.source ?? source + tr(...candleLabels.trade).replace('SOL', symbol),
    spotUrl: request?.url.href,
    perpUrl: perpSpec.url.href,
    gaps: candleCoverage(spot, perp, from, until, INTERVAL),
    retrievedAt: Date.now(),
    missingSpot: barCount - spotTimes.size,
    missingPerp: barCount - perp.length,
    availabilityBasis: 'assumed',
  };
}

// A fixed, synthetic month allows the full review flow to run offline. Each
// venue uses the same synthetic market; it is never presented as venue history.
export function demoMarket(exchange = 'bulk', symbol = 'SOL') {
  const scale = replayScale(symbol);
  if (!Object.hasOwn(VENUES, exchange)) throw new Error(tr('デモの取引所を確認してください。', 'Check the demo exchange.'));
  const from = Date.UTC(2026, 10, 8);
  const until = Date.UTC(2026, 11, 8);
  const spot = [],
    perp = [];
  let state = { SOL: 23823, BTC: 91193, ETH: 51787 }[symbol] ??
    [...symbol].reduce((seed, c) => Math.imul(seed ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
  function noise() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  }
  let previousSpot = 143;
  let previousPerp = 143.1;
  for (let time = from, i = 0; time < until; time += INTERVAL, i++) {
    const close =
      143 + 5 * Math.sin(i / 112) + 1.9 * Math.sin(i / 12) + 0.85 * Math.sin(i / 3.9) + noise() * 0.55;
    const perpClose = close + 0.11 + 0.34 * Math.sin(i / 8) + (noise() - 0.5) * 0.35;
    const bar = (open, end, volume) => ({
      time,
      open: open * scale,
      high: (Math.max(open, end) + noise() * 0.25) * scale,
      low: (Math.min(open, end) - noise() * 0.25) * scale,
      close: end * scale,
      volume,
      availableAt: time + INTERVAL,
      availabilityBasis: 'synthetic',
    });
    spot.push(bar(previousSpot, close, 9000 + noise() * 42000));
    perp.push(bar(previousPerp, perpClose, (125 + noise() * 360) / scale));
    previousSpot = close;
    previousPerp = perpClose;
  }
  return {
    exchange,
    symbol,
    mode: 'demo',
    spot,
    perp,
    from,
    until,
    fetchedAt: until,
    spotSource: tr(`合成データ · ${symbol} 現物`, `Synthetic data · ${symbol} spot`),
    perpSource: tr(`合成データ · ${symbol} 無期限先物`, `Synthetic data · ${symbol} perpetual`),
    missingSpot: 0,
    missingPerp: 0,
    availabilityBasis: 'synthetic',
  };
}

const entryPrices = new Map();
export function demoEntryPrice(symbol) {
  if (!entryPrices.has(symbol)) {
    const entry = demoMarket('bulk', symbol).perp.find(bar => bar.availableAt === 1796637900000);
    if (entryPrices.size >= 32) entryPrices.delete(entryPrices.keys().next().value);
    entryPrices.set(symbol, Number(entry.close.toFixed(8)));
  }
  return entryPrices.get(symbol);
}
