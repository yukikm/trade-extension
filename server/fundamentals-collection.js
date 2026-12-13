// Fetch only for an authenticated search. SQLite holds request/cost counters,
// never articles or a reusable search result.
import { createHash } from 'node:crypto';
import { articleText, articleTopic, articleURL, articleUuid, parseInstant, compareInstant } from '../extension/fundamentals.js';
import { isMarketSymbol } from '../extension/markets.js';
import { discoveredSpotSeries, knownSpotSeries, spotSearchUrl } from '../extension/spot-series.js';
import { parseUniqueJson } from './explanation-model.js';
import { ApiError } from './market-data.js';

const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const sha = s => createHash('sha256').update(s).digest('hex');
const instant = n => new Date(n).toISOString();
const positive = n => Number.isSafeInteger(n) && n > 0;
const alpacaId = id => typeof id === 'string' && /^[1-9]\d{0,29}$/.test(id);
const nonempty = s => typeof s === 'string' && !!s.trim();
const coinId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(id);

export function readFundamentalsLicense(env, scope, at = Date.now()) {
  if (env.FUNDAMENTALS_SEARCH !== '1') return null;
  try {
    const license = parseUniqueJson(env.FUNDAMENTALS_LICENSE);
    const deleted = parseUniqueJson(env.FUNDAMENTALS_DELETIONS ?? '[]');
    const provider = license.provider ?? 'alpaca';
    const coinIds = license.coinIds ?? {};
    const symbols = Object.hasOwn(license, 'symbols') ? license.symbols : '*';
    if (symbols !== '*' && (!Array.isArray(symbols) || !symbols.length ||
        !symbols.every(isMarketSymbol) || new Set(symbols).size !== symbols.length)) return null;
    const has = (...rights) => rights.every(r => license.rights.includes(r));
    if (!['local', 'invite', 'public'].includes(scope) || license.scope !== scope ||
        !nonempty(license.id) || !nonempty(license.holder) ||
        !positive(license.verifiedAt) || !positive(license.expiresAt) ||
        at < license.verifiedAt || at >= license.expiresAt ||
        !Array.isArray(license.rights) || !has('fetch','process','store','display') ||
        !Number.isSafeInteger(license.delayMs) || license.delayMs < 0 ||
        !positive(license.retentionMs) || license.retentionMs < 5 * minute ||
        !positive(license.searchLimit) || !positive(license.requestsPerDay) ||
        !Number.isSafeInteger(license.requestMicros) || license.requestMicros < 0 ||
        !Number.isSafeInteger(license.dailyMicros) || license.dailyMicros < license.requestMicros ||
        !Array.isArray(deleted) || !deleted.every(id => alpacaId(id) || articleUuid(id)) ||
        !['alpaca', 'cryptobriefing'].includes(provider)) return null;
    if (provider === 'cryptobriefing' && (!positive(license.historyDays) || license.historyDays > 3650 ||
        typeof coinIds !== 'object' || Array.isArray(coinIds) || !Object.entries(coinIds).every(([symbol, id]) =>
          isMarketSymbol(symbol) && coinId(id) && (!knownSpotSeries[symbol] || id === knownSpotSeries[symbol].aggregateCoin)))) return null;
    const ai = env.FUNDAMENTALS_AI === '1' && has('externalAI','translate','derivatives','retention');
    if (scope === 'public' && (provider !== 'cryptobriefing' || !ai)) return null;
    return { ...license, provider, coinIds, ai, symbols: symbols === '*' ? '*' : [...symbols].sort(),
      searchLimit: Math.min(12, license.searchLimit), deleted,
      revision: sha(JSON.stringify([license, deleted, ai])) };
  } catch { return null; }
}

export function assertLicensedAsset(license, asset) {
  if (!isMarketSymbol(asset)) throw new ApiError(400, 'invalid_request');
  if (license.symbols !== '*' && !license.symbols.includes(asset)) throw new ApiError(403, 'asset_unlicensed');
}

