import { assistanceInput, assistanceSpec, validAssistance } from '../extension/assistance-contract.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, Response as EdgeResponse } from 'miniflare';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { betaExtensionOrigin as origin } from '../scripts/beta-identity.js';
import { canonicalHash, modelInput, validPage } from '../extension/fundamentals.js';
import { exampleRequests, explanationSpec, validExplanation } from '../extension/explanation-contract.js';

const config = JSON.parse(readFileSync(new URL('../server/worker/wrangler.jsonc', import.meta.url)));
const code = randomBytes(32).toString('base64url');
const invite = { user: randomUUID(), hash: createHash('sha256').update(code).digest('hex') };
const { outputFiles } = await build({ entryPoints: ['server/worker/index.js'], write: false, bundle: true,
  format: 'esm', platform: 'neutral', external: ['cloudflare:*', 'node:*'] });

async function start(t, { invites = [invite], persist = false, onCall, news, fundamentals, assistanceFeatures = '', key = 'offline-model' } = {}) {
  let calls = 0;
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text + (fundamentals?.fixture ?? ''), cf: false,
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    durableObjects: { GATE: { className: 'ExplanationGate', useSQLite: true }, NEWS: { className: 'CandleNews', useSQLite: true },
      FUNDAMENTALS: { className: fundamentals?.fixture ? 'TestFeed' : 'FundamentalsCollection', useSQLite: true } },
    resourcePersistencePath: persist || undefined,
    bindings: { ...fundamentals?.env, ASSISTANCE_FEATURES:assistanceFeatures, INVITE_HASHES: JSON.stringify(invites), OPENAI_API_KEY: key, NEWS_INVITE_HASHES: JSON.stringify(news ? [news.digest] : []), NEWS_COINGECKO_DEMO_API_KEY: 'fixture-key' },
    async outboundService(req) {
      calls++;
      if (news) return news.upstream(req);
      if (fundamentals?.upstream && new URL(req.url).origin === 'https://data.alpaca.markets')
        return fundamentals.upstream(req);
      assert.equal(req.url, 'https://api.openai.com/v1/responses');
      assert.equal(req.headers.get('authorization'), 'Bearer offline-model');
      const body = await req.json();
      assert.ok(!JSON.stringify(body).includes(code));
      const input = JSON.parse(body.input);
      if (fundamentals) return fundamentals.complete(input);
      const spec = input.version === 3 ? assistanceSpec(input) : explanationSpec(input);
      const result = { focus: spec.focus[0], evidence: spec.required, caveat: spec.caveat[0],
        next: spec.detail ? spec.next.slice(0, 2) : spec.next[0] };
      if (onCall) await onCall();
      return EdgeResponse.json({ status: 'completed', usage: { input_tokens: 120, output_tokens: 45 },
        output: [{ type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
    },
  }));
  t.after(() => mf.dispose());
  const send = async (path, status, { body, token, id, from = origin, method = path === 'quota' ? 'GET' : 'POST' } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (from) headers.origin = from;
    if (id) headers['x-request-id'] = id;
    if (token) headers.authorization = 'Bearer ' + token;
    const res = await mf.dispatchFetch('https://beta.example.org/v2/' + path, { method, headers,
      body: typeof body === 'string' ? body : JSON.stringify(body) });
    const data = res.status === 204 ? {} : await res.json();
    assert.equal(res.status, status, [method, path, res.status, data.code].join(' '));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('access-control-allow-origin'), from === origin ? origin : null);
    return data;
  };
  return { send, calls: () => calls, pair: () => send('pair', 200, { body: { code } }), stop: () => mf.dispose(),
    dispatch: (...args) => mf.dispatchFetch(...args) };
}

