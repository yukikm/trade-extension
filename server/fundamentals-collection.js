// Only the collector talks to Alpaca. A search reads an already observed history,
// never a current upstream version with a backdated availability timestamp.
import { createHash } from 'node:crypto';
import { articleText, articleTopic, articleURL, parseInstant, compareInstant } from '../extension/fundamentals.js';
import { parseUniqueJson } from './explanation-model.js';
import { ApiError } from './market-data.js';

const assets = ['BTC', 'ETH', 'SOL'];
const minute = 60_000, hour = 60 * minute;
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
    const has = (...rights) => rights.every(r => license.rights.includes(r));
    if (!['local', 'invite'].includes(scope) || license.scope !== scope ||
        !nonempty(license.id) || !nonempty(license.holder) ||
        !positive(license.verifiedAt) || !positive(license.expiresAt) ||
        at < license.verifiedAt || at >= license.expiresAt ||
        !Array.isArray(license.rights) || !has('fetch','process','store','cache','display') ||
        license.deliveryVerified !== true || license.correctionsVerified !== true || license.deletionsVerified !== true ||
        !Number.isSafeInteger(license.delayMs) || license.delayMs < 0 ||
        !positive(license.retentionMs) || license.retentionMs < 5 * minute ||
        !positive(license.deletionMs) || license.deletionMs < minute ||
        !positive(license.searchLimit) || !positive(license.requestsPerDay) || license.requestsPerDay < 7200 ||
        !Number.isSafeInteger(license.requestMicros) || license.requestMicros < 0 ||
        !Number.isSafeInteger(license.dailyMicros) || license.dailyMicros < license.requestMicros * 7200 ||
        !Array.isArray(deleted) || !deleted.every(articleId)) return null;
    const ai = env.FUNDAMENTALS_AI === '1' && has('externalAI','translate','derivatives','retention');
    return { ...license, ai, searchLimit: Math.min(12, license.searchLimit), deleted,
      revision: sha(JSON.stringify([license, deleted, ai])) };
  } catch { return null; }
}

// Hash a fixed tuple of source fields, independent of the normalized model input.
function inspect(raw, through, identifyLanguage) {
  const id = Number.isSafeInteger(raw.id) ? String(raw.id) : raw.id;
  const created = parseInstant(raw.created_at), updated = parseInstant(raw.updated_at);
  if (!articleId(id) || !created || !updated || compareInstant(created, updated) > 0 ||
      compareInstant(updated, parseInstant(instant(through))) > 0 ||
      !Array.isArray(raw.symbols) || !raw.symbols.every(nonempty)) throw Error();
  const symbols = [...new Set(raw.symbols)].sort();
  const tags = assets.filter(a => symbols.includes(a + 'USD'));
  const versionHash = sha(JSON.stringify([id, symbols, raw.created_at, raw.updated_at, raw.source,
    raw.headline, raw.summary, raw.url]));
  // Track changes to an existing ID, but do not require another publisher
  // to supply Benzinga text or a Benzinga URL.
  if (nonempty(raw.source) && raw.source !== 'benzinga') {
    return { id, versionHash, tags, updated, version: { updatedAt: raw.updated_at },
      exclusion: { reason: 'out_of_scope', detail: 'source' } };
  }
  const headline = typeof raw.headline === 'string' ? articleText(raw.headline) : '';
  const summary = typeof raw.summary === 'string' ? articleText(raw.summary) : '';
  const url = typeof raw.url === 'string' && articleURL(raw.url);
  const version = { articleId: id, versionHash, symbols, createdAt: raw.created_at, updatedAt: raw.updated_at,
    source: raw.source, headline, summary, url };
  let exclusion;
  if (!headline || !url || !nonempty(raw.source) || headline !== articleText(headline) || summary !== articleText(summary))
    exclusion = { reason: 'unverified', detail: 'version' };
  else {
    const [language, probability] = identifyLanguage(headline + ' ' + summary)[0];
    if (language !== 'eng' || !(probability >= 0.90)) exclusion = { reason: 'out_of_scope', detail: 'language' };
  }
  const relevant = exclusion ? [] : tags.filter(a => articleTopic(a, version));
  return { id, versionHash, version, updated, tags, relevant, exclusion };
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
  // A terminal short page can omit the optional token. With a full page an
  // absent field is ambiguous, so require an explicit token or null.
  if (!Array.isArray(page.news) || page.news.length > 50 ||
      (page.news.length === 50 && !Object.hasOwn(page, 'next_page_token'))) throw Error();
  return page;
}

