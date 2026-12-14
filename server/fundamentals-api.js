// Search and generation share one authorization gate. Each new search
// queries the provider. Its result belongs only to that confirmation operation.
import { createHash, randomBytes } from 'node:crypto';
import { compareInstant, parseInstant, reviewSpan, selectEvidence, validPage } from '../extension/fundamentals.js';
import { ApiError } from './market-data.js';
import { uuid } from './explanation-model.js';
import { assertLicensedAsset, readFundamentalsLicense } from './fundamentals-collection.js';
import { validateSearch, prepareAnalysis, prepareTrendAnalysis, runAnalysis, fundamentalsModel } from './fundamentals-model.js';

const random = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
const invalid = () => new ApiError(400, 'invalid_request');
const unauthorized = () => new ApiError(401, 'unauthorized');
const stale = () => new ApiError(409, 'stale_snapshot');
const limited = () => new ApiError(429, 'rate_limited');
export const unavailable = () => new ApiError(503, 'fundamentals_disabled');
export const fundamentalsRoute = /^\/v2\/fundamentals\/(pair|unpair|search|analyze|trends)$/;

// Perform the same outer checks on both transports. Forward only digests of
// credentials and never pass through cookies, the client IP or other headers.
export function credentials(action, body, authorization) {
  if (!body || Array.isArray(body) || typeof body !== 'object') throw invalid();
  if (action === 'pair') {
    if (Object.keys(body).length !== 1 || typeof body.code !== 'string' || authorization) throw invalid();
    return digest(body.code);
  }
  if (action === 'unpair' && Object.keys(body).length) throw invalid();
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization)?.[1];
  if (!token) throw unauthorized();
  return digest(token);
}

// A valid hash proves which text was previewed, not that all the required
// evidence was included. Replay the same selection against the complete
// licensed snapshot before reserving a slot. Never ask for a fill timestamp.
function compatibleSelection({ asset, market, refs, review }, snapshot) {
  const { start, end } = market;
  // Earlier clients do not opt in to an assessment of later evidence.
  // They select the prior reports at the precise, private execution time.
  const source = review?.kind === 'trade' && snapshot.tradeReview ? { ...snapshot, tradeReview:undefined } : snapshot;
  function matches(time, subMs = '') {
    const selection = selectEvidence({ asset, start, end, time, subMs, review }, source, market);
    return !selection.reason && selection.refs.length === refs.length &&
      selection.refs.every(({ articleId, versionHash }, i) =>
        articleId === refs[i].articleId && versionHash === refs[i].versionHash);
  }
  const span = review ? reviewSpan : 86_400_000;
  const bucketEnd = snapshot.window.to - (review ? span : 0);
  if (end - start !== 300_000 || bucketEnd === end || review?.kind === 'candle') return matches(end);

  // Five-minute bars can describe a position at any T in [E, E+5m).
  // For on-demand searches these boundaries are provider-reported dates,
  // not proof that the current text was observable at that past instant.
  const bucketStart = bucketEnd - 3_600_000;
  const points = new Map();
  let precision = 0;
  function mark({ time, subMs = '' }, after = false) {
    if (time < end || time >= end + 300_000 || time > snapshot.fetchedAt) return;
    precision = Math.max(precision, subMs.length);
    points.set(time + '.' + subMs + (after ? '+' : ''), { time, subMs, after });
  }
  mark({ time: end }, end === bucketStart);
  for (const item of [...snapshot.versions, ...snapshot.exclusions]) {
    const at = parseInstant(item.versionAvailableAt ?? item.knownAt);
    mark(at);
    mark({ ...at, time: at.time + span }, true);
    if (item.updatedAt) {
      const updated = parseInstant(item.updatedAt);
      mark({ ...updated, time: updated.time + span }, true);
    }
  }
  for (const gap of snapshot.gaps) mark({ time: gap.to + span });
  for (const range of snapshot.coveredIntervals) mark({ time: range.from + span });
  // The window includes both endpoints. Test its first instant after an
  // expiry using one more fractional digit than any boundary in this bucket.
  for (const point of [...points.values()].sort(compareInstant)) {
    const { time, subMs, after } = point;
    const tail = after ? subMs.padEnd(precision, '0') + '1' : subMs;
    if ((time === bucketStart && !tail) || (time === snapshot.fetchedAt && tail)) continue;
    if (matches(time, tail)) return true;
  }
  return false;
}

