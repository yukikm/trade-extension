// Timestamps identify the UTC start of a five-minute bar. Volume is USD on
// GeckoTerminal and SOL on the perp feeds. Never add the two volumes together.
import { jupiterPerpRequest } from './jupiter-market.js';
import { gmtradeCandleRequest } from './gmtrade-live-market.js';
import { reviewPoolRequest } from './review-markets.js';

const INTERVAL = 300_000;
const COUNT = 864;
const POOL = 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const VENUES = Object.freeze({
  bulk: 'BULK',
  pacifica: 'Pacifica',
  phoenix: 'Phoenix Perp',
  jupiter: 'Jupiter Perps',
  gmtrade: 'GMTrade',
});
const SPOT = 'CoinGecko（GeckoTerminal）· Orca SOL/USDC · USD 換算';
export const PHOENIX_USD_ASSUMPTION = 'Phoenixの決済通貨はUSDCです。1 USDC＝1 USDと仮定した試算です。';

function makeUrl(base, query) {
  const url = new URL(base);
  url.search = new URLSearchParams(query);
  return url;
}

async function getRows(url, source, fetcher, extract, signal) {
  let payload;
  let response;
  try {
    response = await fetcher(url.href, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000),
    });
    if (response.ok) payload = await response.json();
  } catch {
    throw new Error(source + ' の市場データを取得できません。接続を確認して再試行してください。');
  }
  if (!response.ok) {
    const retry = response.status === 429 ? ' 時間を空けて再試行してください。' : '';
    const after = response.headers?.get('Retry-After');
    const delay = after && (/^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now());
    throw Object.assign(new Error(source + ' の市場APIが HTTP ' + response.status + ' を返しました。' + retry), {
      status:response.status, retryAfterMs:Number.isFinite(delay) ? Math.max(0,delay) : null,
    });
  }
  const rows = extract(payload);
  if (!Array.isArray(rows)) throw new Error(source + ' の価格足の形式を確認できません。');
  return { rows, fetchedAt: Number.isSafeInteger(payload?.fetchedAt) ? payload.fetchedAt : null };
}

function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return NaN;
  return Number(value);
}

function normalize(rows, unpack, from, until, knownThrough, interval = INTERVAL) {
  const bars = new Map();
  const conflicts = new Set();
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
    if (!Number.isSafeInteger(availableAt) || availableAt < time + interval || availableAt > knownThrough)
      continue;
    if (!['published', 'observed', 'assumed'].includes(availabilityBasis)) continue;
    const key = time + '/' + availableAt;
    const bar = { time, open, high, low, close, volume, availableAt, availabilityBasis };
    if (typeof revision === 'string') bar.revision = revision;
    // A response with conflicting revisions provides no publication times.
    const prev = bars.get(key);
    if (prev && ['open', 'high', 'low', 'close', 'volume'].some((k) => prev[k] !== bar[k])) {
      conflicts.add(key);
    } else {
      bars.set(key, bar);
    }
  }
  for (const key of conflicts) bars.delete(key);
  return Array.from(bars.values()).sort((a, b) => a.time - b.time || a.availableAt - b.availableAt);
}

function perpRequest(exchange, from, until, bulkSymbol = 'SOL-USD', minutes = 5) {
  if (exchange === 'jupiter') return jupiterPerpRequest(from, until, minutes);
  if (exchange === 'gmtrade') return gmtradeCandleRequest(minutes);
  if (exchange === 'phoenix') {
    return {
      url: makeUrl('https://perp-api.phoenix.trade/v1/candles_v2/SOL', {
        timeframe: minutes + 'm',
        from,
        to: until,
        limit: COUNT,
        includePartial: false,
      }),
      extract: (data) =>
        data?.symbol === 'SOL' &&
        data.timeframe === minutes + 'm' &&
        data.from === from &&
        data.to === until &&
        data.bars,
      unpack: (r) => {
        if (r.isFinal !== true || r.externalSource != null) return null;
        // A candle reporting no fills cannot provide a new traded price.
        if (r.tradeCount === 0 && r.volume != null && number(r.volume) !== 0) return null;
        const volume = r.tradeCount === 0 ? 0 : r.volume;
        return [r.time, r.open, r.high, r.low, r.close, volume];
      },
    };
  }
  const unpack = (r) => [r.t, r.o, r.h, r.l, r.c, r.v];
  if (exchange === 'pacifica') {
    return {
      url: makeUrl('https://api.pacifica.fi/api/v1/kline', {
        symbol: 'SOL',
        interval: minutes + 'm',
        start_time: from,
        end_time: until - 1,
      }),
      extract: (data) => data?.success === true && data.data,
      unpack: (r) => (r.s === 'SOL' && r.i === minutes + 'm' ? unpack(r) : null),
    };
  }
  if (exchange === 'bulk') {
    return {
      url: makeUrl('https://mainnet-api1.bulk.trade/api/v1/klines', {
        symbol: bulkSymbol,
        interval: minutes + 'm',
        startTime: from,
        endTime: until - 1,
        limit: COUNT,
      }),
      extract: (data) => data,
      unpack: (r) => (Array.isArray(r) ? r.slice(0, 6) : unpack(r)),
    };
  }
  throw new Error(
    (Object.hasOwn(VENUES, exchange) ? VENUES[exchange] : '対象取引所') + ' の先物足は未接続です。'
  );
}

