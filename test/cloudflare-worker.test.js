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
import { canonicalHash, modelInput, reviewDisplay, selectEvidence, validPage } from '../extension/fundamentals.js';
import { exampleRequests, explanationSpec, validExplanation } from '../extension/explanation-contract.js';
import { trendInput, trendOutput } from './fixtures/trend-review.js';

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
      if (fundamentals?.upstream && ['https://data.alpaca.markets', 'https://api.cryptobriefing.com',
        'https://pro-api.coingecko.com', 'https://api.coingecko.com'].includes(new URL(req.url).origin))
        return fundamentals.upstream(req);
      if (fundamentals?.publisher && new URL(req.url).origin !== 'https://api.openai.com')
        return fundamentals.publisher(req);
      assert.equal(req.url, 'https://api.openai.com/v1/responses');
      assert.equal(req.headers.get('authorization'), 'Bearer offline-model');
      const body = await req.json();
      assert.ok(!JSON.stringify(body).includes(code));
      const input = JSON.parse(body.input);
      if (fundamentals) return fundamentals.complete(input);
      const spec = input.version === 3 ? assistanceSpec(input) : explanationSpec(input);
      const result = input.task === 'strategy_select' ? {focus:spec.focus[0], next:spec.next[0]} :
        { focus: spec.focus[0], evidence: spec.required, caveat: spec.caveat[0],
        next: spec.detail ? spec.next.slice(0, 2) : spec.next[0] };
      const response = await onCall?.(body, req.headers);
      if (response) return response;
      return EdgeResponse.json({ status: 'completed', usage: { input_tokens: 120, output_tokens: 45 },
        output: [{ type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
    },
  }));
  t.after(() => mf.dispose());
  const send = async (path, status, { body, token, id, ip, from = origin, method = path === 'quota' ? 'GET' : 'POST' } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (ip) headers['cf-connecting-ip'] = ip;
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

test('public comparisons cover the six original cases without credentials, usage limits or raw identifiers', async t => {
  const path = 'public/explanations';
  const requests = [];
  const { send, calls } = await start(t, { invites:[], onCall(body, headers) {
    assert.equal(headers.has('x-request-id'), false);
    assert.equal(headers.has('origin'), false);
    assert.equal(body.store, false);
    assert.equal(body.text.format.strict, true);
    requests.push(JSON.parse(body.input));
  } });
  const examples = exampleRequests();
  const inputs = [...examples, ...Array(11).fill(examples[0]), ...Array(3).fill({...examples.at(-1), locale:'en'})];
  for (const body of inputs) {
    const result = await send(path, 200, { body, id:randomUUID() });
    assert.deepEqual(Object.keys(result), ['explanation']);
    assert.ok(validExplanation(body, result.explanation));
  }
  assert.deepEqual(requests, inputs);
  await send('explanations', 401, { body:examples[0], id:randomUUID() });
  await send('assistance', 401, { body:examples[0], id:randomUUID() });
  assert.equal(calls(), inputs.length);
});

test('public bracket comparisons send only fixed categories and reject private or inconsistent facts', async t => {
  const path = 'public/explanations';
  const input = {
    version:2, locale:'ja', task:'bracket_compare', scope:'public', basis:'matched_entries',
    facts:['selection_candidate', 'training_net_negative', 'later_net_positive', 'current_net_negative',
      'later_mean_higher', 'later_wins_more', 'later_worst_lower', 'timing_some',
      'target_more', 'stop_fewer', 'time_same', 'later_3_9'],
    limits:['held_out'],
  };
  const { send, calls } = await start(t, { invites:[], onCall(body) {
    assert.deepEqual(JSON.parse(body.input), input);
    assert.equal(body.store, false);
    assert.match(body.instructions, /earlier mean net P&L only/);
    const fields = body.text.format.schema.properties;
    assert.ok(fields.focus.enum.includes('compare_worst'));
    assert.deepEqual(fields.next.enum, ['open_periods', 'open_exits']);
  } });
  for (const body of [
    { ...input, targetPct:2 }, { ...input, scope:'personal' },
    { ...input, facts:input.facts.with(2, 'later_net_49.99') },
    { ...input, facts:input.facts.with(4, 'later_mean_lower') },
    { ...input, facts:input.facts.with(9, 'stop_same') },
  ]) await send(path, 400, { body, id:randomUUID() });
  assert.equal(calls(), 0);
  const { explanation } = await send(path, 200, { body:input, id:randomUUID() });
  assert.ok(validExplanation(input, explanation));
  assert.equal(calls(), 1);
});

test('public strategy selection accepts early ranks only, constrains the model to two fields and validates the resulting choice', async t => {
  const path = 'public/explanations';
  const input = {
    version:2, locale:'ja', task:'strategy_select', scope:'public', basis:'early_period',
    facts:['option_1_mean_positive_rank_1','option_1_win_rank_1_worst_rank_2','option_1_count_5_9_rank_2',
      'option_2_mean_positive_rank_2','option_2_win_rank_2_worst_rank_1','option_2_count_10_29_rank_1'],
    limits:['training_only'],
  };
  const pick = {focus:'choose_2',next:'prioritize_downside'};
  const replies = [{ ...pick, focus:'choose_3' }, { ...pick, next:'submit' }, { ...pick, evidence:[] }, pick];
  const { send, calls } = await start(t, { invites:[], onCall(body) {
    assert.deepEqual(JSON.parse(body.input), input);
    assert.equal(body.store, false);
    assert.match(body.instructions, /earlier trades only/);
    assert.doesNotMatch(body.instructions, /evidence array/);
    const { schema, strict } = body.text.format;
    assert.ok(strict);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, ['focus','next']);
    assert.deepEqual(Object.keys(schema.properties), schema.required);
    assert.deepEqual(schema.properties.focus.enum, ['choose_1','choose_2']);
    assert.ok(schema.properties.next.enum.includes('prioritize_downside'));
    return EdgeResponse.json({ status:'completed', output:[{ type:'message', role:'assistant',
      status:'completed', content:[{type:'output_text', text:JSON.stringify(replies.shift())}] }] });
  } });
  const invoke = (body, status) => send(path, status, {body, id:randomUUID()});
  for (const body of [
    {...input, side:'short'}, {...input, limits:['full_period']}, {...input, basis:'holdout'},
    {...input, facts:input.facts.with(1,'option_1_win_rank_1_worst_rank_4')},
    {...input, facts:input.facts.with(3,'option_2_mean_positive_12.00')},
  ]) await invoke(body, 400);
  assert.equal(calls(), 0);
  for (let i=0; i<3; i++) assert.equal((await invoke(input, 503)).code, 'invalid_explanation');
  const { explanation } = await invoke(input, 200);
  assert.deepEqual(explanation, {...pick, evidence:[input.facts[0],input.facts[3]], caveat:'training_only'});
  assert.ok(validExplanation(input, explanation));
  assert.equal(calls(), 4);
});