test('Workers runtime accepts only pinned beta callers, bounded unique input and valid invitations', async t => {
  const { send, pair, calls } = await start(t);
  await send('../v1/commentaries', 404);
  await send('pair?test=1', 400);
  await send('pair', 403, { from: null, body: { code } });
  await send('pair', 403, { from: 'chrome-extension://' + 'a'.repeat(32), body: { code } });
  await send('pair', 400, { body: '{"code":"hidden","code":"duplicate"}' });
  await send('pair', 400, { body: { code: 'z'.repeat(4096) } });
  await send('explanations', 204, { method: 'OPTIONS' });
  await send('quota', 401);
  const { token } = await pair();
  await send('quota', 200, { token, from: null });
  await send('explanations', 400, { body: { ...exampleRequests()[0], wallet: 'private' }, id: randomUUID(), token });
  const [size] = exampleRequests();
  await send('explanations', 400, { body: { ...size, facts: size.facts.with(2, 'smaller_mean_positive') },
    id: randomUUID(), token });
  assert.deepEqual((await send('quota', 200, { token })).remaining, { standard: 10, detail: 2 });
  await send('unpair', 400, { token, body: { wallet: 'private' } });
  await send('unpair', 400, { token, body: ' '.repeat(4096) + '{}' });
  await send('unpair', 200, { token });
  await send('unpair', 401, { token });
  await send('quota', 401, { token });
  for (let i = 0; i < 8; i++) await send('pair', 401, { body: { code: 'bad-code' } });
  await send('pair', 429, { body: { code } });
  assert.equal(calls(), 0);
});

test('Durable Object keeps six cases, session and duplicate protection across restarts and rejects rotated invites', async t => {
  const persist = mkdtempSync(join(tmpdir(), 'perp-atlas-worker-'));
  t.after(() => rmSync(persist, { recursive: true, force: true }));
  const a = await start(t, { persist });
  const { token } = await a.pair();
  const examples = exampleRequests();
  const first = randomUUID();
  for (const body of examples) {
    const id = body === examples[0] ? first : randomUUID();
    const result = await a.send('explanations', 200, { body, id, token });
    assert.ok(validExplanation(body, result.explanation));
  }
  assert.equal(a.calls(), 6);
  await a.stop();
  const b = await start(t, { persist });
  assert.deepEqual((await b.send('quota', 200, { token })).remaining, { standard: 5, detail: 1 });
  await b.send('explanations', 409, { token, id: first, body: examples[0] });
  await b.stop();
  const c = await start(t, { persist, invites: [{ ...invite, hash: 'a'.repeat(64) }] });
  await c.send('quota', 401, { token });
  await c.send('pair', 401, { body: { code } });
  assert.equal(b.calls() + c.calls(), 0);
});

test('Worker will not accept malformed invitation sets', async t => {
  const { send } = await start(t, { invites: [invite, invite] });
  await send('pair', 503, { body: { code } });
});

test('Worker refuses connections without a model key and revokes sessions even while disabled', async t => {
  const persist = mkdtempSync(join(tmpdir(), 'perp-atlas-disabled-'));
  t.after(() => rmSync(persist, { recursive: true, force: true }));
  const a = await start(t, { persist });
  const { token } = await a.pair();
  await a.stop();
  const b = await start(t, { persist, key: '' });
  assert.equal((await b.send('pair', 503, { body: { code } })).code, 'explanations_disabled');
  await b.send('quota', 503, { token });
  await b.stop();
  const c = await start(t, { persist, invites: [] });
  await c.send('unpair', 200, { token });
  await c.stop();
  const d = await start(t, { persist });
  await d.send('quota', 401, { token });
  assert.equal(a.calls() + b.calls() + c.calls() + d.calls(), 0);
});

test('Worker blocks overlapping generations across sessions and discards results after revocation', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const { send, pair, calls } = await start(t, { onCall: () => { started.resolve(); return finish.promise; } });
  const a = await pair(), b = await pair();
  const generate = (token, status) => send('explanations', status, { token, id: randomUUID(), body: exampleRequests()[0] });
  const first = generate(a.token, 504);
  await Promise.race([started.promise, first]);
  try {
    await generate(a.token, 429);
    await generate(b.token, 429);
    await send('unpair', 200, { token: a.token });
  } finally { finish.resolve(); }
  await first;
  assert.equal(calls(), 1);
});