function spotRequest(provider, from, until, now, limit = COUNT, minutes = 5) {
  if (provider === 'local') {
    return {
      url: makeUrl('http://127.0.0.1:8787/v1/markets/orca-sol-usdc/bars', {
        quote: 'USD',
        intervalMs: INTERVAL,
        from,
        to: until,
        knownThrough: now,
      }),
      source: 'ローカル市場API',
      extract: (p) => {
        if (p?.freshness === 'stale')
          throw new Error('ローカル市場APIの現物足は期限切れです。再取得してください。');
        return (
          p?.market === 'orca-sol-usdc' &&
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
  if (provider !== 'public') throw new Error('現物データの取得元を確認してください。');
  return {
    url: makeUrl('https://api.geckoterminal.com/api/v2/networks/solana/pools/' + POOL + '/ohlcv/minute', {
      aggregate: minutes,
      before_timestamp: until / 1000 - 1,
      limit,
      currency: 'usd',
      token: SOL_MINT,
    }),
    source: 'CoinGecko',
    extract: (p) => p?.data?.attributes?.ohlcv_list,
    unpack: (r) => (Array.isArray(r) ? [number(r[0]) * 1000, ...r.slice(1, 6)] : null),
  };
}

// Three days of entry times plus the 12 preceding bars used by the volume
// median. This read contains only the public pool ID and the window end.
export async function loadSpotWindow(until, { now = Date.now(), fetcher = globalThis.fetch, signal, asset = 'SOL' } = {}) {
  const count = COUNT + 12;
  if (!Number.isSafeInteger(until) || until % INTERVAL || until > now || until < count * INTERVAL)
    throw new Error('照合する現物足の期間を確認してください。');
  const from = until - count * INTERVAL;
  const spec = asset === 'SOL' ? spotRequest('public', from, until, now, count) : reviewPoolRequest(asset, until, count);
  const { rows } = await getRows(spec.url, spec.source, fetcher, spec.extract, signal);
  return normalize(rows, spec.unpack, from, until, now);
}

// The order date stays local. The public API receives a UTC trading day
// for the named contract and the same traded-price series as the dashboard.
export function bulkExitMarket(symbol) {
  if (symbol === 'SOL') return 'SOL-USD';
  return typeof symbol === 'string' && /^[A-Z0-9]{1,16}-USD$/.test(symbol) ? symbol : null;
}

export function loadBulkExitDay(symbol, exitTime, options) {
  return loadExitDay('bulk', symbol, exitTime, options);
}

export async function loadExitDay(venue, symbol, exitTime, { now = Date.now(), fetcher = globalThis.fetch, signal } = {}) {
  if (!Number.isSafeInteger(exitTime) || exitTime < 0 || exitTime % INTERVAL || exitTime + INTERVAL > now)
    throw new Error('出口時刻の5分足が確定していません。');
  const day = 86400000;
  const from = exitTime - exitTime % day;
  const until = Math.min(from + day, Math.floor(now / INTERVAL) * INTERVAL);
  const contract = venue === 'bulk' ? bulkExitMarket(symbol) : venue === 'phoenix' && symbol === 'SOL' ? 'SOL' : null;
  if (!contract) throw new Error('出口を照合する取引所と契約を特定できません。');
  const spec = perpRequest(venue, from, until, contract);
  const { rows } = await getRows(spec.url, VENUES[venue], fetcher, spec.extract, signal);
  return normalize(rows, spec.unpack, from, until, now);
}

// Verify a specific venue chart minute and its twelve preceding SOL/USDC
// spot candles. The separate five-minute replay continues to use loadMarket.
export async function loadChartMinute(exchange, start, { now = Date.now(), fetcher = globalThis.fetch } = {}) {
  const minute = 60000;
  const end = start + minute;
  if (!Number.isSafeInteger(start) || start % minute || start < Date.UTC(2020, 0, 1) || end > now)
    throw new Error('選択した1分足が確定していません。');
  const from = start - 12 * minute;
  const spotSpec = spotRequest('public', from, end, now, 13, 1);
  const perpSpec = perpRequest(exchange, from, end, 'SOL-USD', 1);
  async function read(spec, source) {
    const result = await getRows(spec.url, source, fetcher, spec.extract);
    return normalize(result.rows, spec.unpack, from, end, end, minute);
  }
  const [spot, perp] = await Promise.all([read(spotSpec, 'GeckoTerminal').catch(() => []), read(perpSpec, VENUES[exchange])]);
  return { exchange, intervalMs: minute, spot, perp, spotUrl: spotSpec.url.href, perpUrl: perpSpec.url.href };
}

export async function loadMarket(
  exchange = 'bulk',
  {
    now = Date.now(),
    fetcher = globalThis.fetch,
    spotProvider = 'public',
    endTime = now,
    allowPerpOnly = false,
    chartMinutes = 5,
  } = {}
) {
  if (!Number.isSafeInteger(now) || now < COUNT * INTERVAL) throw new Error('取得時刻を確認してください。');
  if (!Number.isSafeInteger(endTime) || endTime > now || endTime < COUNT * INTERVAL)
    throw new Error('取得期間を確認してください。');
  if (!Number.isSafeInteger(chartMinutes) || chartMinutes < 1 || chartMinutes > 1440 ||
      (chartMinutes !== 1 && chartMinutes % 5)) throw new Error('選択した時間足を確認してください。');
  const until = Math.floor(endTime / INTERVAL) * INTERVAL;
  const from = until - COUNT * INTERVAL;
  const perpSpec = perpRequest(exchange, from, until);
  const spotSpec = spotRequest(spotProvider, from, until, now);
  const source = VENUES[exchange];
  const [spotResult, perpResult] = await Promise.all([
    getRows(spotSpec.url, spotSpec.source, fetcher, spotSpec.extract).catch((error) => {
      if (!allowPerpOnly) throw error;
      return { rows: [], error: error.message };
    }),
    getRows(perpSpec.url, source, fetcher, perpSpec.extract),
  ]);
  const spot = normalize(spotResult.rows, spotSpec.unpack, from, until, now);
  const perp = normalize(perpResult.rows, perpSpec.unpack, from, until, now);
  if (!perp.length) throw new Error(source + ' に対象期間の確定した5分足がありません。');
  if (!spot.length && !allowPerpOnly) throw new Error(spotSpec.source + ' に対象期間の確定した5分足がありません。');
  const spotTimes = new Set(spot.map((bar) => bar.time));
  const overlaps = perp.some((bar) => spotTimes.has(bar.time));
  if (!allowPerpOnly && !overlaps) throw new Error('現物と先物の足に共通する時刻がありません。');
  // Long chart intervals need more than the replay's three days to compare
  // their spot volume with twelve previous intervals. Each API accepts up to 1000 bars.
  const baselineFrom = until - 13 * chartMinutes * 60_000;
  const earlierSpot = [];
  for (let end = from; spot.length && end > baselineFrom;) {
    const start = Math.max(baselineFrom, end - 1000 * INTERVAL);
    const spec = spotRequest(spotProvider, start, end, until, (end - start) / INTERVAL);
    try {
      const { rows } = await getRows(spec.url, spec.source, fetcher, spec.extract);
      earlierSpot.push(...normalize(rows, spec.unpack, start, end, until));
    } catch {
      break; // The selected OHLC and replay remain available without a volume baseline.
    }
    end = start;
  }
  return {
    exchange,
    symbol: 'SOL',
    mode: 'live',
    ...(exchange === 'phoenix' ? { usdAssumption: PHOENIX_USD_ASSUMPTION } : {}),
    ...(allowPerpOnly && !overlaps
      ? { historyError: spotResult.error || '現物と先物の同時刻の足を取得できません。' }
      : {}),
    spot,
    perp,
    ...(earlierSpot.length ? { earlierSpot } : {}),
    from,
    until,
    fetchedAt: Math.min(now, spotResult.fetchedAt ?? now),
    spotFetchedAt: spotResult.fetchedAt ?? now,
    perpFetchedAt: now,
    spotSource: spotProvider === 'local' ? 'CoinGecko · Orca SOL/USDC · ローカル市場API経由' : SPOT,
    priceBasis: ['gmtrade', 'jupiter'].includes(exchange) ? 'oracle' : 'trade',
    perpSource: perpSpec.source ?? source + ' · SOL 無期限先物約定足',
    spotUrl: spotSpec.url.href,
    perpUrl: perpSpec.url.href,
    missingSpot: COUNT - spotTimes.size,
    missingPerp: COUNT - perp.length,
    availabilityBasis: 'assumed',
  };
}

// A fixed, synthetic month allows the full review flow to run offline. Each
// venue uses the same synthetic market; it is never presented as venue history.
export function demoMarket(exchange = 'bulk') {
  if (!Object.hasOwn(VENUES, exchange)) throw new Error('デモの取引所を確認してください。');
  const from = Date.UTC(2026, 10, 8);
  const until = Date.UTC(2026, 11, 8);
  const spot = [],
    perp = [];
  let state = 23823;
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
      open,
      high: Math.max(open, end) + noise() * 0.25,
      low: Math.min(open, end) - noise() * 0.25,
      close: end,
      volume,
      availableAt: time + INTERVAL,
      availabilityBasis: 'synthetic',
    });
    spot.push(bar(previousSpot, close, 9000 + noise() * 42000));
    perp.push(bar(previousPerp, perpClose, 125 + noise() * 360));
    previousSpot = close;
    previousPerp = perpClose;
  }
  return {
    exchange,
    symbol: 'SOL',
    mode: 'demo',
    spot,
    perp,
    from,
    until,
    fetchedAt: until,
    spotSource: '合成データ · SOL 現物',
    perpSource: '合成データ · SOL 無期限先物',
    missingSpot: 0,
    missingPerp: 0,
    availabilityBasis: 'synthetic',
  };
}
