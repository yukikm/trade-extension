import { createFundamentalsGate, credentials, fundamentalsRoute, unavailable } from '../fundamentals-api.js';
export { FundamentalsCollection } from './fundamentals-collection.js';
import { serveCandleNews } from './candle-news.js';
export { CandleNews } from './candle-news.js';
// Public fundamentals never share credentials or a usage ledger with invite-only capabilities.
import { DurableObject } from 'cloudflare:workers';
import { createHash, randomBytes } from 'node:crypto';
import { betaExtensionOrigin } from '../../scripts/beta-identity.js';
import { ApiError } from '../market-data.js';
import { explain, parseUniqueJson, publicComparison, uuid } from '../explanation-model.js';
import { explanationSpec } from '../../extension/explanation-contract.js';
import { createWorkerUsage } from './usage.js';
import { publicFeed, publicFundamentalsEnv, publicGate, publicRoute, publicSource } from './public-fundamentals.js';

const comparisonPath = '/v2/public/explanations';
const comparisonGate = 'public-comparisons-v2';
const routes = new Map([
  ['/v2/pair', 'POST'], ['/v2/quota', 'GET'], ['/v2/explanations', 'POST'], ['/v2/assistance', 'POST'], ['/v2/unpair', 'POST'],
]);
const hash = value => createHash('sha256').update(value).digest('hex');
// workerd may not support redirect: 'error'. Return any 3xx response to the
// shared model validator, which rejects non-2xx without following Location.
const fetchModel = (url, init) => fetch(url, { ...init, redirect: 'manual' });
const invalid = () => new ApiError(400, 'invalid_request');
const unauthorized = () => new ApiError(401, 'unauthorized');
const disabled = () => new ApiError(503, 'explanations_disabled');

function respond(origin, status, body, methods = 'GET, POST, OPTIONS') {
  const headers = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'Origin' });
  if (origin === betaExtensionOrigin) headers.set('access-control-allow-origin', origin);
  if (status === 204) {
    headers.set('access-control-allow-methods', methods);
    headers.set('access-control-allow-headers', 'Content-Type, Authorization, X-Request-Id');
    return new Response(null, { status, headers });
  }
  return Response.json(body, { status, headers });
}

function failure(origin, error) {
  const err = error instanceof ApiError ? error :
    ['TimeoutError', 'AbortError'].includes(error?.name) ? new ApiError(504, 'source_timeout') :
      new ApiError(503, 'source_unavailable');
  return respond(origin, err.status, { code: err.code, lastSuccessAt: null, gaps: [] });
}

// Never buffer an unbounded body, including when Content-Length is missing.
async function readBody(request, allowEmpty = false) {
  if (Number(request.headers.get('content-length')) > 4096 || !request.body) throw invalid();
  const bytes = new Uint8Array(4096);
  let offset = 0;
  for await (const chunk of request.body) {
    if (offset + chunk.length > bytes.length) throw invalid();
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (!offset && allowEmpty) return {};
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') throw invalid();
  try {
    return parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)));
  } catch { throw invalid(); }
}

async function comparisonRequest(request, env, origin) {
  if (origin !== betaExtensionOrigin) throw new ApiError(403, 'forbidden');
  if (request.method === 'OPTIONS') return respond(origin, 204, null, 'POST, OPTIONS');
  if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed');
  if (request.headers.has('authorization') || request.headers.has('content-encoding') ||
      !uuid.test(request.headers.get('x-request-id'))) throw invalid();
  const input = await readBody(request);
  if (!explanationSpec(input)) throw invalid();
  // Keep credentials, client IDs and headers out of the shared generation.
  // Canonical key order also makes identical classifications coalesce.
  const { version, task, locale, scope, basis, facts, limits } = input;
  return env.GATE.getByName(comparisonGate).fetch('https://gate.internal' + comparisonPath, {
    method:'POST', headers:{ origin }, signal:request.signal,
    body:JSON.stringify({ version, task, locale, scope, basis, facts, limits }),
  });
}

