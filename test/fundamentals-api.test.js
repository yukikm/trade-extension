import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createMarketServer } from '../server/market-api.js';
import { canonicalHash, modelInput } from '../extension/fundamentals.js';

const origin = 'chrome-extension://' + 'a'.repeat(32);
const code = randomBytes(32).toString('base64url');
const ai = randomBytes(32).toString('base64url');
const end = Date.UTC(2026, 0, 2, 12);
const query = { version: 1, asset: 'SOL', bucketEnd: end, hours: 25 };
const market = { start: end - 300000, end, price: '1', volume: null,
  venue: null, pool: 'orca-sol-usdc', basis: 'assumed' };
const t = new Date(end - 600000).toISOString();
const article = { articleId: '11', versionHash: 'a'.repeat(64), source: 'benzinga', symbols: ['SOLUSD'],
  headline: 'Solana adoption', summary: 'A provider adopted Solana for payments.',
  url: 'https://www.benzinga.com/fiction', createdAt: t, updatedAt: t, observedAt: t,
  versionAvailableAt: t, availabilityBasis: 'observed' };
const output = { events: [{ ref: 'F1', channel: 'demand', stage: 'active', uncertainty: 'none',
  effect: 'positive', summary: article.summary }], focus: 'price' };
const success = () => Response.json({ status: 'completed',
  output: [{ type: 'message', status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: JSON.stringify(output) }] }] });