test('invited candle news has a separate read capability, cutoff and rate limit', async t => {
  const secret = 'news_' + randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(secret).digest('hex');
  const end = Date.UTC(2026, 0, 2), from = end - 300_000;
  const article = (title, at) => ({ title, url: 'https://publisher.test/' + title, related_coin_ids: ['bitcoin'],
    posted_at: new Date(at).toISOString(), updated_at: new Date(at).toISOString(), type: 'news', source_name: 'Publisher' });
  const { send, pair, calls } = await start(t, { news: { digest, upstream: req => {
    const url = new URL(req.url);
    assert.equal(url.hostname, 'api.coingecko.com'); assert.equal(url.pathname, '/api/v3/news');
    assert.equal(url.searchParams.get('coin_id'), 'bitcoin');
    assert.equal(req.headers.get('x-cg-demo-api-key'), 'fixture-key');
    assert.equal(req.headers.get('authorization'), null);
    return EdgeResponse.json([article('late', end + 1), article('included', end), article('older', from - 1)]);
  } } });
  const path = '../news/v1/markets/orca-cbbtc-usdc/materials?' + new URLSearchParams({ from, to: end + 1, knownThrough: end });
  const read = (status, token = secret, extra = {}) => send(path, status, { method: 'GET', token, ...extra });
  await read(401, (await pair()).token);
  await send('quota', 401, { token: secret });
  await read(403, secret, { from: 'https://elsewhere.test' });
  await read(405, secret, { method: 'POST' });
  await send(path + '&venue=bulk', 400, { method: 'GET', token: secret });
  await read(401, code);
  assert.equal(calls(), 0);
  const result = await read(200);
  assert.equal(result.coverage, 'complete');
  assert.deepEqual(result.data.map(i => i.title), ['included']);
  for (let i = 1; i < 12; i++) await read(200);
  assert.equal((await read(429)).code, 'rate_limited');
  assert.equal(calls(), 1);
});

test('the invite-only assistance endpoint rejects unrelated credentials, disabled features and raw text', async t=>{
  const input=assistanceInput('direction',{long_net:5,short_net:-8,holdout_count:100},'en');
  const off=await start(t), user=await off.pair();
  await off.send('assistance',403,{body:input,id:randomUUID(),token:user.token});
  assert.equal(off.calls(),0);
  const app=await start(t,{assistanceFeatures:'direction'}), {token}=await app.pair();
  await app.send('assistance',401,{body:input,id:randomUUID()});
  await app.send('assistance',400,{body:{...input,article:'untrusted text'},id:randomUUID(),token});
  await app.send('explanations',400,{body:input,id:randomUUID(),token});
  const reply=await app.send('assistance',200,{body:input,id:randomUUID(),token});
  assert.ok(validAssistance(input,reply.explanation));
  assert.equal(app.calls(),1);
});