test('public comparisons reject wrong callers, unexpected credentials and noncategorical requests before generation', async t => {
  const { send, pair, calls } = await start(t);
  const path = 'public/explanations', [body] = exampleRequests(), id = randomUUID();
  await send(path, 204, {method:'OPTIONS'});
  await send(path, 403, {method:'OPTIONS', from:'https://example.org'});
  await send(path, 405, {method:'GET'});
  await send(path, 403, {body,id,from:null});
  await send(path, 403, {body,id,from:'chrome-extension://'+'a'.repeat(32)});
  await send(path+'?x=y', 400, {body,id});
  await send(path, 400, {body});
  await send(path, 400, {body,id:'invalid'});
  const {token} = await pair();
  await send(path, 400, {body,id,token});
  for (const invalid of [
    null, [], { ...body, wallet:'private' }, { ...body, facts:body.facts.with(1,'free text') },
    { ...body, facts:body.facts.with(1,'larger_mean_positive') }, { ...body, scope:'personal' },
    assistanceInput('direction',{long_net:5,short_net:-8,holdout_count:100},'en'),
    JSON.stringify(body).replace('{','{"locale":"en",'),
    ' '.repeat(4096)+JSON.stringify(body),
  ]) await send(path, 400, {body:invalid,id});
  assert.equal(calls(),0);
  await send(path, 200, {body,id});
  assert.deepEqual((await send('quota', 200, {token})).remaining, {standard:10,detail:2});
});

test('public comparisons coalesce only identical in-flight classifications', async t => {
  const first = Promise.withResolvers(), finish = Promise.withResolvers();
  const [size,plan] = exampleRequests();
  const { send, calls } = await start(t, {onCall: async body => {
    if (JSON.parse(body.input).task === size.task) {
      first.resolve();
      await finish.promise;
    }
  }});
  const run = body => send('public/explanations',200,{body,id:randomUUID()});
  const a = run(size);
  await Promise.race([first.promise,a]);
  const b = run(Object.fromEntries(Object.entries(size).reverse()));
  try {
    assert.ok(validExplanation(plan,(await run(plan)).explanation));
  } finally { finish.resolve(); }
  assert.deepEqual(await a,await b);
  assert.equal(calls(),2);
  assert.ok(validExplanation(size,(await run(size)).explanation));
  assert.equal(calls(),3);
});