async function fundamentalsRequest(request, env, origin, action, path, isPublic) {
  if (origin !== betaExtensionOrigin) throw new ApiError(403, 'forbidden');
  if (request.method === 'OPTIONS') return respond(origin, 204, null, 'POST, OPTIONS');
  if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed');
  if (request.headers.has('content-encoding')) throw invalid();
  const body = action === 'unpair' && !request.body ? {} : await readBody(request, action === 'unpair');
  const headers = new Headers({ origin,
    'x-session-hash': credentials(action, body, request.headers.get('authorization')) });
  if (isPublic) {
    if (action === 'quota' && Object.keys(body).length) throw invalid();
    if (!publicFundamentalsEnv(env).budgetMicros) throw unavailable();
    const address = request.headers.get('cf-connecting-ip');
    if (!address) throw new ApiError(403, 'forbidden');
    headers.set('x-source-hash', publicSource(env, address));
  }
  if (action === 'pair') headers.set('x-source-hash', hash(request.headers.get('cf-connecting-ip') || 'local'));
  const model = action === 'analyze' || action === 'trends';
  if (model) headers.set('x-request-id', request.headers.get('x-request-id') || '');
  return env.GATE.getByName(isPublic ? publicGate : 'beta-v1').fetch('https://gate.internal' + path, {
    method: 'POST', headers, signal: request.signal,
    body: action === 'search' || model ? JSON.stringify(body) : undefined,
  });
}

export default {
  async fetch(request, env) {
    const { pathname, search } = new URL(request.url);
    const origin = request.headers.get('origin');
    try {
      const news = pathname.startsWith('/news/');
      const publicAction = publicRoute.exec(pathname)?.[1];
      const action = publicAction || fundamentalsRoute.exec(pathname)?.[1];
      if (!news && !action && pathname !== comparisonPath && !routes.has(pathname)) throw new ApiError(404, 'not_found');
      if (!news && search) throw invalid();
      if (pathname === comparisonPath) return await comparisonRequest(request, env, origin);
      // Extension service workers can omit Origin on authenticated GETs.
      if (origin !== betaExtensionOrigin && !(origin === null && request.method === 'GET' &&
          request.headers.get('sec-fetch-site') !== 'cross-site')) throw new ApiError(403, 'forbidden');
      if (action) return await fundamentalsRequest(request, env, origin, action, pathname, !!publicAction);
      if (news) return await serveCandleNews(request, env, origin, respond);
      if (request.method === 'OPTIONS') return respond(origin, 204);
      if (request.method !== routes.get(pathname)) throw new ApiError(405, 'method_not_allowed');
      if (pathname !== '/v2/pair' && !/^Bearer [A-Za-z0-9_-]{43}$/.test(request.headers.get('authorization')))
        throw unauthorized();
      if (request.headers.has('content-encoding')) throw invalid();
      if (pathname === '/v2/unpair' && request.body) {
        const body = await readBody(request, true);
        if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).length) throw invalid();
      }
      const modelRequest = pathname === '/v2/explanations' || pathname === '/v2/assistance';
      const input = pathname === '/v2/pair' || modelRequest ? await readBody(request) : null;
      // No client headers, IP addresses or cookies are forwarded to the object.
      const headers = new Headers();
      if (origin) headers.set('origin', origin);
      if (pathname === '/v2/pair') {
        if (typeof input?.code !== 'string' || Object.keys(input).length !== 1) throw invalid();
        headers.set('x-invite-hash', hash(input.code));
        headers.set('x-source-hash', hash(Math.floor(Date.now() / 60_000) + ':' +
          (request.headers.get('cf-connecting-ip') || 'local')));
      } else {
        headers.set('x-session-hash', hash(request.headers.get('authorization').slice(7)));
      }
      if (modelRequest) headers.set('x-request-id', request.headers.get('x-request-id') || '');
      // A single object serializes all budget reservations, including across users.
      return await env.GATE.getByName('beta-v1').fetch('https://gate.internal' + pathname, {
        method: request.method, headers, signal: request.signal,
        body: modelRequest ? JSON.stringify(input) : undefined,
      });
    } catch (error) { return failure(origin, error); }
  },
};

// Config contains only random user IDs and SHA-256 digests of high-entropy codes.
// One malformed or duplicated row disables the whole invitation set.
function readInvites(value, allowEmpty = false) {
  try {
    const invites = new Map(), users = new Set();
    const rows = parseUniqueJson(value);
    if (!Array.isArray(rows) || (!allowEmpty && !rows.length)) throw disabled();
    for (const row of rows) {
      if (typeof row?.user !== 'string' || !uuid.test(row.user) || row.user !== row.user.toLowerCase() ||
          typeof row.hash !== 'string' || !/^[a-f0-9]{64}$/.test(row.hash) || Object.keys(row).length !== 2 ||
          users.has(row.user) || invites.has(row.hash)) throw disabled();
      users.add(row.user);
      invites.set(row.hash, row.user);
    }
    return invites;
  } catch { throw disabled(); }
}