test('fundamentals invite gate isolates search and model authorization, and consumes each snapshot exactly once', async t => {
  const searchCode = randomBytes(32).toString('base64url');
  const grant = { user: invite.user, hash: createHash('sha256').update(searchCode).digest('hex') };
  const env = {
    FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1', FUNDAMENTALS_INVITE_HASHES: JSON.stringify([grant]),
    FUNDAMENTALS_LICENSE: JSON.stringify({
      scope: 'invite', id: 'test', holder: 'test', verifiedAt: 1, expiresAt: Date.UTC(2100,0),
      rights: ['fetch','process','store','cache','display','externalAI','translate','derivatives','retention'],
      deliveryVerified: true, correctionsVerified: true, deletionsVerified: true, delayMs: 0,
      retentionMs: 172800000, deletionMs: 60000, requestsPerDay: 7200,
      requestMicros: 1, dailyMicros: 7200, searchLimit: 12,
    }),
    APCA_API_KEY_ID: 'offline-id', APCA_API_SECRET_KEY: 'offline-key',
  };
  const path = 'fundamentals/';
  const end = Math.floor(Date.now() / 3600000) * 3600000;
  const query = { version: 1, asset: 'SOL', bucketEnd: end, hours: 25 };
  const pairing = { body: { code: searchCode } };
  const searchOnly = await start(t, { key: '', invites: [], fundamentals: { env,
    upstream: () => EdgeResponse.json({ news: [], next_page_token: null }) } });
  await searchOnly.send(path + 'pair', 403, { ...pairing, from: null });
  await searchOnly.send(path + 'pair', 405, { method: 'GET' });
  await searchOnly.send(path + 'pair', 204, { method: 'OPTIONS' });
  const { token } = await searchOnly.send(path + 'pair', 200, pairing);
  const page = await searchOnly.send(path + 'search', 200, { token, body: query });
  assert.equal(page.model, null);
  assert.ok(validPage(query, page));
  await searchOnly.send(path + 'unpair', 200, { token });
  await searchOnly.send(path + 'search', 401, { token, body: query });
  assert.equal(searchOnly.calls(), 1);

  // A historical article fixture replaces only the collection DO. Exercise the
  // deployed gate, its SQLite transaction and the model transport unchanged.
  const at = new Date(end - 1200000).toISOString();
  const article = { articleId: '2', versionHash: 'a'.repeat(64), source: 'benzinga', symbols: ['SOLUSD'],
    headline: 'Solana adoption', summary: 'A provider adopted Solana for payments.',
    url: 'https://www.benzinga.com/test', createdAt: at, updatedAt: at, observedAt: at,
    versionAvailableAt: at, availabilityBasis: 'observed' };
  const later = new Date(end - 360000).toISOString();
  const second = { ...article, articleId: '3', versionHash: 'b'.repeat(64), url: article.url + '/3',
    createdAt: later, updatedAt: later, observedAt: later, versionAvailableAt: later };
  const sample = { asset: 'SOL', version: 1, versions: [article, second], exclusions: [],
    coveredIntervals: [{ from: end - 25 * 3600000, to: end + 1, reason: 'observed' }], gaps: [],
    window: { from: end - 25 * 3600000, to: end } };
  const fixture = `
    import { DurableObject as TestObject } from 'cloudflare:workers';
    export class TestFeed extends TestObject {
      search() { return { snapshot: { ...${JSON.stringify(sample)}, fetchedAt: Date.now() } }; }
      cancel() {}
    }`;
  const output = { events: [{ ref: 'F1', summary: article.summary, channel: 'demand', stage: 'active',
    effect: 'positive', uncertainty: 'none' }], focus: 'price' };
  const market = { pool: 'orca-sol-usdc', basis: 'assumed', start: end - 900000,
    end: end - 600000, price: '1', volume: null, venue: null };
  const ref = { ref: 'F1', articleId: article.articleId, versionHash: article.versionHash, relation: 'before' };
  const preview = modelInput('SOL', 'en', market, [{ ...article, ...ref }]);
  const complete = input => {
    assert.deepEqual(input, preview);
    return EdgeResponse.json({ status: 'completed', usage: { input_tokens: 120, output_tokens: 50 },
      output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(output) }] }] });
  };
  const secret = randomBytes(32).toString('base64url');
  const other = { user: randomUUID(), hash: createHash('sha256').update(secret).digest('hex') };
  const { pair, send, calls } = await start(t, { invites: [invite, other], fundamentals: {env, fixture, complete} });
  const user = await pair();
  const stranger = await send('pair', 200, { body: { code: secret } });
  await send(path + 'pair', 401, { body: { code } });
  await send('pair', 401, pairing);
  await send(path + 'search', 401, { token: user.token, body: query });
  const owner = await send(path + 'pair', 200, pairing);
  const snapshot = await send(path + 'search', 200, { token: owner.token, body: query });
  assert.ok(validPage(query, snapshot));
  const body = { version: 1, asset: 'SOL', locale: 'en', market, refs: [ref],
    snapshotId: snapshot.snapshotId, inputHash: await canonicalHash(preview) };
  const ask = (token, status, id = randomUUID()) => send(path + 'analyze', status, { token, id, body });
  await ask(owner.token, 401);
  await ask(stranger.token, 403);
  // F2 can be outside the private selection for the earlier bar, but
  // becomes mandatory for the last bar of the hour, even with a valid hash.
  const lastBar = { ...market, start: end - 300000, end };
  await send(path + 'analyze', 409, { token: user.token, id: randomUUID(),
    body: { ...body, market: lastBar, inputHash: await canonicalHash({ ...preview, market: lastBar }) } });
  assert.equal(calls(), 0);
  const id = randomUUID();
  const result = await ask(user.token, 200, id);
  assert.deepEqual(result.analysis, output);
  assert.equal(result.remaining.standard, 9);
  await ask(user.token, 409);
  assert.equal(calls(), 1);
  body.snapshotId = (await send(path + 'search', 200, { token: owner.token, body: query })).snapshotId;
  await ask(user.token, 409, id);
  // A rejected duplicate must roll back the consumption marker in the same transaction.
  assert.equal((await ask(user.token, 200)).remaining.standard, 8);
  assert.equal(calls(), 2);
});