async function collect(env, through, fetcher, now, signal, active) {
  const url = new URL('https://data.alpaca.markets/v1beta1/news');
  url.search = new URLSearchParams({ symbols: assets.map(a => a + 'USD').join(','),
    start: instant(through - hour), end: instant(through), sort: 'asc', limit: '50', include_content: 'false' });
  const headers = { 'APCA-API-KEY-ID': env.APCA_API_KEY_ID, 'APCA-API-SECRET-KEY': env.APCA_API_SECRET_KEY };
  if (!Object.values(headers).every(nonempty)) throw Error();
  // Existing, unrelated local API paths must also run without npm packages.
  const { default: identifyLanguage } = await import('lande');
  const tokens = new Set(), rows = new Map();
  for (let page = 0; page < 5; page++) {
    if (!active()) throw Error();
    const response = await fetcher(url.href, { method: 'GET', headers, redirect: 'manual', cache: 'no-store',
      credentials: 'omit', signal });
    if (response.status === 429) {
      const retry = response.headers.get('retry-after') || '';
      const until = /^\d+$/.test(retry) ? now() + Number(retry) * 1000 : Date.parse(retry);
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
      const retryAt = Math.max(now() + minute, Number.isSafeInteger(until) ? until : 0, Number.isSafeInteger(reset) ? reset : 0);
      throw Object.assign(Error(), { retryAt });
    }
    const { news, next_page_token: token } = await readPage(response);
    for (const raw of news) {
      const row = inspect(raw, through, identifyLanguage);
      rows.set(row.versionHash, row);
    }
    if (token == null) return rows.values();
    if (!nonempty(token) || token.length > 2048 || tokens.has(token)) throw Error();
    tokens.add(token);
    url.searchParams.set('page_token', token);
  }
  throw Error();
}

// The reader sees only suitability decisions and approved text. A newly
// disqualified version supersedes its predecessor just like a tag retirement.
function append(sql, row, observed, previous) {
  const { id, versionHash, version, updated, tags } = row;
  const old = previous ? JSON.parse(previous.tags) : [];
  const oldUpdated = previous && parseInstant(previous.updated);
  const ambiguous = previous && (previous.observed === observed || compareInstant(updated, oldUpdated) <= 0);
  const knownAt = instant(observed), records = {};
  for (const asset of new Set([...old, ...tags])) {
    let exclusion;
    if (ambiguous) exclusion = { reason: 'unverified', detail: 'version' };
    else if (!tags.includes(asset)) exclusion = { reason: 'retired' };
    else if (row.exclusion?.detail === 'source') exclusion = row.exclusion;
    else if (old.includes(asset) && !version.summary) exclusion = { reason: 'unverified', detail: 'version' };
    else if (row.exclusion) exclusion = row.exclusion;
    else if (!row.relevant.includes(asset)) exclusion = { reason: 'out_of_scope', detail: 'topic' };
    records[asset] = exclusion ? { articleId: id, knownAt, ...exclusion } :
      { ...version, observedAt: knownAt, versionAvailableAt: knownAt, availabilityBasis: 'observed' };
  }
  sql.exec('INSERT INTO feed_history VALUES (?,?,?,?,?,?)', id, versionHash, observed,
    oldUpdated && compareInstant(updated, oldUpdated) < 0 ? previous.updated : version.updatedAt,
    JSON.stringify(ambiguous ? Object.keys(records) : tags), JSON.stringify(records));
}