async function start(test, { key = 'test', fetcher = success, versions = [article], exclusions = [],
  license = {}, overrides = {} } = {}) {
  const env = {
    FUNDAMENTALS_PAIRING_CODE: code, FUNDAMENTALS_EXTENSION_ORIGIN: origin,
    FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1',
    FUNDAMENTALS_LICENSE: JSON.stringify({
      scope: 'local', id: 'test', holder: 'test', verifiedAt: 1, expiresAt: Date.UTC(2100,0),
      rights: ['fetch','process','store','cache','display','externalAI','translate','derivatives','retention'],
      deliveryVerified: true, correctionsVerified: true, deletionsVerified: true, delayMs: 0,
      retentionMs: 172800000, deletionMs: 60000, requestsPerDay: 7200,
      requestMicros: 1, dailyMicros: 7200, searchLimit: 12, ...license,
    }),
    ...overrides,
  };
  const clock = { now: end + 5_000 };
  const calls = [], reads = [];
  const server = createMarketServer({
    now: () => clock.now, fundamentalsEnv: env, pairingCode: ai, modelKey: key, explanationsEnabled: true,
    fetcher(...args) { calls.push(args); return fetcher(...args); },
    fundamentalsCollector: {
      search(input) {
        reads.push(input);
        return { version: 1, asset: 'SOL', window: { from: end - 25 * 3600000, to: end },
          versions, exclusions, coveredIntervals: [], gaps: [], fetchedAt: clock.now };
      },
      close() {},
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  test.after(() => { server.closeAllConnections(); server.close(); });
  async function send(path, expected, body, token, { id, method = 'POST', from = origin } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (id) headers['x-request-id'] = id;
    if (from) headers.origin = from;
    if (token) headers.authorization = 'Bearer ' + token;
    const url = 'http://127.0.0.1:' + server.address().port + '/v2/' +
      (path.startsWith('/') ? path.slice(1) : 'fundamentals/' + path);
    const res = await fetch(url, { method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const result = res.status === 204 ? null : await res.json();
    assert.equal(res.status, expected, [method, path, result?.code].join(' '));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return result;
  }
  const pair = async () => (await send('pair', 200, { code })).token;
  const model = async () => (await send('/pair', 200, { code: ai })).token;
  const remaining = async token => (await send('/quota', 200, undefined, token, { method: 'GET' })).remaining.standard;
  const read = token => send('search', 200, query, token);
  const ask = (token, input, status, id = randomUUID()) => send('analyze', status, input, token, { id });
  return { env, calls, reads, clock, send, pair, model, remaining, read, ask };
}

async function analysis({snapshotId}) {
  const item = { ref: 'F1', articleId: article.articleId, versionHash: article.versionHash, relation: 'before' };
  const inputHash = await canonicalHash(modelInput('SOL', 'en', market, [{ ...article, ...item }]));
  return { version: 1, locale: 'en', asset: 'SOL', market, snapshotId, refs: [item], inputHash };
}

test('loopback search checks origin and its own session, supports read-only users and fixed pagination', async t => {
  const exclusions = Array.from({ length: 52 }, (_, i) => ({ articleId: String(i + 100), knownAt: new Date(end).toISOString(),
    reason: 'out_of_scope' }));
  const { send, pair, read, reads, calls, clock } = await start(t, { key: '', exclusions });
  await send('pair', 403, { code }, null, { from: null });
  await send('pair', 403, { code }, null, { from: 'chrome-extension://' + 'b'.repeat(32) });
  await send('pair', 204, undefined, null, { method: 'OPTIONS' });
  await send('pair', 401, { code: ai });
  await send('pair', 400, '{"code":"1","code":"2"}');
  await send('pair', 400, ' '.repeat(4096) + '{}');
  const first = await pair(), token = await pair();
  await send('search', 401, query, first);
  await send('search', 400, { ...query, time: end }, token);
  const page = await read(token);
  assert.equal(page.model, null);
  assert.equal(page.exclusions.length, 49);
  assert.equal(page.expiresAt, clock.now + 300000);
  exclusions.splice(0);
  const next = { version: 1, snapshotId: page.snapshotId, cursor: page.cursor };
  const last = await send('search', 200, next, token);
  assert.equal(last.exclusions.length, 3);
  assert.equal(last.cursor, null);
  assert.deepEqual(reads, [query]);
  await send('search', 409, next, token);
  await send('unpair', 400, { value: true }, token);
  await send('unpair', 200, {}, token);
  await send('search', 401, query, token);
  const fresh = await pair();
  clock.now += 3600000;
  await send('search', 401, query, fresh);
  assert.equal(calls.length, 0);
});

test('analysis validates the two sessions, immutable preview and snapshot before sharing one existing standard slot', async t => {
  const { model, send, pair, read, ask, calls, remaining, env, clock } = await start(t);
  const user = await model(), token = await pair();
  await send('search', 401, query, user);
  const request = await analysis(await read(token));
  await ask(token, request, 401);
  await ask(user, request, 400, 'not-uuid');
  await ask(user, { ...request, wallet: 'private' }, 400);
  await ask(user, { ...request, market: { ...market, price: '-1' } }, 409);
  assert.equal(await remaining(user), 10);
  assert.equal(calls.length, 0);
  const id = randomUUID();
  const result = await ask(user, request, 200, id);
  assert.deepEqual(result.analysis, output);
  assert.equal(result.remaining.standard, 9);
  await ask(user, request, 409);
  const other = await analysis(await read(token));
  await ask(user, other, 409, id);
  await ask(user, other, 200);
  const expired = await analysis(await read(token));
  clock.now += 300000;
  await ask(user, expired, 409);
  const revoked = await analysis(await read(token));
  env.FUNDAMENTALS_DELETIONS = '["11"]';
  await ask(user, revoked, 409);
  assert.equal(calls.length, 2);
  assert.equal(await remaining(user), 8);
});

test('consumed snapshots stay spent on upstream refusal and cancellation, even after re-pairing', async t => {
  const started = Promise.withResolvers();
  let count = 0;
  const { pair, model, read, ask, send, remaining, calls } = await start(t, {
    fetcher(url, { signal }) {
      if (!count++) return new Response('', {status: 429});
      started.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  });
  const user = await model(), token = await pair();
  const first = await analysis(await read(token));
  await ask(user, first, 429);
  await ask(user, first, 409);
  const second = await analysis(await read(token));
  const pending = ask(user, second, 409);
  await Promise.race([pending, started.promise]);
  try {
    await ask(user, second, 409);
    await ask(user, await analysis(await read(token)), 429);
  } finally { await send('unpair', 200, {}, token); }
  assert.equal((await pending).code, 'stale_snapshot');
  await pair();
  await ask(user, second, 409);
  assert.equal(await remaining(user), 8);
  assert.equal(calls.length, 2);
});

test('model timeouts preserve authorized articles but surface a concurrent deletion', async t => {
  let deleted = false;
  const { env, pair, model, read, ask, remaining } = await start(t, {
    fetcher() {
      if (deleted) env.FUNDAMENTALS_DELETIONS = '["11"]';
      throw new DOMException('Timed out', 'TimeoutError');
    },
  });
  const user = await model(), token = await pair();
  assert.equal((await ask(user, await analysis(await read(token)), 504)).code, 'source_timeout');
  deleted = true;
  assert.equal((await ask(user, await analysis(await read(token)), 409)).code, 'stale_snapshot');
  assert.equal(await remaining(user), 8);
});

test('search rate is bound to a user across rotations and disabled rights fail closed', async t => {
  const { env, clock, send, pair, read, reads } = await start(t);
  const a = await pair();
  for (let i = 0; i < 12; i++) await read(a);
  const b = await pair();
  await send('search', 429, query, b);
  clock.now += 60000;
  await read(b);
  env.FUNDAMENTALS_SEARCH = '0';
  await send('search', 503, query, b);
  env.FUNDAMENTALS_SEARCH = '1';
  await send('search', 401, query, b);
  assert.equal(reads.length, 13);
});

test('the search limit applies once per snapshot and each cursor works only once', async t => {
  const exclusions = Array.from({ length: 50 }, (_, i) => ({ articleId: String(i + 100),
    knownAt: new Date(end).toISOString(), reason: 'out_of_scope' }));
  const { send, pair, read, reads } = await start(t, { exclusions, license: { searchLimit: 1 } });
  const token = await pair();
  const { snapshotId, cursor } = await read(token);
  await send('search', 429, query, token);
  const next = { version: 1, snapshotId, cursor };
  const last = await send('search', 200, next, token);
  assert.equal(last.exclusions.length, 1);
  assert.equal(last.cursor, null);
  await send('search', 409, next, token);
  assert.deepEqual(reads, [query]);
});

test('exclusion-only snapshots expire with the oldest exclusion, including later pages', async t => {
  const retentionMs = 3600000;
  const exclusions = Array.from({ length: 51 }, (_, i) => ({ articleId: String(i + 100),
    knownAt: new Date(end).toISOString(), reason: 'out_of_scope' }));
  exclusions[50].knownAt = new Date(end - retentionMs + 6000).toISOString();
  const { send, pair, read, clock } = await start(t, { versions: [], exclusions, license: { retentionMs } });
  const token = await pair();
  const { snapshotId, cursor, expiresAt } = await read(token);
  assert.equal(expiresAt, clock.now + 1000);
  clock.now = expiresAt;
  await send('search', 409, { version: 1, snapshotId, cursor }, token);
});