export class ExplanationGate extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.id.toString() === env.GATE.idFromName(comparisonGate).toString()) {
      this.comparisons = new Map();
      return;
    }
    this.sql = ctx.storage.sql;
    this.isPublic = ctx.id.toString() === env.GATE.idFromName(publicGate).toString();
    const budgetMicros = this.isPublic ? publicFundamentalsEnv(env).budgetMicros ?? 0 : undefined;
    this.usage = createWorkerUsage({ sql: this.sql, budgetMicros, publicReviews: this.isPublic });
    this.pending = new Map();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, code_hash TEXT NOT NULL, expires INTEGER NOT NULL
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS session_user ON sessions(user_id)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, failures INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS attempt_expiry ON attempts(expires)');
  }

  fundamentalsGate() {
    const aiInvites = () => readInvites(this.env.INVITE_HASHES || '[]', true);
    return this.fundamentals ??= createFundamentalsGate({
      env: this.isPublic ? publicFundamentalsEnv(this.env) : this.env, scope: this.isPublic ? 'public' : 'invite',
      sql: this.sql, modelKey: this.env.OPENAI_API_KEY, fetcher: fetchModel,
      transaction: action => this.ctx.storage.transactionSync(action),
      usage: this.usage, pending: this.pending,
      canAnalyze: user => this.isPublic || [...aiInvites().values()].includes(user),
      authenticate: id => ({ user: this.session(id, readInvites(this.env.INVITE_HASHES)) }),
      search: async (input, signal) => {
        signal?.throwIfAborted();
        const stub = this.env.FUNDAMENTALS.getByName(this.isPublic ? publicFeed : 'feed'), operationId = crypto.randomUUID();
        const cancel = () => { void stub.cancel(operationId).catch(() => {}); };
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          const result = await stub.search(input, operationId);
          if (result.error) throw new ApiError(result.error.status, result.error.code);
          return result.snapshot;
        }
        finally { signal?.removeEventListener('abort', cancel); }
      },
      invites: () => {
        const users = readInvites(this.env.FUNDAMENTALS_INVITE_HASHES);
        for (const code of aiInvites().keys()) if (users.has(code)) throw unavailable();
        const news = parseUniqueJson(this.env.NEWS_INVITE_HASHES || '[]');
        if (Array.isArray(news) && news.some(code => users.has(code))) throw unavailable();
        return users;
      },
      schedule: async expiresAt => {
        const next = await this.ctx.storage.getAlarm();
        if (next === null || next > expiresAt) await this.ctx.storage.setAlarm(expiresAt);
      },
    });
  }

  purgeFundamentals() {
    this.fundamentalsGate().clean();
  }

  async alarm() {
    this.purgeFundamentals();
    const next = this.sql.exec('SELECT min(expires) AS at_ms FROM fundamental_snapshots').one().at_ms;
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  pair(headers, invites) {
    const at = Date.now();
    const key = headers.get('x-source-hash');
    const code = headers.get('x-invite-hash');
    this.sql.exec('DELETE FROM attempts WHERE expires <= ?', at);
    if (this.sql.exec('SELECT failures FROM attempts WHERE id = ?', key).toArray()[0]?.failures >= 8)
      throw new ApiError(429, 'rate_limited');
    const user = invites.get(code);
    if (!user) {
      this.sql.exec(`INSERT INTO attempts VALUES (?, ?, 1)
        ON CONFLICT(id) DO UPDATE SET failures = failures + 1`, key, at + 60_000);
      throw unauthorized();
    }
    this.sql.exec('DELETE FROM sessions WHERE expires <= ?', at);
    this.sql.exec('DELETE FROM sessions WHERE user_id = ? AND code_hash <> ?', user, code);
    if (this.sql.exec('SELECT count(*) AS n FROM sessions WHERE user_id = ?', user).one().n >= 32)
      throw new ApiError(429, 'rate_limited');
    const token = randomBytes(32).toString('base64url');
    const expiresAt = at + 3_600_000;
    this.sql.exec('INSERT INTO sessions VALUES (?, ?, ?, ?)', hash(token), user, code, expiresAt);
    return { token, expiresAt, remaining: this.usage.remaining(user) };
  }

  session(id, invites) {
    const row = this.sql.exec('SELECT * FROM sessions WHERE id = ?', id).toArray()[0];
    if (!row || row.expires <= Date.now() || invites.get(row.code_hash) !== row.user_id) {
      if (row) this.sql.exec('DELETE FROM sessions WHERE id = ?', id);
      throw unauthorized();
    }
    return row.user_id;
  }

  // Concurrent identical category sets share one model call. Keep no
  // completed comparisons, identities, sessions or usage ledger here.
  async compare(request) {
    const modelKey = this.env.OPENAI_API_KEY;
    if (typeof modelKey !== 'string' || !modelKey.trim()) throw disabled();
    const body = await request.text();
    const { signal } = request;
    signal.throwIfAborted();
    const key = hash(body);
    let entry = this.comparisons.get(key);
    if (!entry || entry.controller.signal.aborted) {
      entry = { controller:new AbortController(), users:0 };
      entry.result = publicComparison({ modelKey, fetcher:fetchModel }, JSON.parse(body), entry.controller.signal)
        .finally(() => {
          if (this.comparisons.get(key) === entry) this.comparisons.delete(key);
        });
      this.comparisons.set(key, entry);
    }
    entry.users++;
    const leave = () => {
      entry.users--;
      if (entry.users === 0) entry.controller.abort();
    };
    signal.addEventListener('abort', leave, { once:true });
    try {
      const explanation = await entry.result;
      signal.throwIfAborted();
      return { explanation };
    } finally {
      signal.removeEventListener('abort', leave);
    }
  }

  async handle(request) {
    const path = new URL(request.url).pathname;
    if (this.comparisons) {
      if (path !== comparisonPath) throw new ApiError(404, 'not_found');
      return this.compare(request);
    }
    const id = request.headers.get('x-session-hash');
    const action = (this.isPublic ? publicRoute : fundamentalsRoute).exec(path)?.[1];
    if (this.isPublic && !action) throw new ApiError(404, 'not_found');
    if (action) {
      const { headers, signal } = request;
      const input = request.body ? await request.json() : null;
      return this.fundamentalsGate().handle({ action, id, input, signal,
        source: headers.get('x-source-hash'), origin: headers.get('origin'),
        requestId: headers.get('x-request-id') });
    }
    if (path === '/v2/unpair') {
      // A holder must still be able to revoke their own token during an outage.
      // Never require an active invitation or model key to remove a session.
      const [row] = this.sql.exec('DELETE FROM sessions WHERE id = ? RETURNING expires', id).toArray();
      this.pending.get(id)?.abort();
      if (!row || row.expires <= Date.now()) throw unauthorized();
      return { revoked: true };
    }
    const key = this.env.OPENAI_API_KEY;
    if (typeof key !== 'string' || !key.trim()) throw disabled();
    const invites = readInvites(this.env.INVITE_HASHES);
    if (path === '/v2/pair') return this.pair(request.headers, invites);
    if (path === '/v2/quota') return { remaining: this.usage.remaining(this.session(id, invites)) };
    const assistance = path === '/v2/assistance';
    if (!assistance && path !== '/v2/explanations') throw new ApiError(404, 'not_found');
    const input = await request.json();
    const user = this.session(id, invites);
    const controller = new AbortController();
    // SQL owns concurrency and lease expiry. Register cancellation only after
    // reservation, so a duplicate cannot displace the active controller.
    const usage = { reserve: (...args) => {
      const settle = this.usage.reserve(...args);
      this.pending.set(id, controller);
      return settle;
    } };
    try {
      const explanation = await explain({ modelKey: key, fetcher: fetchModel, assistanceFeatures:this.env.ASSISTANCE_FEATURES }, usage, { user, controller },
        request.headers.get('x-request-id'), input, request.signal, assistance);
      this.session(id, invites);
      return { explanation, remaining: this.usage.remaining(user) };
    } finally {
      if (this.pending.get(id) === controller) this.pending.delete(id);
    }
  }

  async fetch(request) {
    const origin = request.headers.get('origin');
    try { return respond(origin, 200, await this.handle(request)); }
    catch (error) { return failure(origin, error); }
  }
}