// Half-open integer-ms intervals. The instant of a successful observation
// is covered, but a failed round permanently interrupts the bridge between
// the preceding and following observations, even after an overlapping poll.
function coverage(rounds, from, to, upper, deleted) {
  const spans = [], gaps = [], coveredIntervals = [];
  let previous;
  for (const { completed, reason } of rounds) {
    if (completed == null) {
      previous = null;
      continue;
    }
    if (!previous || completed - previous.to + 1 > 90_000) {
      previous = { from: completed };
      spans.push(previous);
    }
    previous.to = completed + 1;
    if (reason === 'clock') previous = null;
  }

  let next = from, i = 0;
  const cover = end => {
    if (next < end) coveredIntervals.push({ from: next, to: end, reason: 'observed' });
    next = end;
  };
  for (const span of spans) {
    const start = Math.max(from, span.from);
    const end = Math.min(to + 1, upper + 1, span.to);
    if (start >= end) continue;
    if (next < start) gaps.push({ from: next, to: start, reason: next === from ? 'unobserved' : 'interrupted' });
    next = start;
    while (i < deleted.length && deleted[i].observed < end) {
      const { observed } = deleted[i++];
      if (observed < next) continue;
      cover(observed);
      gaps.push({ from: observed, to: observed + 1, reason: 'deleted' });
      next++;
    }
    cover(end);
  }
  if (next <= to) gaps.push({ from: next, to: to + 1, reason: 'unobserved' });
  return { coveredIntervals, gaps };
}