function inspect(raw, asset, source, from, through, observed, identifyLanguage) {
  const id = Number.isSafeInteger(raw?.id) ? String(raw.id) : raw?.id;
  const created = parseInstant(raw?.created_at), updated = parseInstant(raw?.updated_at);
  if (!(source === 'cryptobriefing' ? articleUuid(id) : alpacaId(id)) || !created || !updated || compareInstant(created, updated) > 0 ||
      compareInstant(updated, { time: observed }) > 0 ||
      !Array.isArray(raw.symbols) || !raw.symbols.every(nonempty)) throw Error();
  const symbols = [...new Set(raw.symbols)].sort();
  if (!symbols.includes(asset + 'USD')) return null;
  // The provider can return a later correction for an older publication.
  // Do not backdate that text into the requested interval.
  if (compareInstant(updated, { time: through }) > 0) {
    return compareInstant(created, { time: from }) >= 0 && compareInstant(created, { time: through }) <= 0 ?
      { id, exclusion: { articleId: id, knownAt: raw.created_at, reason: 'unverified', detail: 'version' } } : null;
  }
  if (compareInstant(updated, { time: from }) < 0) return null;
  const versionHash = sha(JSON.stringify([id, symbols, raw.created_at, raw.updated_at, raw.source,
    raw.headline, raw.summary, raw.url]));
  let exclusion;
  if (nonempty(raw.source) && raw.source !== source) exclusion = { reason: 'out_of_scope', detail: 'source' };
  const headline = typeof raw.headline === 'string' ? articleText(raw.headline) : '';
  const summary = typeof raw.summary === 'string' ? articleText(raw.summary) : '';
  const url = typeof raw.url === 'string' && articleURL(raw.url, source);
  const version = { articleId: id, versionHash, symbols, createdAt: raw.created_at, updatedAt: raw.updated_at,
    source: raw.source, headline, summary, url, versionAvailableAt: raw.updated_at,
    observedAt: instant(observed), availabilityBasis: 'reported' };
  if (!exclusion && (!headline || !url || !nonempty(raw.source) ||
      headline !== articleText(headline) || summary !== articleText(summary)))
    exclusion = { reason: 'unverified', detail: 'version' };
  if (!exclusion) {
    const [language, probability] = identifyLanguage(headline + ' ' + summary)[0] ?? [];
    if (language !== 'eng' || !(probability >= 0.90)) exclusion = { reason: 'out_of_scope', detail: 'language' };
    else if (!articleTopic(asset, version)) exclusion = { reason: 'out_of_scope', detail: 'topic' };
  }
  return { id, versionHash, version,
    exclusion: exclusion && { articleId: id, knownAt: raw.updated_at, ...exclusion } };
}

function briefingRow(raw, publicId, asset) {
  if (!raw || raw.source_type !== 'article' || !articleUuid(raw.id) || !Array.isArray(raw.tickers) ||
      !Number.isSafeInteger(raw.timestamp) || !positive(raw.timestamp) || raw.timestamp >= 8.64e12) throw Error();
  // Reject conflicting identities before reducing the tags to ticker strings.
  const matches = raw.tickers.filter(tag => tag?.asset_class === 'crypto' && tag.symbol === asset);
  if (!matches.length || matches.some(tag => tag.public_id !== publicId)) return null;
  const created = instant(raw.timestamp * 1000);
  // A correction replaces the returned text. Never assign the original date
  // to a later version whose correction time is missing or invalid.
  const updated = raw.corrected_at ?? created;
  if (!positive(raw.version) || (raw.version > 1 && raw.corrected_at == null)) throw Error();
  const symbols = raw.tickers.filter(tag => tag?.asset_class === 'crypto' && isMarketSymbol(tag.symbol))
    .map(tag => tag.symbol + 'USD');
  return { id: raw.id, source: 'cryptobriefing', symbols, created_at: created, updated_at: updated,
    headline: raw.headline, summary: raw.short_context, url: raw.source_url };
}

async function readPage(response, limit = 1_048_576) {
  if (response.status !== 200 || response.headers.has('content-range')) throw Error();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let data = '', size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw Error();
    data += decoder.decode(chunk, { stream: true });
  }
  return parseUniqueJson(data + decoder.decode());
}