// This runs the real search Durable Object against an offline upstream. It
// verifies per-operation calls and RPC errors, not live provider entitlement.
test('on-demand Worker fetches each new search, bounds pages and shares request budgets without cron', async t => {
  assert.deepEqual(config.triggers.crons, []);
  const end = Math.floor(Date.now() / 3600000) * 3600000;
  const query = { version: 1, asset: 'SOL', bucketEnd: end, hours: 25 };
  const code = randomBytes(32).toString('base64url');
  const env = {
    FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_INVITE_HASHES: JSON.stringify([
      { user: invite.user, hash: createHash('sha256').update(code).digest('hex') }]),
    FUNDAMENTALS_LICENSE: JSON.stringify({ scope: 'invite', id: 'offline', holder: 'test',
      verifiedAt: 1, expiresAt: Date.UTC(2100,0), rights: ['fetch','process','store','display'],
      delayMs: 0, retentionMs: 300000, requestsPerDay: 4, requestMicros: 1, dailyMicros: 4, searchLimit: 12 }),
    APCA_API_KEY_ID: 'offline-id', APCA_API_SECRET_KEY: 'offline-key',
  };
  let requests = 0;
  const upstream = req => {
    const url = new URL(req.url);
    assert.equal(url.origin + url.pathname, 'https://data.alpaca.markets/v1beta1/news');
    assert.equal(url.searchParams.get('symbols'), 'SOLUSD');
    assert.equal(url.searchParams.get('start'), new Date(end - 25 * 3600000).toISOString());
    assert.equal(url.searchParams.get('end'), new Date(end).toISOString());
    assert.equal(req.headers.get('APCA-API-KEY-ID'), 'offline-id');
    assert.equal(req.headers.get('APCA-API-SECRET-KEY'), 'offline-key');
    requests++;
    return requests === 3 ? EdgeResponse.json({ news: [], next_page_token: 'next' }) :
      requests === 4 ? new EdgeResponse('', { status: 500 }) :
        EdgeResponse.json({ news: [], next_page_token: null });
  };
  const app = await start(t, { key: '', invites: [], fundamentals: { env, upstream } });
  const { token } = await app.send('fundamentals/pair', 200, { body: { code } });
  assert.equal(app.calls(), 0);
  const first = await app.send('fundamentals/search', 200, { token, body: query });
  const second = await app.send('fundamentals/search', 200, { token, body: query });
  assert.equal(first.searchMode, 'on_demand');
  assert.deepEqual(first.coveredIntervals, []);
  assert.deepEqual(first.gaps, []);
  assert.notEqual(first.snapshotId, second.snapshotId);
  assert.equal(app.calls(), 2);
  assert.equal((await app.send('fundamentals/search', 503, { token, body: query })).code, 'partial');
  assert.equal(app.calls(), 4);
  assert.equal((await app.send('fundamentals/search', 429, { token, body: query })).code, 'rate_limited');
  assert.equal(app.calls(), 4);
});

test('Worker revocation cancels a pending upstream fetch and prevents later page requests', async t => {
  const code = randomBytes(32).toString('base64url');
  const env = {
    FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_INVITE_HASHES: JSON.stringify([
      { user: invite.user, hash: createHash('sha256').update(code).digest('hex') }]),
    FUNDAMENTALS_LICENSE: JSON.stringify({ scope: 'invite', id: 'offline', holder: 'test',
      verifiedAt: 1, expiresAt: Date.UTC(2100,0), rights: ['fetch','process','store','display'],
      delayMs: 0, retentionMs: 300000, requestsPerDay: 4, requestMicros: 1, dailyMicros: 4, searchLimit: 12 }),
    APCA_API_KEY_ID: 'offline-id', APCA_API_SECRET_KEY: 'offline-key',
  };
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const app = await start(t, { key: '', invites: [], fundamentals: { env, upstream: async req => {
    entered();
    await blocked;
    return EdgeResponse.json({ news: [], next_page_token: 'must-not-follow' });
  } } });
  const { token } = await app.send('fundamentals/pair', 200, { body: { code } });
  const request = app.dispatch('https://beta.example.org/v2/fundamentals/search', {
    method: 'POST', headers: {
      origin, authorization: 'Bearer ' + token, 'content-type': 'application/json',
    }, body: JSON.stringify({ version: 1, asset: 'SOL', bucketEnd: Math.floor(Date.now() / 3600000) * 3600000, hours: 25 }),
  }).then(result => result.status, error => error.name);
  await started;
  await app.send('fundamentals/unpair', 200, { token });
  let timer;
  try {
    assert.equal(await Promise.race([request, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Search cancellation did not arrive')), 2000);
    })]), 401);
  } finally { clearTimeout(timer); release(); }
  assert.equal(app.calls(), 1);
});