export function createFundamentalsCollection({ sql, transaction, env, scope, now = Date.now, fetcher = fetch }) {
  // One active contract per installation. The three symbols are polled atomically,
  // so each successful round (even an empty one) proves the same interval for all.
  sql.exec(`CREATE TABLE IF NOT EXISTS feed_state (contract TEXT, retry INTEGER, last_slot INTEGER)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS feed_rounds (slot INTEGER PRIMARY KEY, started INTEGER, completed INTEGER, reason TEXT)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS feed_history (id TEXT, hash TEXT PRIMARY KEY, observed INTEGER, updated TEXT, tags TEXT, data TEXT)`);
  sql.exec('CREATE INDEX IF NOT EXISTS feed_id ON feed_history(id, observed)');
  sql.exec('CREATE INDEX IF NOT EXISTS feed_times ON feed_history(observed)');
  sql.exec('CREATE TABLE IF NOT EXISTS feed_deleted (observed INTEGER, asset TEXT, PRIMARY KEY (observed,asset))');
  const read = (query, ...args) => sql.exec(query, ...args).toArray();
  const license = () => readFundamentalsLicense(env, scope, now());

  function maintain() {
    const rights = license();
    const contract = rights ? sha(JSON.stringify([scope, rights.id, rights.holder, rights.verifiedAt, rights.delayMs])) : '';
    transaction(() => {
      const [state] = read('SELECT * FROM feed_state');
      if (state?.contract !== contract) {
        sql.exec('DELETE FROM feed_history');
        sql.exec('DELETE FROM feed_rounds');
        sql.exec('DELETE FROM feed_deleted');
        sql.exec('DELETE FROM feed_state');
        sql.exec('INSERT INTO feed_state VALUES (?,?,?)', contract, state?.retry ?? 0, state?.last_slot ?? -1);
      }
      if (!rights) return;
      const cutoff = now() - rights.retentionMs;
      sql.exec('DELETE FROM feed_history WHERE observed < ?', cutoff);
      sql.exec('DELETE FROM feed_rounds WHERE started < ?', cutoff);
      sql.exec('DELETE FROM feed_deleted WHERE observed < ?', cutoff);
      for (const id of rights.deleted) {
        for (const row of read('SELECT observed,data FROM feed_history WHERE id=?', id)) {
          for (const asset of Object.keys(JSON.parse(row.data)))
            sql.exec('INSERT OR IGNORE INTO feed_deleted VALUES (?,?)', row.observed, asset);
        }
        sql.exec('DELETE FROM feed_history WHERE id = ?', id);
      }
    });
    return rights;
  }

  let pending;
  async function poll() {
    const rights = maintain();
    if (!rights || pending) return false;
    const started = now(), slot = Math.floor(started / minute);
    const [latest] = read('SELECT * FROM feed_rounds ORDER BY slot DESC LIMIT 1');
    if (latest && started < (latest.completed ?? latest.started)) {
      sql.exec("UPDATE feed_rounds SET reason='clock' WHERE slot=?", latest.slot);
      return false;
    }
    if (!read('UPDATE feed_state SET last_slot=? WHERE last_slot<? RETURNING last_slot', slot, slot).length) return false;
    sql.exec("INSERT INTO feed_rounds VALUES (?, ?, NULL, 'interrupted')", slot, started);
    if (read('SELECT retry FROM feed_state')[0].retry > started) return false;
    pending = new AbortController();
    // A round belongs to its start day. Do not charge remaining pages to a new day.
    const active = () => !pending.signal.aborted && license()?.revision === rights.revision &&
      Math.floor(started / 86_400_000) === Math.floor(now() / 86_400_000);
    const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(Math.max(1, Math.min(15_000, rights.expiresAt - started)))]);
    try {
      const rows = await collect(env, started - rights.delayMs, fetcher, now, signal, active);
      signal.throwIfAborted();
      const observed = now();
      if (!active() || observed < started || observed - started > 15_000) throw Error();
      transaction(() => {
        for (const row of rows) {
          if (rights.deleted.includes(row.id) || read('SELECT 1 FROM feed_history WHERE hash=?', row.versionHash).length) continue;
          const [previous] = read('SELECT * FROM feed_history WHERE id=? ORDER BY observed DESC, rowid DESC LIMIT 1', row.id);
          append(sql, row, observed, previous);
        }
        sql.exec('UPDATE feed_rounds SET completed=?, reason=NULL WHERE slot=?', observed, slot);
      });
      return true;
    } catch (e) {
      if (e?.retryAt) sql.exec('UPDATE feed_state SET retry=?', e.retryAt);
      sql.exec('UPDATE feed_rounds SET reason=? WHERE slot=?', e?.retryAt ? 'rate_limited' : 'failed', slot);
      return false;
    } finally { pending = null; }
  }

  function search({ asset, bucketEnd: to, hours }) {
    const rights = maintain();
    if (!rights) throw new ApiError(403, 'fundamentals_disabled');
    const fetchedAt = now(), from = to - hours * hour;
    const [last] = read('SELECT * FROM feed_rounds WHERE completed IS NOT NULL ORDER BY slot DESC LIMIT 1');
    const rounds = read('SELECT * FROM feed_rounds WHERE started BETWEEN ? AND ? ORDER BY slot', from - 105_000, to + 90_000);
    const deleted = read('SELECT observed FROM feed_deleted WHERE observed BETWEEN ? AND ? AND asset=? ORDER BY observed',
      from, to, asset);
    const upper = !last || last.completed > fetchedAt ? -Infinity :
      (rights.delayMs ? last.started - rights.delayMs : last.completed);
    const { coveredIntervals, gaps } = coverage(rounds, from, to, upper, deleted);
    const versions = [], exclusions = [];
    const end = Math.min(upper, fetchedAt, to);
    if (end >= from) {
      for (const row of read('SELECT data FROM feed_history WHERE observed BETWEEN ? AND ? ORDER BY observed,rowid', from, end)) {
        const value = JSON.parse(row.data)[asset];
        if (value) (value.reason ? exclusions : versions).push(value);
      }
    }
    return { version: 1, asset, window: { from, to }, coveredIntervals, gaps, versions, exclusions, fetchedAt };
  }

  return { search, poll, maintain, stop: () => pending?.abort() };
}