function coinGeckoAccess(env) {
  const demo = env.COINGECKO_DEMO_API_KEY;
  const pro = nonempty(env.COINGECKO_PRO_API_KEY) ? env.COINGECKO_PRO_API_KEY :
    !nonempty(demo) && env.COINGECKO_API_KEY;
  if (nonempty(pro)) return { host:'pro-api.coingecko.com', headers:{ 'x-cg-pro-api-key': pro } };
  if (nonempty(demo)) return { host:'api.coingecko.com', headers:{ 'x-cg-demo-api-key': demo } };
}

// The public Worker shares outbound addresses with other tenants. Use its
// authenticated CoinGecko endpoint for the same on-chain search as the chart.
async function discoverPool(asset, fetcher, signal, access) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  const search = spotSearchUrl(asset);
  const url = access ? 'https://' + access.host + '/api/v3/onchain/search/pools' + search.search : search.href;
  try {
    const response = await fetcher(url, {
      ...(access && { headers:access.headers }),
      method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'manual',
      cache: 'no-store', signal: deadline,
    });
    if (response.status === 429) throw new ApiError(429, 'rate_limited');
    const payload = await readPage(response);
    deadline.throwIfAborted();
    return discoveredSpotSeries(asset, payload);
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new ApiError(504, 'source_timeout');
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, 'source_unavailable');
  }
}

// Request the same underlying coin used for the news query. The rounded
// bucket covers a possible hour of private selection times, a 24h comparison
// and some slack for the provider's hourly observations.
async function coinGeckoHistory({ env, id, bucketEnd, now, started, fetcher, signal }) {
  const access = coinGeckoAccess(env);
  if (!access) return undefined;
  const { host, headers } = access;
  const from = bucketEnd - 28 * hour;
  const to = Math.min(bucketEnd, now());
  const url = new URL('https://' + host + '/api/v3/coins/' + encodeURIComponent(id) + '/market_chart/range');
  url.search = new URLSearchParams({ vs_currency: 'usd', from: String(from / 1000), to: String(Math.floor(to / 1000)) });
  // A market timeout must still leave time to deliver the articles.
  const timeout = Math.min(5_000, started + 14_000 - now());
  if (timeout <= 0) return null;
  const abort = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const response = await fetcher(url.href, { method: 'GET', headers, redirect: 'manual', cache: 'no-store',
    credentials: 'omit', signal: abort });
  const data = await readPage(response, 32_768);
  abort.throwIfAborted();
  // Never zip by array position. An out-of-order, missing or duplicate
  // observation must not attach a different hour's market cap or volume.
  function series(points, allowZero = false) {
    if (!Array.isArray(points) || !points.length || points.length > 64) throw Error();
    const values = new Map();
    for (const point of points) {
      if (!Array.isArray(point) || point.length !== 2) throw Error();
      const [at, value] = point;
      if (!Number.isSafeInteger(at) || at < from || at > to || values.has(at) ||
          !Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) throw Error();
      values.set(at, value);
    }
    return values;
  }
  const prices = series(data.prices), caps = series(data.market_caps), volumes = series(data.total_volumes, true);
  if (prices.size !== caps.size || prices.size !== volumes.size) throw Error();
  return [...prices].sort(([a], [b]) => a - b).map(([at, priceUsd]) => {
    if (!caps.has(at) || !volumes.has(at)) throw Error();
    return { at, priceUsd, marketCapUsd: caps.get(at), volume24hUsd: volumes.get(at) };
  });
}

function alpacaPage(page) {
  if (!Array.isArray(page.news) || page.news.length > 50 ||
      (page.news.length === 50 && !Object.hasOwn(page, 'next_page_token'))) throw Error();
  return page;
}