test('public comparisons require a model key, reject unvalidated responses and recover from upstream failures', async t => {
  const path = 'public/explanations', [body] = exampleRequests();
  const unavailable = await start(t, {key:''});
  assert.equal((await unavailable.send(path,503,{body,id:randomUUID()})).code, 'explanations_disabled');
  assert.equal(unavailable.calls(),0);
  const responses = [
    EdgeResponse.json({error:'private'}, {status:429}),
    EdgeResponse.json({status:'completed',output:[{type:'message',role:'assistant',status:'completed',
      content:[{type:'output_text',text:JSON.stringify({answer:'untrusted'})}]}]}),
  ];
  const {send} = await start(t, {onCall:()=>responses.shift()});
  assert.equal((await send(path,429,{body,id:randomUUID()})).code, 'rate_limited');
  assert.equal((await send(path,503,{body,id:randomUUID()})).code, 'invalid_explanation');
  assert.ok(validExplanation(body,(await send(path,200,{body,id:randomUUID()})).explanation));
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
  await send(path + 'trends', 401, { token:owner.token, id:randomUUID(), body:trendInput });
  await send(path + 'trends', 403, { token:stranger.token, id:randomUUID(), body:trendInput });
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
  // Invite-only requests retain their own daily limit.
  for (let left = 7; left >= 0; left--) {
    body.snapshotId = (await send(path + 'search', 200, { token: owner.token, body: query })).snapshotId;
    assert.equal((await ask(user.token, 200)).remaining.standard, left);
  }
  body.snapshotId = (await send(path + 'search', 200, { token: owner.token, body: query })).snapshotId;
  assert.equal((await ask(user.token, 429)).code, 'quota_exceeded');
  assert.equal((await send(path + 'trends', 429,
    { token:user.token, id:randomUUID(), body:trendInput })).code, 'quota_exceeded');
  assert.equal(calls(), 10);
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

const publicPath = 'public/fundamentals/';
const operation = () => randomBytes(32).toString('base64url');
const ip = '192.0.2.10', otherIp = '192.0.2.11';
const publicRemaining = { standard: 1, detail: 2, standardDailyLimit: null };

// Exercise both production Durable Objects. Only the external services are offline.
async function publicApp(t, { env = {}, policy = {}, bulletins, publisher, prices, count = bulletins?.length ?? 1,
  onSearch, asset = 'SOL', noMatch = false, ...options } = {}) {
  const end = Math.floor(Date.now() / 3600000) * 3600000;
  const query = { version: 1, asset, bucketEnd: end, hours: 25 };
  const coin = asset === 'SOL' ? 'solana' : asset === 'ZEC' ? 'zcash' : 'new-coin';
  const pool = asset === 'SOL' ? 'orca-sol-usdc' : 'gt:' + asset + ':eth:pool';
  const market = { pool, basis: 'assumed', start: end - 300000, end, price: '1', volume: null, venue: null };
  const license = {
    scope: 'public', provider: 'cryptobriefing', id: 'offline', holder: 'test', historyDays: 30,
    verifiedAt: 1, expiresAt: Date.UTC(2100, 0), delayMs: 0, retentionMs: 300000,
    rights: ['fetch','process','store','display','externalAI','translate','derivatives','retention'],
    requestsPerDay: 100, requestMicros: 1, dailyMicros: 100, searchLimit: 12, ...policy,
  };
  const inputs = [];
  const app = await start(t, { ...options, fundamentals: {
    publisher,
    env: {
      FUNDAMENTALS_PUBLIC: '1', FUNDAMENTALS_PUBLIC_LICENSE: JSON.stringify(license),
      FUNDAMENTALS_PUBLIC_SALT: 's'.repeat(32), FUNDAMENTALS_PUBLIC_BUDGET_MICROS: '1000000',
      COINGECKO_API_KEY: 'offline-market', CRYPTOBRIEFING_KEY: 'offline-briefing', ...env,
    },
    async upstream(req) {
      assert.equal(req.headers.get('authorization'), null);
      assert.equal(req.headers.get('cf-connecting-ip'), null);
      const url = new URL(req.url);
      const demo = Boolean(env.COINGECKO_DEMO_API_KEY);
      const coinGecko = demo ? 'https://api.coingecko.com' : 'https://pro-api.coingecko.com';
      if (url.origin + url.pathname === coinGecko + '/api/v3/onchain/search/pools') {
        assert.equal(req.headers.get('x-api-key'), null);
        assert.equal(req.headers.get('x-cg-pro-api-key'), demo ? null : 'offline-market');
        assert.equal(req.headers.get('x-cg-demo-api-key'), demo ? 'offline-demo' : null);
        assert.deepEqual(Object.fromEntries(url.searchParams), { query:asset, include:'base_token,quote_token' });
        if (noMatch) return EdgeResponse.json({ data:[], included:[] });
        const tokens = [{ symbol: asset, address: 'base', coingecko_coin_id: coin },
          { symbol: 'USDC', address: 'quote', coingecko_coin_id: 'usd-coin' }];
        return EdgeResponse.json({
          included: tokens.map(attributes => ({ id: 'eth_' + attributes.address, type: 'token', attributes })),
          data: [{ id: 'eth_pool', type: 'pool', attributes: { address: 'pool', reserve_in_usd: '5000' },
            relationships: { base_token: { data: { id: 'eth_base', type: 'token' } },
              quote_token: { data: { id: 'eth_quote', type: 'token' } } } }],
        });
      }
      if (url.origin + url.pathname === 'https://api.cryptobriefing.com/news') {
        assert.equal(req.headers.get('x-cg-pro-api-key'), null);
        assert.equal(req.headers.get('x-cg-demo-api-key'), null);
        await onSearch?.();
        assert.equal(url.searchParams.get('public_id'), 'cg:' + coin);
        assert.equal(req.headers.get('x-api-key'), 'offline-briefing');
        const offset = Number(url.searchParams.get('after')?.slice(-12) || 0);
        return EdgeResponse.json(Array.from({ length: Math.min(25, count - offset) }, (_, i) => ({
          id: '562d5144-8978-44d2-8ca8-' + String(offset + i + 1).padStart(12, '0'),
          source_type: 'article', version: 1, timestamp: end / 1000 - 600,
          tickers: [{ symbol: asset, asset_class: 'crypto', public_id: 'cg:' + coin }],
          source_url: 'https://cryptobriefing.com/' + coin + '-test/', headline: asset + ' adopted for payments',
          short_context: 'The company said it will use the network for payments for all of its merchants in the United States.',
          ...(bulletins && { source_type:'news', source_url:null, headline:bulletins[offset + i] }),
        })));
      }
      if (url.origin + url.pathname === 'https://pro-api.coingecko.com/api/v3/news') {
        assert.equal(req.headers.get('x-cg-pro-api-key'), 'offline-market');
        assert.equal(req.headers.get('x-api-key'), null);
        assert.deepEqual(Object.fromEntries(url.searchParams), {coin_id:coin, type:'news', per_page:'20', page:'1'});
        return EdgeResponse.json([{type:'news', related_coin_ids:[coin], title:'Secondary headline',
          posted_at:new Date(end - 7200000).toISOString(), url:'https://publisher.example/recent', source_name:'Publisher'}]);
      }
      assert.equal(url.origin + url.pathname, coinGecko + '/api/v3/coins/' + coin + '/market_chart/range');
      assert.equal(req.headers.get('x-cg-pro-api-key'), demo ? null : 'offline-market');
      assert.equal(req.headers.get('x-cg-demo-api-key'), demo ? 'offline-demo' : null);
      if (prices) return EdgeResponse.json({prices});
      const values = n => [[end - 86400000, n], [end, n + 1]];
      return EdgeResponse.json({ prices: values(100), market_caps: values(5000), total_volumes: values(2000) });
    },
    complete(input) {
      inputs.push(input);
      const review = input.archive?.length ? {refs:['A1'], summary:'A network upgrade was discussed before the candle.'} :
        input.articles?.length ? {refs:['F1'], summary:'The adoption report preceded a rise in price.'} :
          {refs:[], summary:'Spot rose during the selected candle.'};
      if (input.retrospective) review.retrospective = {refs:['B1'],summary:'Later reports discussed network activity.'};
      const result = input.stats ? trendOutput : input.review ? {synthesis:review} :
        { focus: 'price', events: [{ ref: 'F1', summary: 'A provider adopted the asset for payments.',
        channel: 'demand', stage: 'active', effect: 'positive', uncertainty: 'none' }],
        synthesis: { refs: ['F1'], summary: 'The payment report preceded a spot pool rise. CoinGecko also shows a higher price.' } };
      return EdgeResponse.json({ status: 'completed', usage: { input_tokens: 150, output_tokens: 50 },
        output: [{ type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
    },
  } });
  const send = (action, status, token, body = {}, extra) =>
    app.send(publicPath + action, status, { ip, token, body, ...extra });
  async function preview(page) {
    assert.ok(validPage(query, page));
    const { articles, refs, coinGecko, reason } = selectEvidence({ ...market, asset }, page, market);
    assert.equal(reason, null);
    assert.equal(coinGecko.current.at, end);
    const input = modelInput(asset, 'en', market, articles, coinGecko);
    return { input, body: { version: 1, locale: 'en', asset, market, refs,
      snapshotId: page.snapshotId, inputHash: await canonicalHash(input) } };
  }
  return { ...app, inputs, query, preview, request: send };
}

test('a public daily candle can cite pre-close archive topics without sending titles, links or later reports', async t => {
  const day = 86_400_000;
  const end = (Math.floor(Date.now() / day) - 90) * day;
  const published = end - 2 * day, edited = published + 3_600_000;
  const iso = time => new Date(time).toISOString();
  const gmt = time => iso(time).slice(0,19);
  const contacted = [];
  const app = await publicApp(t, { asset:'ZEC', publisher(req) {
    contacted.push(req);
    return EdgeResponse.json([
      { title:{rendered:'Zcash researchers discuss a network upgrade'}, date_gmt:gmt(published),
        modified_gmt:gmt(edited), link:'https://crypto.news/zcash-network-upgrade/' },
      { title:{rendered:'Zcash rally faces criticism'}, date_gmt:gmt(end + day),
        modified_gmt:gmt(end + day), link:'https://crypto.news/zcash-rally-debate/' },
    ]);
  } });
  const query = { ...app.query, hours:48, bucketEnd:end, reviewVersion:1 };
  const token = operation();
  const page = await app.request('search',200,token,query);
  assert.ok(validPage(query,page));
  assert.equal(page.archiveReview, true);
  assert.deepEqual(page.gaps.map(g => g.reason), ['archive_limit']);
  assert.equal(contacted.length,1);
  const req = contacted[0];
  assert.equal(new URL(req.url).origin, 'https://crypto.news');
  assert.doesNotMatch(req.url, /zec|zcash/i);
  for (const header of ['authorization','x-cg-pro-api-key','x-api-key','cookie','cf-connecting-ip'])
    assert.equal(req.headers.get(header), null);
  const market = {start:end - day,end};
  const context = { ...market,asset:'ZEC',review:{kind:'candle'} };
  const selected = selectEvidence(context,page,market);
  const display = reviewDisplay(page,context,selected);
  assert.equal(display.archiveNews[0].publishedAt,published);
  assert.equal(display.archiveNews[0].ref,'A1');
  assert.equal(display.archiveFollowUp[0].publishedAt,end + day);
  assert.equal(display.archiveFollowUp[0].ref,undefined);
  assert.deepEqual(selected.articles, []);
  assert.deepEqual(selected.refs, []);
  const expected = [{ ref:'A1', topics:['network upgrade'], publishedAt:iso(published), availableAt:iso(edited),
    relation:'before' }];
  assert.equal(selected.reason,null);
  assert.deepEqual(selected.archive, expected);
  assert.deepEqual((await app.request('quota',200,token)).remaining, publicRemaining);
  const { asset, review } = context;
  const input = modelInput(asset,'en',market,selected.articles,selected.coinGecko,review,selected.archive);
  assert.deepEqual(input.archive, expected);
  const base = {version:1, locale:'en', asset, review, refs:selected.refs};
  const body = { ...base, market, archiveReview:true, snapshotId:page.snapshotId, inputHash:await canonicalHash(input) };
  // Clients cannot submit archive text or substitute a different topic at the model boundary.
  await app.request('analyze',400,token,{ ...body, archive:page.archiveNews },{id:randomUUID()});
  const altered = { ...input, archive:[{ ...expected[0], topics:['price rally'] }] };
  await app.request('analyze',409,token,{ ...body, inputHash:await canonicalHash(altered) },{id:randomUUID()});
  assert.equal(app.inputs.length,0);
  const result = await app.request('analyze',200,token,body,{id:randomUUID()});
  assert.deepEqual(result.analysis.synthesis.refs,['A1']);
  assert.deepEqual(app.inputs,[input]);
  assert.doesNotMatch(JSON.stringify(app.inputs), /zcash|researchers|https:|crypto\.news|rally|criticism/i);

  // Existing clients omit the new capability and still hash only the selected price evidence.
  const oldToken = operation();
  const oldPage = await app.request('search',200,oldToken,query);
  const priced = { ...market, pool:'aerodrome-cbzec-usdc', basis:'assumed', price:'1', volume:null, venue:null };
  const legacy = modelInput(asset,'en',priced,[],null,review);
  const oldResult = await app.request('analyze',200,oldToken,{ ...base, market:priced,
    snapshotId:oldPage.snapshotId, inputHash:await canonicalHash(legacy) },{id:randomUUID()});
  assert.deepEqual(oldResult.analysis.synthesis.refs,[]);
  assert.deepEqual(app.inputs[1],legacy);
  assert.equal(app.inputs[1].archive,undefined);
});

test('a historical public trade review separates archived topics and prices in a single generation', async t => {
  const day = 86_400_000, hour = 3_600_000;
  const end = (Math.floor(Date.now() / day) - 90) * day;
  const report = (time, title) => {
    const date = new Date(time).toISOString().slice(0,19);
    return {date_gmt:date, modified_gmt:date, title:{rendered:title},
      link:'https://crypto.news/' + title.toLowerCase().replaceAll(' ','-') + '/'};
  };
  const app = await publicApp(t,{asset:'ZEC', prices:[[end - day,90],[end,100],[end + day,110]],
    publisher:() => EdgeResponse.json([
      report(end - day,'Zcash researchers discuss a network upgrade'),
      report(end + day,'Zcash research group reports on active addresses'),
    ])});
  const token = operation(), query = {...app.query,bucketEnd:end + hour,reviewVersion:1};
  const page = await app.request('search',200,token,query);
  assert.ok(validPage(query,page));
  const review = {kind:'trade',side:'long',action:'open'}, market = {start:end - 300_000,end};
  const context = {...market,asset:'ZEC',review,time:end + 123_456};
  const s = selectEvidence(context,page,market);
  const input = modelInput('ZEC','en',market,s.articles,s.coinGecko,review,s.archive,s.retrospective);
  assert.deepEqual(input.archive[0].topics,['network upgrade']);
  assert.deepEqual(input.retrospective.archive[0].topics,['network activity']);
  assert.equal(input.coinGecko.current.priceUsd,100);
  assert.equal(input.retrospective.coinGecko[0].priceUsd,110);
  const body = {version:1,locale:'en',asset:'ZEC',market,review,refs:s.refs,tradeReview:true,archiveReview:true,
    snapshotId:page.snapshotId,inputHash:await canonicalHash(input)};
  const {analysis} = await app.request('analyze',200,token,body,{id:randomUUID()});
  assert.deepEqual(analysis.synthesis.refs,['A1']);
  assert.deepEqual(analysis.synthesis.retrospective.refs,['B1']);
  assert.deepEqual(app.inputs,[input]);
  assert.doesNotMatch(JSON.stringify(input),/zcash|research|addresses|https:|crypto\.news/i);
});

test('a public candle review keeps its selected interval, separate sources and single-use model charge', async t => {
  const {request,query,inputs,calls} = await publicApp(t);
  const token = operation(), search = {...query,reviewVersion:1};
  const page = await request('search',200,token,search);
  assert.ok(validPage(search,page));
  assert.equal(calls(),3);
  assert.equal(page.geckoNews[0].title,'Secondary headline');
  const market = {start:query.bucketEnd - 60_000,end:query.bucketEnd};
  const review = {kind:'candle'};
  const selected = selectEvidence({...market,review,asset:query.asset},page,market);
  assert.equal(selected.reason,null);
  assert.equal(selected.articles.length,1);
  assert.equal(selected.coinGecko.current.at,query.bucketEnd);
  const input = modelInput(query.asset,'en',market,selected.articles,selected.coinGecko,review);
  const body = {version:1,locale:'en',asset:query.asset,market,review,refs:selected.refs,
    snapshotId:page.snapshotId,inputHash:await canonicalHash(input)};
  const result = await request('analyze',200,token,body,{id:randomUUID()});
  assert.deepEqual(inputs,[input]);
  assert.doesNotMatch(JSON.stringify(inputs),/Secondary headline|publisher\.example/);
  assert.deepEqual(result.analysis.synthesis.refs,['F1']);
  await request('analyze',409,token,body,{id:randomUUID()});
  assert.equal(calls(),4);
});

test('public reviews retain a matching Unchained link for display only, without sharing credentials or links', async t => {
  const headline = 'Solana developers launch a new open payments network';
  const other = 'Solana developers launch a new private payments network';
  const originalUrl = 'https://unchainedcrypto.com/solana-developers-launch-a-new-open-payments-network/';
  const index = 'https://unchainedcrypto.com/sitemap_index.xml';
  const posts = 'https://unchainedcrypto.com/post-sitemap6.xml';
  const reads = [];
  const { request, query, inputs } = await publicApp(t, {
    bulletins:[headline, other],
    publisher(req) {
      reads.push({ url:req.url, method:req.method, headers:Object.fromEntries(req.headers) });
      const modified = new Date(query.bucketEnd - 601_000).toISOString();
      const xml = body => new EdgeResponse(body, {headers:{'content-type':'application/xml'}});
      if (req.url === index)
        return xml(`<sitemapindex><sitemap><loc>${posts}</loc><lastmod>${modified}</lastmod></sitemap></sitemapindex>`);
      if (req.url === posts)
        return xml(`<urlset><url><loc>${originalUrl}</loc><lastmod>${modified}</lastmod></url></urlset>`);
      return new EdgeResponse('', {status:404});
    },
  });
  const token = operation(), search = { ...query, reviewVersion:1 };
  const page = await request('search', 200, token, search);
  assert.ok(validPage(search, page));
  // Assert outside the optional publisher lookup, which tolerates network failures.
  assert.deepEqual(reads.filter(r => new URL(r.url).hostname === 'unchainedcrypto.com').map(r => r.url), [index, posts]);
  for (const { url, method, headers } of reads) {
    assert.equal(method, 'GET');
    assert.equal(new URL(url).protocol, 'https:');
    for (const key of ['authorization','cookie','x-api-key','x-cg-pro-api-key','x-cg-demo-api-key','cf-connecting-ip','origin','referer'])
      assert.equal(headers[key], undefined);
    const text = JSON.stringify([url, headers]);
    for (const secret of [token, ip, code, 'offline-market', 'offline-briefing', 'offline-model', 's'.repeat(32)])
      assert.ok(!text.includes(secret));
  }
  const market = { start:query.bucketEnd - 300_000, end:query.bucketEnd };
  const review = {kind:'market'};
  const selected = selectEvidence({ ...market, review, asset:query.asset }, page, market);
  assert.equal(selected.reason, null);
  for (const rows of [page.versions, selected.articles]) {
    assert.equal(rows.length, 2);
    const match = rows.find(row => row.headline === headline);
    assert.equal(match.url, null);
    assert.equal(match.originalUrl, originalUrl);
    assert.equal(rows.find(row => row.headline === other).originalUrl, undefined);
  }
  const input = modelInput(query.asset, 'en', market, selected.articles, selected.coinGecko, review);
  await request('analyze', 200, token, { version:1, locale:'en', asset:query.asset, market, review,
    refs:selected.refs, snapshotId:page.snapshotId, inputHash:await canonicalHash(input) }, {id:randomUUID()});
  assert.deepEqual(inputs, [input]);
  assert.doesNotMatch(JSON.stringify(inputs), /originalUrl|unchainedcrypto\.com/);
});

test('public aggregate trends enforce caller, request, budget and connection limits without search sessions', async t => {
  const { request, inputs, calls } = await publicApp(t, { policy:{searchLimit:2}, invites:[] });
  const id = randomUUID();
  await request('trends', 401, undefined, trendInput, {id});
  await request('trends', 403, operation(), trendInput, {id, from:null});
  await request('trends', 400, operation(), trendInput);
  await request('trends', 400, operation(), {...trendInput, account:'private'}, {id});
  assert.equal(calls(), 0);
  const result = await request('trends', 200, operation(), trendInput, {id});
  assert.deepEqual(result.analysis, trendOutput);
  assert.deepEqual(result.remaining, publicRemaining);
  assert.deepEqual(inputs, [trendInput]);
  await request('trends', 409, operation(), trendInput, {id});
  await request('trends', 200, operation(), trendInput, {id:randomUUID()});
  await request('trends', 429, operation(), trendInput, {id:randomUUID()});
  await request('trends', 200, operation(), trendInput, {id, ip:otherIp});
  assert.equal(calls(), 3);
  const blocked = await publicApp(t, {env:{FUNDAMENTALS_PUBLIC_BUDGET_MICROS:'1'}});
  assert.equal((await blocked.request('trends', 429, operation(), trendInput, {id})).code, 'budget_exceeded');
  assert.equal(blocked.calls(), 0);
});

test('public fundamentals binds a newly discovered ticker to one spot pool before charging for analysis', async t => {
  const { request, query, preview, inputs, calls } = await publicApp(t, { asset: 'NEWCOIN' });
  const token = operation();
  const page = await request('search', 200, token, query);
  assert.equal(page.discoveredPool, 'gt:NEWCOIN:eth:pool');
  const { body, input } = await preview(page);
  const market = { ...body.market, pool: 'gt:NEWCOIN:eth:different' };
  const inputHash = await canonicalHash({ ...input, market });
  await request('analyze', 409, token, { ...body, market, inputHash }, { id: randomUUID() });
  assert.equal(calls(), 3);
  await request('analyze', 200, token, body, { id: randomUUID() });
  assert.deepEqual(inputs, [input]);
});

test('public discovery uses the demo host when configured and bounds unresolved lookups across IPs', async t => {
  const options = { asset:'NEWCOIN', env:{ COINGECKO_DEMO_API_KEY:'offline-demo' }, policy:{requestsPerDay:1} };
  const success = await publicApp(t, options);
  const page = await success.request('search', 200, operation(), success.query);
  assert.equal(page.discoveredPool, 'gt:NEWCOIN:eth:pool');
  assert.equal(success.calls(), 3);
  const missing = await publicApp(t, { ...options, noMatch:true });
  assert.equal((await missing.request('search', 422, operation(), missing.query)).code, 'asset_unresolved');
  assert.equal((await missing.request('search', 429, operation(), missing.query, {ip:otherIp})).code, 'rate_limited');
  assert.equal(missing.calls(), 1);
});

test('public fundamentals requires its own license and budget, with no client pairing or arbitrary inputs', async t => {
  for (const options of [{ env: { FUNDAMENTALS_PUBLIC: '0' } }, { policy: { scope: 'invite' } },
    { policy: { rights: ['fetch','process','store','display'] } },
    { env: { FUNDAMENTALS_PUBLIC_BUDGET_MICROS: '0' } }, { env: { FUNDAMENTALS_PUBLIC_SALT: '' } },
    { env: { COINGECKO_API_KEY: '' } }, { key: '' }]) {
    const app = await publicApp(t, options);
    assert.equal((await app.request('search', 503, operation(), app.query)).code, 'fundamentals_disabled');
    assert.equal(app.calls(), 0);
    await app.stop();
  }
  const { request, send, calls, query } = await publicApp(t);
  const token = operation();
  await send(publicPath + 'search', 204, { method: 'OPTIONS' });
  await send(publicPath + 'search', 405, { method: 'GET' });
  await request('pair', 404, token);
  await request('search', 403, token, query, { from: 'https://other.example' });
  await request('search', 403, token, query, { from: null });
  await request('search', 401, undefined, query);
  await request('search', 401, 'invalid', query);
  await request('search', 400, token, { ...query, code: 'client-supplied' });
  await request('search', 400, token, { ...query, skipCoinGecko: true });
  await request('quota', 401, token);
  assert.equal(calls(), 0);
});

test('public confirmation and usage are bound to the operation and connection, isolated from invite sessions', async t => {
  const { request, send, pair, query, preview, inputs, calls } = await publicApp(t);
  const a = operation(), b = operation();
  const first = await request('search', 200, a, query);
  const second = await request('search', 200, b, query);
  assert.notEqual(first.snapshotId, second.snapshotId);
  const { body, input } = await preview(first);
  assert.equal(calls(), 4);
  await request('search', 409, a, query);
  await request('quota', 401, a, {}, { ip: otherIp });
  await request('quota', 400, a, { user: 'other' });
  assert.deepEqual((await request('quota', 200, a)).remaining, publicRemaining);
  await send('quota', 401, { token: a });
  const member = await pair();
  await request('quota', 401, member.token);
  const id = randomUUID();
  await request('analyze', 401, a, body, { id, ip: otherIp });
  await request('analyze', 403, b, body, { id });
  await request('analyze', 409, a, { ...body, inputHash: '0'.repeat(64) }, { id });
  assert.equal(calls(), 4);
  const result = await request('analyze', 200, a, body, { id });
  assert.deepEqual(result.analysis.synthesis.refs, ['F1']);
  assert.deepEqual(inputs, [input]);
  await request('analyze', 409, a, body, { id: randomUUID() });
  assert.deepEqual((await request('quota', 200, b)).remaining, publicRemaining);
  assert.equal((await send('quota', 200, { token: member.token })).remaining.standard, 10);
  assert.equal(calls(), 5);
});

test('public searches throttle new operations and preserve page ownership without invites', async t => {
  const app = await publicApp(t, { policy: { searchLimit: 2 }, count: 51, invites: [] });
  const { request, query, calls } = app;
  const a = operation(), b = operation();
  const first = await request('search', 200, a, query);
  const next = { version: 1, snapshotId: first.snapshotId, cursor: first.cursor };
  assert.ok(next.cursor);
  await request('search', 200, b, query);
  await request('search', 429, operation(), query);
  await request('search', 409, b, next);
  await request('search', 401, a, next, { ip: otherIp });
  const last = await request('search', 200, a, next);
  assert.ok(validPage(query, last, Date.now(), first));
  assert.equal(last.cursor, null);
  await request('search', 409, a, next);
  assert.equal(calls(), 8);
  await request('search', 200, operation(), query, { ip: otherIp });
  assert.equal(calls(), 12);
});

test('public model budget refuses the charge before contacting OpenAI', async t => {
  const { request, query, preview, calls } = await publicApp(t, { env: { FUNDAMENTALS_PUBLIC_BUDGET_MICROS: '1' } });
  const token = operation();
  const { body } = await preview(await request('search', 200, token, query));
  const rejected = await request('analyze', 429, token, body, { id: randomUUID() });
  assert.equal(rejected.code, 'budget_exceeded');
  assert.deepEqual((await request('quota', 200, token)).remaining, publicRemaining);
  assert.equal(calls(), 2);
});

test('public operation cannot be replayed while fetching or used after the policy changes', async t => {
  const persist = mkdtempSync(join(tmpdir(), 'perp-atlas-policy-'));
  t.after(() => rmSync(persist, { recursive: true, force: true }));
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  const app = await publicApp(t, { persist, onSearch() { started.resolve(); return done.promise; } });
  const token = operation();
  const pending = app.request('search', 200, token, app.query);
  await Promise.race([started.promise, pending]);
  try {
    await app.request('search', 409, token, app.query);
    await app.request('quota', 401, token);
    assert.equal(app.calls(), 1);
  } finally { done.resolve(); }
  const { body } = await app.preview(await pending);
  await app.stop();
  const changed = await publicApp(t, { persist, policy: { id: 'new-license' } });
  await changed.request('quota', 401, token);
  await changed.request('analyze', 409, token, body, { id: randomUUID() });
  assert.equal(changed.calls(), 0);
});

test('the same IP can request an eleventh public review after a Worker restart', async t => {
  const persist = mkdtempSync(join(tmpdir(), 'perp-atlas-public-'));
  t.after(() => rmSync(persist, { recursive: true, force: true }));
  const options = { invites: [], persist };
  const app = await publicApp(t, options);
  const { asset, bucketEnd: end } = app.query;
  const market = { start: end - 300_000, end }, review = { kind: 'market' };
  const firstId = randomUUID();
  async function prepare(token) {
    const page = await app.request('search', 200, token, { ...app.query, reviewVersion: 1 });
    const { articles, refs, coinGecko } = selectEvidence({ ...market, asset, review }, page, market);
    const input = modelInput(asset, 'en', market, articles, coinGecko, review);
    return { version: 1, locale: 'en', asset, market, review, refs,
      snapshotId: page.snapshotId, inputHash: await canonicalHash(input) };
  }
  for (let i = 0; i < 10; i++) {
    const token = operation();
    const body = await prepare(token);
    const result = await app.request('analyze', 200, token, body, { id: i === 0 ? firstId : randomUUID() });
    assert.deepEqual(result.remaining, publicRemaining);
  }
  assert.equal(app.inputs.length, 10);
  const token = operation();
  const body = await prepare(token);
  await app.stop();
  const restarted = await publicApp(t, options);
  assert.deepEqual((await restarted.request('quota', 200, token)).remaining, publicRemaining);
  const duplicate = await restarted.request('analyze', 409, token, body, { id: firstId });
  assert.equal(duplicate.code, 'duplicate_request');
  const result = await restarted.request('analyze', 200, token, body, { id: randomUUID() });
  assert.deepEqual(result.remaining, publicRemaining);
  await restarted.request('analyze', 409, token, body, { id: randomUUID() });
  assert.equal(restarted.inputs.length, 1);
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
