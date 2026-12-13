// Fetch only for an authenticated search. SQLite holds request/cost counters,
// never articles or a reusable search result.
import { createHash } from 'node:crypto';
import { articleText, articleTopic, articleURL, parseInstant, compareInstant } from '../extension/fundamentals.js';
import { isMarketSymbol } from '../extension/markets.js';
import { parseUniqueJson } from './explanation-model.js';
import { ApiError } from './market-data.js';

const legacySymbols = ['BTC', 'ETH', 'SOL'];
const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const sha = s => createHash('sha256').update(s).digest('hex');
const instant = n => new Date(n).toISOString();
const positive = n => Number.isSafeInteger(n) && n > 0;
const articleId = id => typeof id === 'string' && /^[1-9]\d{0,29}$/.test(id);
const nonempty = s => typeof s === 'string' && !!s.trim();

export function readFundamentalsLicense(env, scope, at = Date.now()) {
  if (env.FUNDAMENTALS_SEARCH !== '1') return null;
  try {
    const license = parseUniqueJson(env.FUNDAMENTALS_LICENSE);
    const deleted = parseUniqueJson(env.FUNDAMENTALS_DELETIONS ?? '[]');
    const symbols = Object.hasOwn(license, 'symbols') ? license.symbols : legacySymbols;
    if (symbols !== '*' && (!Array.isArray(symbols) || !symbols.length ||
        !symbols.every(isMarketSymbol) || new Set(symbols).size !== symbols.length)) return null;
    const has = (...rights) => rights.every(r => license.rights.includes(r));
    if (!['local', 'invite'].includes(scope) || license.scope !== scope ||
        !nonempty(license.id) || !nonempty(license.holder) ||
        !positive(license.verifiedAt) || !positive(license.expiresAt) ||
        at < license.verifiedAt || at >= license.expiresAt ||
        !Array.isArray(license.rights) || !has('fetch','process','store','display') ||
        !Number.isSafeInteger(license.delayMs) || license.delayMs < 0 ||
        !positive(license.retentionMs) || license.retentionMs < 5 * minute ||
        !positive(license.searchLimit) || !positive(license.requestsPerDay) ||
        !Number.isSafeInteger(license.requestMicros) || license.requestMicros < 0 ||
        !Number.isSafeInteger(license.dailyMicros) || license.dailyMicros < license.requestMicros ||
        !Array.isArray(deleted) || !deleted.every(articleId)) return null;
    const ai = env.FUNDAMENTALS_AI === '1' && has('externalAI','translate','derivatives','retention');
    return { ...license, ai, symbols: symbols === '*' ? '*' : [...symbols].sort(),
      searchLimit: Math.min(12, license.searchLimit), deleted,
      revision: sha(JSON.stringify([license, deleted, ai])) };
  } catch { return null; }
}

export function assertLicensedAsset(license, asset) {
  if (!isMarketSymbol(asset)) throw new ApiError(400, 'invalid_request');
  if (license.symbols !== '*' && !license.symbols.includes(asset)) throw new ApiError(403, 'asset_unlicensed');
}

function inspect(raw, asset, from, through, observed, identifyLanguage) {
  const id = Number.isSafeInteger(raw?.id) ? String(raw.id) : raw?.id;
  const created = parseInstant(raw?.created_at), updated = parseInstant(raw?.updated_at);
  if (!articleId(id) || !created || !updated || compareInstant(created, updated) > 0 ||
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
  if (nonempty(raw.source) && raw.source !== 'benzinga') exclusion = { reason: 'out_of_scope', detail: 'source' };
  const headline = typeof raw.headline === 'string' ? articleText(raw.headline) : '';
  const summary = typeof raw.summary === 'string' ? articleText(raw.summary) : '';
  const url = typeof raw.url === 'string' && articleURL(raw.url);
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

async function readPage(response) {
  if (response.status !== 200 || response.headers.has('content-range')) throw Error();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let data = '', size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 1_048_576) throw Error();
    data += decoder.decode(chunk, { stream: true });
  }
  const page = parseUniqueJson(data + decoder.decode());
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
  const read = (query, ...args) => sql.exec(query, ...args).toArray();
  const license = () => readFundamentalsLicense(env, scope, now());
  const controllers = new Set();
  let stopped = false;

  function reserve(rights) {
    const at = now(), currentDay = Math.floor(at / day);
    transaction(() => {
      const [prior] = read('SELECT * FROM fundamental_search_budget WHERE singleton=1');
      if (prior && (prior.day > currentDay || prior.retry > at)) throw new ApiError(429, 'rate_limited');
      const requests = prior?.day === currentDay ? prior.requests : 0;
      const micros = prior?.day === currentDay ? prior.micros : 0;
      if (requests >= rights.requestsPerDay || rights.requestMicros > rights.dailyMicros - micros)
        throw new ApiError(429, 'rate_limited');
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
    const headers = { 'APCA-API-KEY-ID': env.APCA_API_KEY_ID, 'APCA-API-SECRET-KEY': env.APCA_API_SECRET_KEY };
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
    const rows = new Map();
    try {
      check();
      if (through >= from) {
        const url = new URL('https://data.alpaca.markets/v1beta1/news');
        url.search = new URLSearchParams({ symbols: asset + 'USD', start: instant(from), end: instant(through),
          sort: 'asc', limit: '50', include_content: 'false' });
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
          const { news, next_page_token: token } = await readPage(response);
          check();
          const observed = now();
          for (const raw of news) {
            const row = inspect(raw, asset, from, through, observed, identifyLanguage);
            if (!row || rights.deleted.includes(row.id)) continue;
            const old = rows.get(row.id);
            if (old && old.versionHash !== row.versionHash) throw Error();
            if (!old) rows.set(row.id, row);
          }
          if (token == null) break;
          if (!nonempty(token) || token.length > 2048 || tokens.has(token)) throw Error();
          tokens.add(token);
          url.searchParams.set('page_token', token);
        }
      }
      check();
      const versions = [], exclusions = [];
      for (const row of rows.values()) (row.exclusion ? exclusions : versions).push(row.exclusion || row.version);
      return { version: 1, searchMode: 'on_demand', asset, window: { from, to }, coveredIntervals: [],
        gaps: through < to ? [{ from: Math.max(from, through + 1), to: to + 1, reason: 'delayed' }] : [],
        versions, exclusions, fetchedAt: now() };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, 'partial');
    } finally { controllers.delete(controller); }
  }

  return { search, stop() { stopped = true; for (const controller of controllers) controller.abort(); } };
}