export function createFundamentalsCollection({ sql, transaction, env, scope, now = Date.now, fetcher = fetch }) {
  // New table names leave any legacy archive untouched. One row bounds storage
  // and shares the upstream budget across users, assets and contract rotations.
  sql.exec(`CREATE TABLE IF NOT EXISTS fundamental_search_budget (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), day INTEGER NOT NULL,
    requests INTEGER NOT NULL, micros INTEGER NOT NULL, retry INTEGER NOT NULL)`);
  if (scope === 'public') sql.exec(`CREATE TABLE IF NOT EXISTS fundamental_pool_budget (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), day INTEGER NOT NULL, requests INTEGER NOT NULL)`);
  const read = (query, ...args) => sql.exec(query, ...args).toArray();
  const license = () => readFundamentalsLicense(env, scope, now());
  const controllers = new Set();
  let stopped = false;

  function reserve(rights, poolSearch = false) {
    const at = now(), currentDay = Math.floor(at / day);
    transaction(() => {
      const [prior] = read('SELECT * FROM fundamental_search_budget WHERE singleton=1');
      if (prior && (prior.day > currentDay || prior.retry > at)) throw new ApiError(429, 'rate_limited');
      const requests = prior?.day === currentDay ? prior.requests : 0;
      const micros = prior?.day === currentDay ? prior.micros : 0;
      if (requests >= rights.requestsPerDay || rights.requestMicros > rights.dailyMicros - micros)
        throw new ApiError(429, 'rate_limited');
      // Bound even unsuccessful ticker lookups without charging the news
      // page budget for searches that never reach the article provider.
      if (poolSearch) {
        const [pool] = read('SELECT * FROM fundamental_pool_budget WHERE singleton=1');
        const count = pool?.day === currentDay ? pool.requests : 0;
        if (pool?.day > currentDay || count >= rights.requestsPerDay) throw new ApiError(429, 'rate_limited');
        sql.exec('INSERT OR REPLACE INTO fundamental_pool_budget VALUES (1,?,?)', currentDay, count + 1);
        return;
      }
      sql.exec('INSERT OR REPLACE INTO fundamental_search_budget VALUES (1,?,?,?,?)',
        currentDay, requests + 1, micros + rights.requestMicros, prior?.retry ?? 0);
    });
  }

  async function search(input, externalSignal) {
    const { asset, bucketEnd: to, hours } = input;
    const started = now(), from = to - hours * hour;
    const rights = license();
    if (!rights) throw new ApiError(403, 'fundamentals_disabled');
    assertLicensedAsset(rights, asset);
    if (input.version !== 1 || ![25, 48].includes(hours) || !Number.isSafeInteger(to) ||
        to < Date.UTC(2020, 0, 1) || to > Math.ceil(started / hour) * hour ||
        to % (hours === 48 ? day : hour)) throw new ApiError(400, 'invalid_request');
    const briefing = rights.provider === 'cryptobriefing';
    let id = briefing && (knownSpotSeries[asset]?.aggregateCoin ?? rights.coinIds[asset]);
    let discoveredPool;
    const source = briefing ? 'cryptobriefing' : 'benzinga';
    const headers = briefing ? { 'X-API-Key': env.CRYPTOBRIEFING_KEY } :
      { 'APCA-API-KEY-ID': env.APCA_API_KEY_ID, 'APCA-API-SECRET-KEY': env.APCA_API_SECRET_KEY };
    if (!Object.values(headers).every(nonempty)) throw new ApiError(503, 'source_unavailable');
    const controller = new AbortController();
    controllers.add(controller);
    const signal = AbortSignal.any([controller.signal, ...(externalSignal ? [externalSignal] : []),
      AbortSignal.timeout(Math.max(1, Math.min(15_000, rights.expiresAt - started)))]);
    const check = () => {
      signal.throwIfAborted();
      if (stopped || license()?.revision !== rights.revision || now() < started || now() - started > 15_000)
        throw new ApiError(503, 'fundamentals_disabled');
    };
    const through = Math.min(to, started - rights.delayMs);
    const availableFrom = briefing ? Math.max(from, (Math.floor(started / day) - rights.historyDays + 1) * day) : from;
    const rows = new Map();
    try {
      check();
      if (through >= availableFrom) {
        if (briefing && !id) {
          let access;
          if (scope === 'public') {
            access = coinGeckoAccess(env);
            if (!access) throw new ApiError(503, 'source_unavailable');
            reserve(rights, true);
          }
          const spec = await discoverPool(asset, fetcher, signal, access);
          check();
          if (!spec?.aggregateCoin) throw new ApiError(422, 'asset_unresolved');
          id = spec.aggregateCoin;
          discoveredPool = spec.market;
        }
        const publicId = id && 'cg:' + id;
        const url = new URL(briefing ? 'https://api.cryptobriefing.com/news' : 'https://data.alpaca.markets/v1beta1/news');
        const limit = briefing ? 25 : 50;
        url.search = new URLSearchParams(briefing ? {
          public_id: publicId, source: 'articles', from_date: instant(availableFrom).slice(0, 10),
          to_date: instant(through).slice(0, 10), limit: String(limit),
        } : { symbols: asset + 'USD', start: instant(from), end: instant(through),
          sort: 'asc', limit: String(limit), include_content: 'false' });
        const { default: identifyLanguage } = await import('lande');
        const tokens = new Set();
        for (let page = 0; ; page++) {
          check();
          // Never return a truncated page set as a completed search.
          if (page === 5) throw Error();
          reserve(rights);
          const response = await fetcher(url.href, { method: 'GET', headers, redirect: 'manual', cache: 'no-store',
            credentials: 'omit', signal });
          check();
          if (response.status === 429) {
            const retry = response.headers.get('retry-after') || '';
            const until = /^\d+$/.test(retry) ? now() + Number(retry) * 1000 : Date.parse(retry);
            const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
            const retryAt = Math.max(now() + minute, Number.isSafeInteger(until) ? until : 0, Number.isSafeInteger(reset) ? reset : 0);
            sql.exec('UPDATE fundamental_search_budget SET retry=max(retry,?) WHERE singleton=1', retryAt);
            throw new ApiError(429, 'rate_limited');
          }
          if (response.status === 401 || response.status === 403) throw new ApiError(503, 'source_unavailable');
          const payload = await readPage(response);
          let news, token;
          if (briefing) {
            if (!Array.isArray(payload) || payload.length > limit) throw Error();
            token = payload.length === limit ? payload.at(-1)?.id : null;
            if (payload.length === limit && !articleUuid(token)) throw Error();
            news = payload.map(item => briefingRow(item, publicId, asset)).filter(Boolean);
          } else ({ news, next_page_token: token } = alpacaPage(payload));
          check();
          const observed = now();
          for (const raw of news) {
            const row = inspect(raw, asset, source, availableFrom, through, observed, identifyLanguage);
            if (!row || rights.deleted.includes(row.id)) continue;
            const old = rows.get(row.id);
            if (old && old.versionHash !== row.versionHash) throw Error();
            if (!old) rows.set(row.id, row);
          }
          if (token == null) break;
          if (!nonempty(token) || token.length > 2048 || tokens.has(token)) throw Error();
          tokens.add(token);
          url.searchParams.set(briefing ? 'after' : 'page_token', token);
        }
      }
      check();
      const versions = [], exclusions = [];
      for (const row of rows.values()) (row.exclusion ? exclusions : versions).push(row.exclusion || row.version);
      let coinGecko;
      if (briefing && rights.ai && !input.skipCoinGecko && versions.length) {
        coinGecko = await coinGeckoHistory({ env, id, bucketEnd: to, now, started, fetcher, signal }).catch(() => null);
        check();
      }
      const gaps = [];
      if (availableFrom > from) gaps.push({ from, to: Math.min(availableFrom, to + 1), reason: 'archive_limit' });
      if (through < to && availableFrom <= to)
        gaps.push({ from: Math.max(availableFrom, through + 1), to: to + 1, reason: 'delayed' });
      return { version: 1, searchMode: 'on_demand', asset, window: { from, to }, coveredIntervals: [],
        gaps, versions, exclusions, fetchedAt: now(), ...(discoveredPool && { discoveredPool }),
        ...(coinGecko !== undefined && { coinGecko }) };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, 'partial');
    } finally { controllers.delete(controller); }
  }

  return { search, stop() { stopped = true; for (const controller of controllers) controller.abort(); } };
}
