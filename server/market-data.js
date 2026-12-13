import { candlePrices, parseCandles } from '../extension/candle-prices.js';
import { timestampDigits } from '../extension/decimal.js';
import { contractVenues } from '../extension/contract-registry.js';
import { derivativeSnapshot } from './derivatives.js';
import { discoveredSpotSeries, knownSpotSeries, matchesSpotPair, publicMarketId,
  spotSearchUrl, spotSeries, validSpotMarket } from '../extension/spot-series.js';

// Each registered pool gets its own bounded cache and revision history.
// Coin-level snapshots and news refer to the underlying asset.
const registryFor = spec => Object.freeze({ ...spec, version: '1', quote: 'USD', volumeUnit: 'USD', intervalMs: 300_000 });
export const registries = new Map(Object.values(knownSpotSeries).map(spec => [spec.market, registryFor(spec)]));
export function publicMarketAllowed(id) {
  if (registries.has(id)) return true;
  if (typeof id !== 'string') return false;
  const [kind, symbol] = id.split(':');
  return kind === 'asset' ? publicMarketId(symbol) === id : kind === 'gt' && validSpotMarket(symbol, id);
}

// The client can name a market, never an upstream URL or coin ID. Re-run
// discovery on the server before using its own upstream credentials.
export function marketDirectory(config) {
  const readers = new Map(), { now = Date.now, fetcher = fetch } = config;
  async function reader(id, previous) {
    let registry = registries.get(id);
    if (!registry) {
      const symbol = id.split(':')[1];
      const result = await fetcher(spotSearchUrl(symbol), { credentials:'omit', redirect:'manual',
        referrerPolicy:'no-referrer', signal:AbortSignal.timeout(6500) });
      if (!result.ok) throw new ApiError(result.status === 429 ? 429 : 503, 'source_unavailable');
      const spec = discoveredSpotSeries(symbol, await result.json());
      if (!spec || (id.startsWith('gt:') ? spec.market !== id : !spec.aggregateCoin))
        throw new ApiError(404, 'unknown_market');
      registry = registryFor({ ...spec, market:id });
    }
    // Discovery expiry refreshes identity, not the already observed history.
    // Resetting the reader for an unchanged pool would backdate a correction
    // to candle close as though it were the initial historical backfill.
    const prior = await previous?.read.catch(() => null);
    // Asset aliases cannot read pool bars. Their news and aggregate price
    // history belong to the coin, even when liquidity chooses another pool.
    const identity = id.startsWith('asset:') ? ['symbol', 'aggregateCoin'] :
      ['symbol', 'network', 'pool', 'token', 'coin', 'counter', 'counterCoin', 'aggregateCoin'];
    if (prior && identity.every(key => prior.registry[key] === registry[key])) return prior;
    return { registry, read:createMarketData(config, registry) };
  }
  return async (id, action, params) => {
    if (!publicMarketAllowed(id) || (action === 'bars' && id.startsWith('asset:')))
      throw new ApiError(404, 'unknown_market');
    validateInput(action, params, now());
    let entry = readers.get(id);
    const previous = entry;
    if (!entry || entry.expires <= now()) {
      // A reader owns observed revisions, not just a disposable response
      // cache. Reserve capacity before discovery and never evict that history.
      if (!entry && readers.size >= 32) throw new ApiError(503, 'market_capacity');
      entry = { expires:registries.has(id) ? Infinity : now() + 300_000, read:reader(id, previous) };
      readers.set(id, entry);
    }
    let read;
    try { read = await entry.read; }
    catch (err) {
      if (readers.get(id) === entry) {
        if (previous && previous !== entry) readers.set(id, previous);
        else readers.delete(id);
      }
      throw failure(err);
    }
    return read.read(action, params);
  };
}
const step = 300_000;
const decimalFormat = new Intl.NumberFormat('en-US', { useGrouping: false, maximumSignificantDigits: 21 });
const dec = (value) => decimalFormat.format(value);
const saneTime = (value) => Number.isSafeInteger(value) && value >= 0;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export class ApiError extends Error {
  constructor(status, code, retryAfter) {
    super(code);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function failure(error) {
  if (error instanceof ApiError) return error;
  return ['AbortError', 'TimeoutError'].includes(error?.name)
    ? new ApiError(504, 'source_timeout')
    : new ApiError(503, 'source_unavailable');
}

// A caller can reach its deadline while waiting on a shared request, or on
// a transport that has not yet responded to cancellation.
async function beforeDeadline(deadline, read) {
  if (!deadline) return read();
  const timeout = () => new ApiError(504, 'source_timeout');
  if (deadline.aborted) throw timeout();
  let expire;
  const limit = new Promise((_, reject) => { expire = () => reject(timeout()); });
  deadline.addEventListener('abort', expire, { once: true });
  try {
    return await Promise.race([read(), limit]);
  } finally {
    deadline.removeEventListener('abort', expire);
  }
}

function assertSource(ok) {
  if (!ok) throw new ApiError(503, 'source_unavailable');
}

// Bounded process-local history. After restart the first backfilled observation
// is explicitly hypothetical, even if it equals a previously seen revision.
function boundedPut(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

class Cache {
  values = new Map();
  pending = new Map();
  constructor(now, observe) {
    this.now = now;
    this.observe = observe;
  }
  async read(route, key, ttl, fetchValue) {
    const saved = this.values.get(key);
    if (saved && this.now() < saved.expiresAt) {
      this.observe?.(route, 'hit');
      return saved;
    }
    if (this.pending.has(key)) {
      this.observe?.(route, 'coalesced');
      return this.pending.get(key);
    }
    this.observe?.(route, 'miss');
    // Install the pending promise before invoking asynchronous upstream work.
    const task = Promise.resolve()
      .then(async () => {
        try {
          const value = await fetchValue();
          const fetchedAt = this.now();
          const record = { value, fetchedAt, expiresAt: fetchedAt + ttl, freshness: 'fresh' };
          boundedPut(this.values, key, record, 80);
          return record;
        } catch (e) {
          const err = failure(e);
          if (saved)
            return { ...saved, freshness: 'stale', failureReason: err.code, retryAfter: err.retryAfter };
          throw err;
        }
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }
}

function validateInput(route, query, now) {
  const keys = {
    snapshot: ['quote'],
    bars: ['quote', 'intervalMs', 'from', 'to', 'knownThrough'],
    materials: ['from', 'to', 'knownThrough'],
  }[route];
  const params = {};
  for (const [key, value] of query) {
    if (route === 'snapshot' && key === 'venue') {
      if (Object.hasOwn(params, key)) throw new ApiError(400, 'invalid_request');
      if (!contractVenues.includes(value)) throw new ApiError(422, 'unsupported_series');
      params.venue = value;
      continue;
    }
    if (!keys.includes(key) || Object.hasOwn(params, key)) throw new ApiError(400, 'invalid_request');
    params[key] = value;
  }
  for (const key of keys) {
    if (params[key] == null) throw new ApiError(400, 'invalid_request');
    if (route === 'bars' && key === 'knownThrough' && params[key] === 'latest') {
      // The extension shares a single revision envelope across subscribers,
      // then filters it to each caller's original numeric cutoff.
      params[key] = null;
    } else if (key === 'quote') {
      if (params[key] !== 'USD') throw new ApiError(422, 'unsupported_series');
    } else {
      if (!/^(0|[1-9]\d{0,15})$/.test(params[key])) throw new ApiError(400, 'invalid_request');
      params[key] = Number(params[key]);
      if (!saneTime(params[key])) throw new ApiError(400, 'invalid_request');
    }
  }
  if (route === 'snapshot') return params;
  const { from, to, knownThrough, intervalMs } = params;
  if (from >= to || knownThrough > now) throw new ApiError(400, 'invalid_request');
  if (route === 'bars') {
    if (intervalMs !== step) throw new ApiError(422, 'unsupported_series');
    if (from % step || to % step || to - from > 1000 * step || to > (Math.floor(now / step) + 1) * step) {
      throw new ApiError(400, 'invalid_request');
    }
  } else if (to > now + 1) throw new ApiError(400, 'invalid_request');
  return params;
}

function timeOf(value) {
  return typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
}

function normalize(row) {
  if (!Array.isArray(row) || row.length !== 6) return null;
  const [, o, h, l, c, v] = row;
  const prices = candlePrices(o, c);
  if (
    !prices ||
    ![h, l].every((n) => Number.isFinite(n) && n > 0) ||
    h < Math.max(o, c) ||
    l > Math.min(o, c) ||
    !Number.isFinite(v) ||
    v < 0
  )
    return null;
  return { open: prices.openExact ?? dec(prices.open), high: dec(h), low: dec(l),
    close: prices.closeExact ?? dec(prices.close), volume: dec(v) };
}

function gap(gaps, from, to, reason) {
  const last = gaps.at(-1);
  if (last?.to === from && last.reason === reason) last.to = to;
  else if (from < to) gaps.push({ from, to, reason });
}

function metadata(result, registry) {
  const { fetchedAt, expiresAt, freshness, failureReason } = result;
  return {
    market: registry.market,
    registryVersion: registry.version,
    source: 'CoinGecko',
    fetchedAt,
    expiresAt,
    freshness,
    ...(failureReason ? { failureReason } : {}),
  };
}

export function createMarketData({
  fetcher = fetch,
  now = Date.now,
  proKey,
  demoKey,
  timeoutMs = 9000,
  observeCache,
} = {}, registry = registries.get(spotSeries.SOL.market)) {
  const series = registry.market + ':spot:usd:5m';
  const cache = new Cache(now, observeCache);
  const history = new Map();
  const articleHistory = new Map();
  const inflightRequests = new Map();
  const upstream = proKey ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
  const headers = proKey ? { 'x-cg-pro-api-key': proKey } : demoKey ? { 'x-cg-demo-api-key': demoKey } : {};
  async function get(path, params, deadline) {
    deadline?.throwIfAborted();
    const url = new URL(upstream + path);
    url.search = new URLSearchParams(params);
    if (inflightRequests.has(url.href)) return inflightRequests.get(url.href);
    const request = beforeDeadline(deadline, async () => {
      const response = await fetcher(url, {
        headers,
        redirect: 'error',
        signal: deadline ?? AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 429)
        throw new ApiError(429, 'rate_limited', response.headers.get('retry-after'));
      if (response.status === 504 || response.status === 408) throw new ApiError(504, 'source_timeout');
      assertSource(response.ok);
      if (path.endsWith('/ohlcv/minute')) return parseCandles(await response.text(), { numbersOnly: true });
      return response.json();
    }).finally(() => inflightRequests.delete(url.href));
    inflightRequests.set(url.href, request);
    return request;
  }

  async function publicJson(url, deadline) {
    deadline.throwIfAborted();
    // CoinGecko credentials only belong to the CoinGecko origin.
    const response = await fetcher(new URL(url), { credentials: 'omit', redirect: 'error',
      signal: deadline });
    if (response.status === 429) throw new ApiError(429, 'rate_limited', response.headers.get('retry-after'));
    assertSource(response.ok);
    return JSON.parse(await response.text(), timestampDigits);
  }

  async function snapshot({ venue }) {
    // Budget the entire lookup, including the spot fetch and shared cache
    // waits, below the dashboard's 18-second request limit.
    const deadline = venue && AbortSignal.timeout(Math.min(timeoutMs, 15_000));
    const cached = (key, ttl, read) => beforeDeadline(deadline, () => cache.read('snapshot', key, ttl, read));
    const res = await cached('coins:' + registry.aggregateCoin + ':usd', 30_000, async () => {
      const rows = await get('/coins/markets', { vs_currency: 'usd', ids: registry.aggregateCoin }, deadline);
      const row = Array.isArray(rows) && rows.find((r) => r?.id === registry.aggregateCoin);
      assertSource(row && saneTime(timeOf(row.last_updated)) && timeOf(row.last_updated) <= now());
      return row;
    });
    const row = res.value;
    const data = [],
      gaps = [];
    for (const [kind, field] of [
      ['spot_price', 'current_price'],
      ['coin_volume_24h', 'total_volume'],
    ]) {
      const value = row[field],
        seriesId = registry.aggregateCoin + ':coin:usd:' + kind;
      if (!Number.isFinite(value) || value < 0 || (kind === 'spot_price' && value === 0)) {
        gaps.push({ seriesId, reason: 'upstream_missing' });
      } else {
        data.push({
          seriesId,
          kind,
          value: dec(value),
          unit: 'USD',
          source: 'CoinGecko /coins/markets',
          observedAt: timeOf(row.last_updated),
          fetchedAt: res.fetchedAt,
          expiresAt: res.expiresAt,
        });
      }
    }
    let derivative;
    if (venue) {
      derivative = await derivativeSnapshot(venue, registry, {
        now, cached, gecko: (path, params) => get(path, params, deadline), publicJson: url => beforeDeadline(deadline, () => publicJson(url, deadline)),
      });
      data.push(...derivative.data);
      gaps.push(...derivative.gaps);
    } else gaps.push({ kind: 'derivatives', reason: 'contract_unmapped' });
    return {
      ...metadata(res, registry),
      ...(venue ? { venue, contract: derivative.contract, exchangeId: derivative.exchangeId,
        ticker: derivative.ticker } : {}),
      priceKind: 'coin_aggregate',
      quote: 'USD',
      coverage: data.length ? 'partial' : 'none',
      data,
      gaps,
    };
  }

  function record(startAt, fields, observedAt) {
    const versions = history.get(startAt) ?? [];
    const old = versions.at(-1);
    const endAt = startAt + step;
    const closed = endAt <= observedAt;
    if (!old || old.closed !== closed || Object.keys(fields).some((k) => old[k] !== fields[k])) {
      // Only initial historical backfill uses the end-of-bar assumption.
      // Once observed, every subsequent change is available at its observation.
      const initialBackfill = !old && closed;
      versions.push({
        startAt,
        endAt,
        closed,
        revision: 'r' + (old ? Number(old.revision.slice(1)) + 1 : 1),
        observedAt,
        availableAt: initialBackfill ? endAt : observedAt,
        availabilityBasis: initialBackfill ? 'assumed' : 'observed',
        ...fields,
      });
      if (versions.length > 16) versions.shift();
      boundedPut(history, startAt, versions, 12_000);
    }
    return [...versions];
  }

  async function barRange(from, to) {
    const data = new Map(),
      issues = new Map();
    let cursor = to;
    let interruption;
    for (let page = 0; cursor > from && page < 12; page++) {
      let rows;
      try {
        const result = await get('/onchain/networks/' + registry.network + '/pools/' + registry.pool + '/ohlcv/minute', {
          aggregate: '5',
          currency: 'usd',
          token: registry.token,
          before_timestamp: String(cursor / 1000 - 1),
          limit: String(Math.min(1000, (cursor - from) / step)),
          include_empty_intervals: 'false',
        });
        assertSource(matchesSpotPair(registry, result?.meta));
        rows = result?.data?.attributes?.ohlcv_list;
        assertSource(Array.isArray(rows));
      } catch (err) {
        if (!data.size) throw err;
        interruption = failure(err).code;
        break;
      }
      if (!rows.length) break;
      // The latest candle can still be forming when its page arrives. A
      // slower request for older pages must not turn it into a closed bar.
      const observedAt = now();
      const fields = new Map();
      let earliest = cursor;
      for (const row of rows) {
        if (!Array.isArray(row) || !saneTime(row[0])) continue;
        const time = row[0] * 1000;
        if (!saneTime(time) || time % step || time >= cursor) continue;
        earliest = Math.min(earliest, time);
        if (time < from) continue;
        const value = normalize(row);
        if (!value) issues.set(time, 'invalid_ohlcv');
        else if (fields.has(time) && JSON.stringify(fields.get(time)) !== JSON.stringify(value))
          issues.set(time, 'conflicting_revision');
        else fields.set(time, value);
      }
      for (const [time, value] of fields) {
        if (!issues.has(time)) data.set(time, record(time, value, observedAt));
      }
      if (earliest >= cursor) break;
      cursor = earliest;
    }
    return { data, issues, interruption };
  }

  async function bars({ from, to, knownThrough }) {
    const res = await cache.read('bars', 'bars:' + from + ':' + to, 60_000, () => barRange(from, to));
    knownThrough ??= now();
    const data = [],
      gaps = [];
    let covered = 0;
    for (let t = from; t < to; t += step) {
      const revisions = res.value.data.get(t);
      const eligible = revisions?.filter((v) => v.availableAt <= knownThrough) ?? [];
      if (eligible.length) {
        covered++;
        data.push(...eligible);
      } else
        gap(
          gaps,
          t,
          t + step,
          revisions
            ? 'version_unavailable'
            : (res.value.issues.get(t) ?? res.value.interruption ?? 'upstream_missing')
        );
    }
    return {
      ...metadata(res, registry),
      seriesId: series,
      priceKind: 'spot',
      quote: 'USD',
      volumeUnit: 'USD',
      intervalMs: step,
      knownThrough,
      assumption: 'backfill-close-v1: initial closed OHLCV assumed available at endAt',
      coverage: !covered ? 'none' : gaps.length ? 'partial' : 'complete',
      data,
      gaps,
      ...(res.value.interruption ? { failureReason: res.value.interruption } : {}),
    };
  }

  function recordHeadline(url, row, publishedAt, revised, observedAt) {
    const state = articleHistory.get(url) ?? { versions: [], lastSeenAt: null, priorContentSeenAt: null };
    const old = state.versions.at(-1);
    const changed = !old || old.title !== row.title || old.source !== row.source_name || old.publishedAt !== publishedAt;
    if (changed) state.priorContentSeenAt = state.lastSeenAt;
    // A publisher date cannot move a headline across a later observation of
    // different content, even when the older version's first observation was earlier.
    const dated = revised !== null && (state.priorContentSeenAt === null || state.priorContentSeenAt < revised);
    const confirmsEarlier = dated && !changed && old.availabilityBasis === 'observed' && revised <= old.versionAvailableAt;
    if (changed || confirmsEarlier || (dated && revised > old.versionAvailableAt)) {
      const version = {
        source: row.source_name, title: row.title, url, publishedAt,
        publisherRevision: revised, observedAt, versionAvailableAt: dated ? revised : observedAt,
        availabilityBasis: dated ? 'publisher_revision' : 'observed',
      };
      // The response can supply a missing revision date later. Replace the
      // observation with that evidence while leaving earlier cached responses intact.
      if (confirmsEarlier) state.versions[state.versions.length - 1] = version;
      else state.versions.push(version);
      if (state.versions.length > 8) state.versions.shift();
    }
    state.lastSeenAt = observedAt;
    boundedPut(articleHistory, url, state, 1600);
    return [...state.versions];
  }

  async function newsRange(from) {
    const articles = new Map();
    const unverifiedHeadlines = new Set();
    let oldest = null,
      boundaryComplete = false, partialReason;
    for (let page = 1; page <= 20; page++) {
      let rows;
      try {
        rows = await get('/news', {
          coin_id: registry.aggregateCoin,
          type: 'news',
          per_page: '20',
          page: String(page),
        });
        assertSource(Array.isArray(rows));
      } catch (err) {
        if (oldest === null) throw err;
        partialReason = failure(err).code;
        break;
      }
      boundaryComplete = rows.length < 20;
      const observedAt = now();
      for (const row of rows) {
        if (
          !object(row) ||
          !Array.isArray(row.related_coin_ids) ||
          !row.related_coin_ids.includes(registry.aggregateCoin) ||
          row.type !== 'news'
        )
          continue;
        const publishedAt = timeOf(row.posted_at);
        if (
          !saneTime(publishedAt) ||
          publishedAt > observedAt ||
          typeof row.title !== 'string' ||
          !row.title.trim() ||
          typeof row.source_name !== 'string' ||
          !row.source_name.trim()
        )
          continue;
        let url;
        try {
          url = new URL(row.url);
        } catch {
          continue;
        }
        if (url.protocol !== 'https:' || url.username || url.password) continue;
        oldest = oldest === null ? publishedAt : Math.min(oldest, publishedAt);
        if (articles.has(url.href)) continue;
        const revised = row.updated_at == null ? null : timeOf(row.updated_at);
        if (revised !== null && (!saneTime(revised) || revised < publishedAt || revised > observedAt)) {
          recordHeadline(url.href, row, publishedAt, null, observedAt);
          unverifiedHeadlines.add(publishedAt);
          continue;
        }
        articles.set(url.href, recordHeadline(url.href, row, publishedAt, revised, observedAt));
      }
      // Subsequent pages can contain more articles at exactly the same instant.
      if (boundaryComplete || (oldest !== null && oldest < from)) break;
      if (page === 20) partialReason = 'page_limit';
    }
    const coveredFrom = oldest === null ? null : oldest + (boundaryComplete ? 0 : 1);
    return { articles: [...articles.values()], unverifiedHeadlines, coveredFrom, partialReason };
  }

  async function materials({ from, to, knownThrough }) {
    const res = await cache.read('materials', 'news:' + registry.aggregateCoin + ':' + from, 60_000, () => newsRange(from));
    const data = res.value.articles
      .map((versions) => versions.findLast((v) => v.versionAvailableAt <= knownThrough))
      .filter((n) => n && from <= n.publishedAt && n.publishedAt < to && n.publishedAt <= knownThrough)
      .sort((a, b) => a.publishedAt - b.publishedAt);
    const gaps = [];
    // The feed advertises latest results, without an archival retention floor.
    // An exhausted or empty feed cannot prove older history has no articles.
    const min = res.value.coveredFrom ?? to;
    gap(gaps, from, Math.min(to, min), res.value.partialReason ?? 'archive_unverified');
    const end = Math.min(to, knownThrough + 1, res.fetchedAt + 1);
    gap(gaps, Math.max(from, end, min), to, 'outside_cutoff');
    // The publication can be in range while its original headline is
    // unavailable. Do not represent an unverified revision as a zero result.
    const unverified = new Set(res.value.unverifiedHeadlines);
    for (const versions of res.value.articles) {
      const first = versions[0];
      if (first.versionAvailableAt > knownThrough) unverified.add(first.publishedAt);
    }
    for (const publishedAt of [...unverified].sort((a, b) => a - b)) {
      if (publishedAt >= from && publishedAt < end)
        gap(gaps, publishedAt, publishedAt + 1, 'headline_version_unavailable');
    }
    gaps.sort((a, b) => a.from - b.from);
    return {
      ...metadata(res, registry),
      knownThrough,
      availableRange: res.value.coveredFrom == null || min > res.fetchedAt ? null : { from: min, to: res.fetchedAt + 1 },
      coverage: !gaps.length ? 'complete' : min >= end && !data.length ? 'none' : 'partial',
      versionCoverage: 'publisher_revision_or_observation',
      data,
      gaps,
    };
  }

  return async (route, query) => {
    const args = validateInput(route, query, now());
    try {
      // A pool can have verified prices without an identified underlying
      // coin. Never send a null coin ID to a coin-level endpoint.
      if (route !== 'bars' && !registry.aggregateCoin) throw new ApiError(404, 'unknown_market');
      if (route === 'snapshot') return await snapshot(args);
      if (route === 'bars') return await bars(args);
      return await materials(args);
    } catch (error) {
      const err = failure(error);
      err.gaps =
        args.from === undefined
          ? [{ kind: 'snapshot', reason: err.code }]
          : [{ from: args.from, to: args.to, reason: err.code }];
      throw err;
    }
  };
}