// Local SQLite lives in memory. The public and invitation deployments have
// separate gate objects with their own transactional usage ledgers.
export function createFundamentalsGate({ env, scope, sql, transaction, now = Date.now, invites,
  search, usage, authenticate, pending, modelKey, fetcher, schedule, canAnalyze = () => true }) {
  const rows = (query, ...args) => sql.exec(query, ...args).toArray();
  const first = (...args) => rows(...args)[0];
  const searches = new Map();
  const isPublic = scope === 'public';

  sql.exec(`CREATE TABLE IF NOT EXISTS fundamental_sessions (
    id TEXT PRIMARY KEY, user_id TEXT UNIQUE NOT NULL, origin TEXT NOT NULL,
    code_hash TEXT NOT NULL, revision TEXT NOT NULL, expires INTEGER NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS fundamental_snapshots (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES fundamental_sessions(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL, cursor TEXT, consumed INTEGER NOT NULL DEFAULT 0)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS fundamental_pages (
    snapshot_id TEXT NOT NULL REFERENCES fundamental_snapshots(id) ON DELETE CASCADE,
    page INTEGER NOT NULL, cursor TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id,page))`);
  sql.exec('CREATE TABLE IF NOT EXISTS fundamental_attempts (source TEXT NOT NULL, at_ms INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS fundamental_reads (user_id TEXT NOT NULL, at_ms INTEGER NOT NULL)');
  if (isPublic) {
    sql.exec('CREATE INDEX IF NOT EXISTS read_source ON fundamental_reads(user_id)');
    sql.exec('CREATE INDEX IF NOT EXISTS read_time ON fundamental_reads(at_ms)');
  }

  function revoke(id) {
    sql.exec('DELETE FROM fundamental_sessions WHERE id = ?', id);
    pending.get(id)?.abort();
    for (const controller of searches.get(id) ?? []) controller.abort();
  }
  function clean() {
    const at = now();
    const license = readFundamentalsLicense(env, scope, at);
    let users;
    if (license && !isPublic) {
      try { users = invites(); } catch { /* purge when an invite set becomes unusable */ }
    }
    if (isPublic) {
      // Only materialize expired or invalidated operations. The entire live
      // population need not be loaded into JS on each public request.
      for (const row of rows('SELECT id FROM fundamental_sessions WHERE expires <= ? OR revision <> ?',
        at, license?.revision ?? '')) revoke(row.id);
    } else {
      for (const row of rows('SELECT * FROM fundamental_sessions')) {
        if (row.expires <= at || row.revision !== license?.revision || users?.get(row.code_hash) !== row.user_id)
          revoke(row.id);
      }
    }
    for (const row of rows('DELETE FROM fundamental_snapshots WHERE expires <= ? RETURNING id', at))
      pending.get(row.id)?.abort();
    sql.exec('DELETE FROM fundamental_attempts WHERE at_ms <= ?', at - 60_000);
    sql.exec('DELETE FROM fundamental_reads WHERE at_ms <= ?', at - 60_000);
    return { license, users };
  }
  function access() {
    const { license, users } = clean();
    if (!license || (!isPublic && !users)) throw unavailable();
    return { license, users };
  }

  function pair(id, source, origin) {
    const { license, users } = access();
    if (first('SELECT count(*) n FROM fundamental_attempts WHERE source = ?', source).n >= 8) throw limited();
    const user = users.get(id);
    if (!user) {
      sql.exec('INSERT INTO fundamental_attempts VALUES (?, ?)', source, now());
      throw unauthorized();
    }
    const token = random();
    const expiresAt = Math.min(now() + 3_600_000, license.expiresAt);
    const old = first('SELECT id FROM fundamental_sessions WHERE user_id = ?', user);
    if (old) revoke(old.id);
    sql.exec('INSERT INTO fundamental_sessions VALUES (?,?,?,?,?,?)',
      digest(token), user, origin, id, license.revision, expiresAt);
    return { token, expiresAt };
  }

  function session(id, origin) {
    const row = first('SELECT * FROM fundamental_sessions WHERE id = ? AND origin = ?', id, origin);
    if (!row || row.expires <= now()) throw unauthorized();
    return row;
  }
  // Public operations use an ephemeral bearer as the owner, never a shared
  // network address. The address-derived digest gates access and spending.
  function caller(id, origin, source) {
    const owner = session(id, origin);
    if (isPublic && owner.code_hash !== source) throw unauthorized();
    return owner;
  }
  function snapshot(id, origin) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id)) throw invalid();
    const row = first('SELECT * FROM fundamental_snapshots WHERE id = ?', id);
    if (!row || row.expires <= now() || row.consumed) throw stale();
    return { ...row, owner: session(row.session_id, origin) };
  }

  function modelFor(owner, license) {
    return license.ai && modelKey?.trim() && usage && canAnalyze(owner.user_id) ? fundamentalsModel : null;
  }

  function save(query, result, owner, license) {
    const { version, asset, window, coveredIntervals, gaps, fetchedAt, versions, exclusions, searchMode,
      coinGecko, coinGeckoWeek, coinGeckoAfter, geckoNews, archiveNews, discoveredPool } = result;
    if (result.cursor != null || !Array.isArray(versions) || !Array.isArray(exclusions)) throw stale();
    const meta = { version, asset, window, coveredIntervals, gaps, fetchedAt, ...(query.reviewVersion === 1 && { reviewVersion: 1, reviewDetail: true }),
      ...(discoveredPool !== undefined && { discoveredPool }),
      ...(searchMode !== undefined && { searchMode }), ...(coinGecko !== undefined && { coinGecko }) };
    const snapshotId = random();
    // A deletion can arrive while a provider request is in flight. Recheck
    // before retaining the result for its one confirmation operation.
    const deleted = new Set(license.deleted);
    let expiresAt = Math.min(now() + 300_000, owner.expires, license.expiresAt);
    for (const [records, field] of [[versions, 'observedAt'], [exclusions, 'knownAt']]) {
      for (const record of records) {
        const at = parseInstant(record?.[field]);
        if (!at || deleted.has(record.articleId)) throw stale();
        expiresAt = Math.min(expiresAt,
          (searchMode === 'on_demand' ? fetchedAt : at.time) + license.retentionMs);
      }
    }
    if (!(expiresAt > now())) throw stale();
    const model = modelFor(owner, license);
    const pages = [];
    const count = versions.length + exclusions.length;
    // Separate SQLite rows also avoid the per-row limit for larger histories.
    for (let i = 0; i < count || !i; i += 50) {
      const start = Math.max(0, i - versions.length);
      const end = Math.max(0, i + 50 - versions.length);
      const page = { ...meta, snapshotId, expiresAt, model,
        ...(!i && query.reviewVersion === 1 && query.hours === 25 && { tradeReview:true }),
        ...(!i && coinGeckoAfter && { coinGeckoAfter }),
        ...(!i && coinGeckoWeek && { coinGeckoWeek }), ...(!i && geckoNews !== undefined && { geckoNews }),
        ...(!i && archiveNews !== undefined && { archiveNews }),
        ...(!i && isPublic && query.reviewVersion === 1 && archiveNews?.length && { archiveReview:true }),
        versions: versions.slice(i, i + 50),
        exclusions: exclusions.slice(start, end), cursor: i + 50 < count ? random() : null };
      if (!validPage(query, page, now())) throw stale();
      pages.push(page);
    }
    transaction(() => {
      // No persistent public session is created until a valid search succeeds.
      // It expires with this single snapshot, including after a DO restart.
      if (isPublic) sql.exec('INSERT INTO fundamental_sessions VALUES (?,?,?,?,?,?)',
        owner.id, owner.user_id, owner.origin, owner.code_hash, license.revision, expiresAt);
      sql.exec('INSERT INTO fundamental_snapshots (id,session_id,expires,cursor) VALUES (?,?,?,?)',
        snapshotId, owner.id, expiresAt, pages[0].cursor);
      pages.forEach((page, i) => sql.exec('INSERT INTO fundamental_pages VALUES (?,?,?,?)',
        snapshotId, i, pages[i-1]?.cursor ?? '', JSON.stringify(page)));
    });
    return pages[0];
  }

  function takeSlot(reader, limit) {
    if (first('SELECT count(*) n FROM fundamental_reads WHERE user_id = ?', reader).n >= limit) throw limited();
    sql.exec('INSERT INTO fundamental_reads VALUES (?, ?)', reader, now());
  }

  async function read({ id, origin, input, signal, source }) {
    const { license } = access();
    const owner = isPublic && !input?.snapshotId ?
      { id, user_id: id, origin, code_hash: source, expires: license.expiresAt } : caller(id, origin, source);
    validateSearch(input, now());
    if (input.snapshotId) {
      const row = snapshot(input.snapshotId, origin);
      if (row.session_id !== id || row.cursor !== input.cursor) throw stale();
      const page = JSON.parse(first('SELECT data FROM fundamental_pages WHERE snapshot_id = ? AND cursor = ?',
        row.id, row.cursor).data);
      sql.exec('UPDATE fundamental_snapshots SET cursor = ? WHERE id = ?', page.cursor, row.id);
      return page;
    }
    assertLicensedAsset(license, input.asset);
    if (isPublic && (searches.has(id) || first('SELECT id FROM fundamental_sessions WHERE id = ?', id))) throw stale();
    // Only a new search consumes a slot. Single-use cursors finish that search.
    takeSlot(isPublic ? source : owner.user_id, license.searchLimit);
    const controller = new AbortController(), key = 'fundamentals-search:' + random();
    const controllers = searches.get(id) ?? new Set();
    searches.set(id, controllers);
    controllers.add(controller);
    pending.set(key, controller);
    try {
      const combined = AbortSignal.any([signal, controller.signal]);
      combined.throwIfAborted();
      // The review shows the aggregate independently of AI availability.
      const result = await search(input.reviewVersion !== 1 && license.provider === 'cryptobriefing' && !modelFor(owner, license)
        ? { ...input, skipCoinGecko: true } : input, combined);
      combined.throwIfAborted();
      // Never resurrect access revoked while waiting for the provider.
      const active = access();
      if (isPublic && license.revision !== active.license.revision) throw stale();
      const page = save(input, result, isPublic ? owner : session(id, origin), active.license);
      await schedule(page.expiresAt);
      access();
      session(id, origin);
      if (page.expiresAt <= now()) throw stale();
      return page;
    } catch (error) {
      access();
      if (isPublic) revoke(id);
      else session(id, origin);
      throw error;
    } finally {
      pending.delete(key);
      controllers.delete(controller);
      if (!controllers.size) searches.delete(id);
    }
  }

  async function analyze({ id, origin, input, requestId, signal, source }) {
    if (typeof requestId !== 'string' || !uuid.test(requestId)) throw invalid();
    const authorize = () => isPublic ? { user: caller(id, origin, source).user_id } : authenticate(id, origin);
    function check() {
      const { license } = access();
      // The client keeps articles on AI-only errors. Check the search grant
      // first so a simultaneous revocation also clears the displayed text.
      const row = snapshot(input.snapshotId, origin);
      if (!license.ai || !modelKey?.trim() || !usage) throw new ApiError(403, 'feature_disabled');
      const ai = authorize();
      if (row.owner.user_id !== ai.user) throw new ApiError(403, 'forbidden');
      if (row.cursor) throw stale();
      return { ...row, ai };
    }
    const row = check();
    const pages = rows('SELECT data FROM fundamental_pages WHERE snapshot_id = ? ORDER BY page', row.id)
      .map(page => JSON.parse(page.data));
    if (pages[0]?.model !== fundamentalsModel) throw stale();
    const archive = { ...pages[0], cursor: null,
      versions: pages.flatMap(p => p.versions), exclusions: pages.flatMap(p => p.exclusions) };
    const prepared = await prepareAnalysis(input, archive, now());
    // prepareAnalysis already replays the full deterministic trade selection
    // for both periods. Other requests may have a private cutoff to resolve.
    if (!input.tradeReview && !compatibleSelection(input, archive)) throw stale();
    const { ai, session_id } = check();
    const spender = isPublic ? source : ai.user;
    const controller = new AbortController();
    const abort = AbortSignal.any([signal, controller.signal, ...(ai.signal ? [ai.signal] : [])]);
    abort.throwIfAborted();
    // No awaits between the final checks, the reservation and the upstream call.
    // A budget rejection rolls back consumption. Once sent, this snapshot
    // cannot be used again, even with a fresh request ID or after a timeout.
    const settle = transaction(() => {
      sql.exec('UPDATE fundamental_snapshots SET consumed = 1 WHERE id = ?', row.id);
      return usage.reserve(spender, requestId, 'standard', prepared.ceiling);
    });
    const keys = [id, session_id, row.id];
    for (const key of keys) pending.set(key, controller);
    try {
      const analysis = await runAnalysis({ modelKey, fetcher }, prepared, abort, settle);
      abort.throwIfAborted();
      const { license } = access();
      if (!license.ai || authorize().user !== session(session_id, origin).user_id ||
          now() >= row.expires) throw stale();
      return { analysis, remaining: usage.remaining(spender) };
    } catch (error) {
      // Revoking search access can itself abort the model request. Tell the
      // client to erase the articles even if a transport error arrives first.
      clean();
      if (now() >= row.expires || !first('SELECT 1 FROM fundamental_sessions WHERE id = ?', session_id)) throw stale();
      authorize();
      throw error;
    } finally {
      for (const key of keys) if (pending.get(key) === controller) pending.delete(key);
    }
  }

  // A trend review receives only closed-vocabulary aggregate counts. It has
  // no article text or snapshot IDs, and consumes a single standard slot
  // even when several market windows contributed to the counts.
  async function trends({ id, origin, input, requestId, signal, source }) {
    if (typeof requestId !== 'string' || !uuid.test(requestId)) throw invalid();
    const authorize = () => {
      const { license, users } = access();
      if (!license.ai || !modelKey?.trim() || !usage) throw new ApiError(403, 'feature_disabled');
      const ai = isPublic ? { user:source } : authenticate(id, origin);
      if (!isPublic && ![...users.values()].includes(ai.user)) throw new ApiError(403, 'forbidden');
      return { license, ai };
    };
    const { license, ai } = authorize();
    const prepared = prepareTrendAnalysis(input);
    const controller = new AbortController();
    const abort = AbortSignal.any([signal, controller.signal, ...(ai.signal ? [ai.signal] : [])]);
    abort.throwIfAborted();
    // No prior search is required for a counts-only review. Rate-limit new
    // public operations by connection independently of optional searches.
    const settle = transaction(() => {
      if (isPublic) takeSlot('trends:' + source, license.searchLimit);
      return usage.reserve(ai.user, requestId, 'standard', prepared.ceiling);
    });
    const key = isPublic ? 'trends:' + source : id;
    pending.set(key, controller);
    try {
      const analysis = await runAnalysis({ modelKey, fetcher }, prepared, abort, settle);
      abort.throwIfAborted();
      const current = authorize();
      if (current.license.revision !== license.revision || current.ai.user !== ai.user) throw stale();
      return { analysis, remaining:usage.remaining(ai.user) };
    } finally {
      if (pending.get(key) === controller) pending.delete(key);
    }
  }

  async function handle(request) {
    const { action, id, source, origin } = request;
    if (isPublic && (!/^[a-f0-9]{64}$/.test(source || '') || !/^[a-f0-9]{64}$/.test(id || ''))) throw unauthorized();
    if (isPublic && action === 'quota') {
      access();
      caller(id, origin, source);
      return { remaining: usage.remaining(source) };
    }
    if (!isPublic && action === 'pair') return pair(id, source, origin);
    if (!isPublic && action === 'unpair') {
      session(id, origin);
      revoke(id);
      return { revoked: true };
    }
    if (action === 'search') return read(request);
    if (action === 'analyze') return analyze(request);
    if (action === 'trends') return trends(request);
    throw invalid();
  }
  return { handle, clean };
}
