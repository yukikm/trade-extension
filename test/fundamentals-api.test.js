import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createMarketServer } from '../server/market-api.js';
import { openLocalCollection } from '../server/fundamentals-local.js';
import { trendInput, trendOutput, points } from './fixtures/trend-review.js';
import { canonicalHash, evaluateEvidence, evidenceWindow, modelInput, selectEvidence,
  validOutput, validPage } from '../extension/fundamentals.js';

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
const completion = value => Response.json({ status: 'completed',
  output: [{ type: 'message', status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: JSON.stringify(value) }] }] });
const success = () => completion(output);

async function start(test, { key = 'test', fetcher = success, versions = [article], exclusions = [],
  gaps = [], coveredIntervals, license = {}, overrides = {}, feed, searchMode } = {}) {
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
  const collector = feed && openLocalCollection(env, ':memory:', { now: () => clock.now, fetcher: feed });
  const server = createMarketServer({
    now: () => clock.now, fundamentalsEnv: env, pairingCode: ai, modelKey: key, explanationsEnabled: true,
    fetcher(...args) { calls.push(args); return fetcher(...args); },
    fundamentalsCollector: collector ?? {
      search(input) {
        reads.push(input);
        const { asset, bucketEnd: to, hours } = input;
        const from = to - hours * 3600000;
        return { version: 1, asset, window: { from, to }, versions, exclusions, gaps, fetchedAt: clock.now,
          ...(searchMode && { searchMode }),
          coveredIntervals: coveredIntervals ?? [{ from, to: Math.min(clock.now, to) + 1, reason: 'observed' }] };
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
  return { env, calls, reads, clock, send, pair, model, remaining, read, ask, collector };
}

test('recent-trade trends send aggregate counts once, reject private fields and share the model quota', async t => {
  const { send, calls, reads, pair, model, remaining } = await start(t, {
    fetcher:() => completion(trendOutput),
  });
  const token = await model(), id = randomUUID();
  const ask = (body, status) => send('trends', status, body, token, {id});
  await send('trends', 401, trendInput, await pair(), {id});
  await send('trends', 400, trendInput, token);
  await ask({...trendInput, points}, 400);
  await ask({...trendInput, stats:{...trendInput.stats, account:'private'}}, 400);
  await ask({...trendInput, marketContext:{covered:8, asset:'SOL'}}, 400);
  assert.equal(calls.length, 0);
  assert.equal(await remaining(token), 10);
  assert.deepEqual((await ask(trendInput, 200)).analysis, trendOutput);
  assert.equal(await remaining(token), 9);
  await ask(trendInput, 409);
  assert.equal(calls.length, 1);
  assert.equal(reads.length, 0);
  const modelRequest = JSON.parse(calls[0][1].body);
  assert.equal(modelRequest.store, false);
  assert.equal(modelRequest.text.format.strict, true);
  assert.deepEqual(JSON.parse(modelRequest.input), trendInput);
  assert.match(modelRequest.instructions, /No market or news comparison/);
});

test('trends reject unsupported counts, instructions and missing sections in the model reply', async t => {
  let output;
  const { send, model } = await start(t, { fetcher:() => completion(output) });
  const token = await model();
  for (const next of ['There were 999 trades.', 'Buy now.', 'The loss was $4.', null]) {
    output = { ...trendOutput, next };
    const result = await send('trends', 503, trendInput, token, {id:randomUUID()});
    assert.equal(result.code, 'invalid_explanation');
  }
});

async function analysis({snapshotId}) {
  const item = { ref: 'F1', articleId: article.articleId, versionHash: article.versionHash, relation: 'before' };
  const inputHash = await canonicalHash(modelInput('SOL', 'en', market, [{ ...article, ...item }]));
  return { version: 1, locale: 'en', asset: 'SOL', market, snapshotId, refs: [item], inputHash };
}

const day = 86_400_000, hour = 3_600_000;
const reviewConfig = {
  license: { provider:'cryptobriefing', historyDays:30 },
  overrides: { CRYPTOBRIEFING_KEY:'news', COINGECKO_API_KEY:'prices' },
};
function item(id, time, type = 'article', patch = {}) {
  return { id:'562d5144-8978-44d2-8ca8-' + String(id).padStart(12,'0'), version:1,
    source_type:type, timestamp:time / 1000, tickers:[{ symbol:'SOL', public_id:'cg:solana', asset_class:'crypto' }],
    headline:'Solana Foundation announces accelerator',
    short_context:'The foundation opened applications for its next early stage developer program.',
    long_context:'Never include this full article in any response.',
    ...(type === 'article' && {source_url:'https://cryptobriefing.com/article-' + id + '/'}),
    ...patch };
}

test('legacy trade clients still use exact weeks and only as-of reports in one verified assessment', async t => {
  const close = end - 8 * day, at = close + 120_000;
  const metrics = {start:close - 300_000, end:close};
  const review = {kind:'trade', action:'close', side:'short'};
  const context = {...metrics, asset:'SOL', time:at, review};
  const target = {...evidenceWindow(context).query, reviewVersion:1};
  const rows = [
    item(1, at - 7 * day - 1000), item(2, at - 7 * day),
    item(3, at, 'official', {headline:'The Solana team launches a program for developers'}),
    item(4, at + 1000, 'article', {headline:'Solana developer program expands across the country'}),
    item(5, at - 600_000, 'story', {headline:'The team announces the final award',
      story:{updated_at:new Date(at + 7 * day).toISOString()}}),
    item(6, at + 7 * day + 1000),
    item(7, at - 60_000, 'story', {story:{updated_at:null}}),
    item(8, at - 60_000, 'article', {source_url:'https://cryptobriefing.com.evil.example/news'}),
    item(9, at - 60_000, 'article', {tickers:[{symbol:'SOL',asset_class:'crypto',public_id:'cg:wrong'}]}),
  ];
  const ready = Promise.withResolvers(), lookups = [];
  const timeout = setTimeout(ready.resolve, 1000);
  t.after(() => clearTimeout(timeout));
  let overlapping;
  const synthesis = {refs:['F2'],summary:'The short exit reduced exposure as the developer program expanded. The price had already moved higher.'};
  const app = await start(t, {
    ...reviewConfig, fetcher:() => completion({synthesis}),
    async feed(url) {
      const request = new URL(url);
      lookups.push(request);
      if (lookups.length === 2) ready.resolve();
      await ready.promise;
      overlapping ??= lookups.length === 2;
      if (request.hostname === 'api.cryptobriefing.com') return Response.json(rows);
      if (request.pathname === '/api/v3/news') return Response.json([]);
      return Response.json({prices:[[close - day,90],[close,100],[at + 1000,999]],
        market_caps:[[close,0]], total_volumes:[[close - 1,50]]});
    },
  });
  const token = await app.pair(), aiToken = await app.model();
  const page = await app.send('search', 200, target, token);
  assert.ok(validPage(target, page, app.clock.now));
  // All articles fall outside at least one possible private cutoff's
  // prior week. The optional index request does not expose the fill.
  assert.equal(lookups.length, 3);
  assert.equal(lookups[2].pathname, '/api/v3/news');
  assert.equal(page.reviewDetail, true);
  assert.deepEqual(page.geckoNews, []);
  assert.ok(overlapping);
  const news = lookups.find(url => url.hostname === 'api.cryptobriefing.com');
  assert.equal(news.searchParams.get('from_date'), new Date(close - 7 * day).toISOString().slice(0,10));
  assert.equal(news.searchParams.get('to_date'), new Date(close + 7 * day).toISOString().slice(0,10));
  assert.equal(news.searchParams.get('public_id'),'cg:solana');
  assert.equal(news.searchParams.has('source'),false);
  assert.equal(lookups.find(url => url !== news).searchParams.get('to'), String((close + hour + 7 * day) / 1000));
  assert.equal(page.tradeReview,true);
  const s = selectEvidence(context, {...page,tradeReview:undefined}, metrics);
  assert.equal(s.reason,null);
  assert.deepEqual(s.articles.map(a => a.type),['article','official']);
  assert.equal(s.articles[0].url, rows[1].source_url);
  assert.equal(s.articles[1].url,null);
  assert.deepEqual(s.followUp.map(a => a.headline), [rows[3].headline,rows[4].headline]);
  assert.equal(s.coinGecko.current.priceUsd,100);
  assert.equal(s.coinGecko.current.marketCapUsd,null);
  assert.equal(s.coinGecko.current.volume24hUsd,null);
  assert.equal(s.coinGecko.previous.priceUsd,90);
  const input = modelInput('SOL','en',metrics,s.articles,s.coinGecko,review);
  const request = {version:1, locale:'en', asset:'SOL', market:metrics, review, refs:s.refs,
    snapshotId:page.snapshotId, inputHash:await canonicalHash(input)};
  for (const patch of [{review:{...review,amount:123}}, {review:{...review,action:'execute'}},
    {market:{...metrics,start:close - 1}}, {market:{...metrics,account:'private'}}])
    await app.ask(aiToken,{...request,...patch},400);
  await app.ask(aiToken,{...request,review:{...review,side:'long'}},409);
  assert.equal(app.calls.length,0);
  assert.deepEqual((await app.ask(aiToken,request,200)).analysis,{synthesis});
  const body = JSON.parse(app.calls[0][1].body);
  assert.deepEqual(JSON.parse(body.input),input);
  assert.doesNotMatch(body.input,/across the country|final award|Never include|https:|999|562d5144/);
  assert.ok(!body.input.includes(String(at)));
  assert.equal(validOutput(input, {synthesis:{...synthesis,refs:['F3']}}),false);
  assert.equal(validOutput(input, {synthesis:{...synthesis,summary:'Buy now!'}}),false);
  assert.equal(validOutput(input, {synthesis:{...synthesis,summary:'Guaranteed profit from this trade.'}}),false);
  assert.equal(app.calls.length,1);
});

test('a trade assessment binds both periods to the saved search and generates a separate retrospective once', async t => {
  const close = end - 8 * day, time = close + 123_456;
  const market = {start:close - 300_000, end:close};
  const review = {kind:'trade', action:'open', side:'long'};
  const context = {...market,asset:'SOL',time,review};
  const query = {...evidenceWindow(context).query,reviewVersion:1};
  const reports = [item(1,close - hour),
    item(2,close + 2 * hour,'article',{headline:'Solana developer grant applications have closed',
      short_context:'The foundation said it would no longer take applications this year and would choose a winner within two months.'})];
  const prices = [[close - day,90],[close,100],[close + day,110],[close + 7 * day,95]];
  const synthesis = {
    refs:['F1'],summary:'The developer program offered support for the long entry alongside rising prices.',
    retrospective:{refs:['L1'],summary:'Applications closed later. The initial price rise reversed.'},
  };
  const app = await start(t,{
    ...reviewConfig,fetcher:() => completion({synthesis}),
    feed:url => Response.json(new URL(url).hostname === 'api.cryptobriefing.com' ? reports : {prices}),
  });
  const page = await app.send('search',200,query,await app.pair());
  assert.ok(validPage(query,page,app.clock.now));
  assert.equal(page.tradeReview,true);
  assert.deepEqual(page.coinGeckoAfter.map(row => row.priceUsd),[110,95]);
  const s = selectEvidence(context,page,market);
  assert.equal(s.reason,null);
  const input = modelInput('SOL','en',market,s.articles,s.coinGecko,review,s.archive,s.retrospective);
  assert.deepEqual(input.articles.map(a => a.headline),[reports[0].headline]);
  assert.deepEqual(input.retrospective.articles.map(a => a.headline),[reports[1].headline]);
  assert.deepEqual(input.retrospective.coinGecko,page.coinGeckoAfter);
  const request = {version:1,locale:'en',asset:'SOL',market,review,tradeReview:true,refs:s.refs,
    snapshotId:page.snapshotId,inputHash:await canonicalHash(input)};
  const ai = await app.model();
  await app.ask(ai,{...request,coinGeckoAfter:page.coinGeckoAfter},400);
  const missing = modelInput('SOL','en',market,[],s.coinGecko,review,s.archive,s.retrospective);
  await app.ask(ai,{...request,refs:[],inputHash:await canonicalHash(missing)},409);
  const altered = {...input,retrospective:{...input.retrospective,coinGecko:null}};
  await app.ask(ai,{...request,inputHash:await canonicalHash(altered)},409);
  assert.equal(app.calls.length,0);
  assert.deepEqual((await app.ask(ai,request,200)).analysis,{synthesis});
  assert.equal(app.calls.length,1);
  const body = JSON.parse(app.calls[0][1].body);
  assert.deepEqual(JSON.parse(body.input),input);
  assert.ok(!body.input.includes(String(time)));
  assert.doesNotMatch(body.input,/Never include|https:|562d5144/);
});

test('review snapshots preserve each available source when no spot candle or comparison sample exists', async t => {
  for (const failure of ['news','market','empty','both']) {
    const metrics = {start:market.start,end};
    const review = {kind:'market'};
    const newsMissing = failure !== 'market';
    const synthesis = {refs:newsMissing ? [] : ['F1'], summary:newsMissing
      ? 'No relevant reports were supplied. A single observation cannot establish direction.'
      : 'The developer program could attract new applications. Market data is unavailable.'};
    const app = await start(t, {
      ...reviewConfig, fetcher:() => completion({synthesis}),
      feed(url) {
        const news = new URL(url).hostname === 'api.cryptobriefing.com';
        if (failure === 'both' || failure === (news ? 'news' : 'market')) return new Response(null,{status:429});
        return Response.json(news ? failure === 'empty' ? [] : [item(1,end - 1000)] : {prices:[[end,100]]});
      },
    });
    const page = await app.send('search',200,{...query,reviewVersion:1},await app.pair());
    const selection = selectEvidence({...metrics,asset:'SOL',review},page,metrics);
    const {articles,coinGecko,refs,reason,warning} = selection;
    if (failure === 'both') {
      assert.equal(reason,'no_price');
      assert.equal(app.calls.length,0);
      continue;
    }
    assert.equal(reason,null);
    assert.equal(warning, failure === 'empty' ? 'no_articles' : newsMissing ? 'gap' : 'coin_gecko');
    assert.equal(articles.length,newsMissing ? 0 : 1);
    if (newsMissing) assert.equal(coinGecko.previous,null);
    else assert.equal(coinGecko,null);
    const input = modelInput('SOL','en',metrics,articles,coinGecko,review);
    const result = await app.ask(await app.model(),{version:1,asset:'SOL',locale:'en',market:metrics,review,
      snapshotId:page.snapshotId,refs,inputHash:await canonicalHash(input)},200);
    assert.deepEqual(result.analysis,{synthesis});
  }
});

test('legacy trade selection preserves fractional Crypto Briefing timestamps within a millisecond', async t => {
  const metrics = {start:market.start,end};
  const review = {kind:'trade',side:'long',action:'open'};
  const context = {asset:'SOL',...metrics,time:end + 347,subMs:'277',review};
  const target = {...evidenceWindow(context).query,reviewVersion:1};
  const reports = [
    item(1,end - 30_000),
    item(2,end,'story',{timestamp:end / 1000 + 0.347277,
      story:{updated_at:new Date(end).toISOString().replace('.000Z','.347277Z')}}),
    item(3,end,'official',{timestamp:end / 1000 + 0.347278}),
  ];
  const app = await start(t, {
    ...reviewConfig, feed:url => Response.json(new URL(url).hostname === 'api.cryptobriefing.com'
      ? reports : {prices:[[end,100]]}),
  });
  const page = await app.send('search',200,target,await app.pair());
  assert.ok(validPage(target,page,app.clock.now));
  const s = selectEvidence(context,{...page,tradeReview:undefined},metrics);
  assert.equal(s.reason,null);
  assert.deepEqual(s.articles.map(a => a.type),['article','story']);
  assert.match(s.articles[1].createdAt,/\.347277Z$/);
  assert.deepEqual(s.followUp.map(a => a.type),['official']);
  assert.match(s.followUp[0].createdAt,/\.347278Z$/);
});

test('on-demand searches query the selected ticker afresh and analyze the confirmed reported edition', async t => {
  const minute = 60_000, asset = '1000PEPE';
  const iso = offset => new Date(end - offset * minute).toISOString();
  const first = { id: 11, source: 'benzinga', symbols: [asset + 'USD'], url: article.url,
    created_at: iso(21), updated_at: iso(21), headline: '<b>1000PEPE</b> adopted for payments',
    summary: 'The company said it will use the network for payments for all of its merchants in the United States.' };
  const pause = { ...first, id: 12, created_at: iso(14), updated_at: iso(14), url: article.url + '/pause',
    headline: '1000PEPE withdrawals suspended',
    summary: 'The exchange said it had suspended withdrawals while it completed maintenance on its own systems.' };
  const correction = { ...first, updated_at: iso(9), headline: '1000PEPE payments launch corrected',
    summary: 'The company said it had made no plans to use the network for payments for any of its merchants in the United States.' };
  let news = [first, pause];
  const upstream = [];
  const events = [
    { ...output.events[0], summary: 'A company adopted the asset for payments.' },
    { ...output.events[0], ref: 'F2', channel: 'liquidity', effect: 'negative', summary: 'An exchange paused withdrawals.' },
  ];
  const { pair, model, send, ask, calls, clock } = await start(t, {
    license: { symbols: [asset] }, overrides: { APCA_API_KEY_ID: 'offline', APCA_API_SECRET_KEY: 'offline' },
    feed(url) { upstream.push(new URL(url)); return Response.json({ news }); },
    fetcher: () => completion({ events, focus: 'price' }),
  });
  assert.equal(upstream.length, 0);

  const metrics = { ...market, start: end - 15 * minute, end: end - 10 * minute, pool: 'gt:1000PEPE:solana:pool' };
  const context = { asset, start: metrics.start, end: metrics.end, time: metrics.end + 1234 };
  const token = await pair();
  const query = evidenceWindow(context).query;
  const snapshot = await send('search', 200, query, token);
  assert.equal(snapshot.searchMode, 'on_demand');
  assert.deepEqual(snapshot.coveredIntervals, []);
  assert.equal(snapshot.versions.length, 2);
  assert.equal(snapshot.expiresAt, clock.now + 300000);
  assert.equal(upstream.length, 1);
  assert.equal(upstream[0].searchParams.get('symbols'), asset + 'USD');
  assert.equal(upstream[0].searchParams.get('start'), new Date(query.bucketEnd - query.hours * 3600000).toISOString());
  assert.equal(upstream[0].searchParams.get('end'), new Date(query.bucketEnd).toISOString());
  const { reason, articles, refs } = selectEvidence(context, snapshot, metrics);
  assert.equal(reason, null);
  assert.deepEqual(articles.map(v => [v.headline, v.relation]), [
    ['1000PEPE adopted for payments', 'before'], [pause.headline, 'inside'],
  ]);
  const input = modelInput(asset, 'en', metrics, articles);
  assert.equal(input.evidenceBasis, 'reported_dates');
  const result = await ask(await model(), { version: 1, asset, locale: 'en', market: metrics,
    snapshotId: snapshot.snapshotId, refs, inputHash: await canonicalHash(input) }, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(JSON.parse(calls[0][1].body).input), input);
  assert.deepEqual(evaluateEvidence(input, result.analysis), {
    verdict: 'aligned', support: ['F1'], counter: [], background: ['F2'], unknown: [], neutral: [],
  });
  assert.equal(result.remaining.standard, 9);
  news = [correction, pause];
  const refreshed = await send('search', 200, query, token);
  assert.equal(upstream.length, 2);
  assert.notEqual(refreshed.snapshotId, snapshot.snapshotId);
  assert.ok(refreshed.versions.some(v => v.headline === correction.headline));
  assert.ok(!refreshed.versions.some(v => v.headline === '1000PEPE adopted for payments'));
  const selected = selectEvidence(context, refreshed, metrics);
  assert.ok(!selected.articles.some(v => v.articleId === '11'));
});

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

test('a deletion overrides an AI-only error and blocks stale records before any page is returned', async t => {
  const exclusions = [];
  const { env, model, pair, read, ask, calls, remaining, send } = await start(t, { exclusions });
  const user = await model();
  const request = await analysis(await read(await pair()));
  env.FUNDAMENTALS_DELETIONS = '["11"]';
  env.FUNDAMENTALS_AI = '0';
  assert.equal((await ask(user, request, 409)).code, 'stale_snapshot');
  // Even a newly paired client must not receive old data from a lagging feed.
  await send('search', 409, query, await pair());
  env.FUNDAMENTALS_DELETIONS = '["150"]';
  for (let id = 101; id <= 150; id++) exclusions.push({ articleId: String(id),
    knownAt: new Date(end).toISOString(), reason: 'out_of_scope' });
  await send('search', 409, query, await pair());
  env.FUNDAMENTALS_DELETIONS = '[]';
  exclusions.length = 0;
  const fresh = await read(await pair());
  assert.equal(fresh.model, null);
  assert.equal((await ask(user, await analysis(fresh), 403)).code, 'feature_disabled');
  assert.equal(calls.length, 0);
  assert.equal(await remaining(user), 10);
});

test('matching hashes cannot omit required evidence, ignore a gap or hide an unverified revision on the next page', async t => {
  const other = { ...article, articleId: '12', versionHash: 'b'.repeat(64), url: article.url + '/2' };
  const versions = [article, other], gaps = [], exclusions = [];
  const coveredIntervals = [{ from: end - 86400000, to: end + 1, reason: 'observed' }];
  const { model, send, pair, read, ask, calls, remaining } = await start(t, { versions, gaps, exclusions, coveredIntervals });
  const user = await model(), token = await pair();
  const reject = async () => ask(user, await analysis(await read(token)), 409);
  await reject(); // F2 is missing even though the supplied hash matches F1.
  versions[1] = { ...other, summary: 'a'.repeat(321) };
  await reject(); // An ineligible preceding story blocks the whole request.
  versions.pop();
  coveredIntervals[0].from++;
  await reject(); // Missing coverage cannot be treated as an empty, successful poll.
  coveredIntervals[0].from--;
  gaps.push({ from: end, to: end + 1, reason: 'interrupted' });
  await reject();
  gaps.pop();
  for (let i = 0; i < 50; i++) exclusions.push({ articleId: String(100 + i), knownAt: new Date(end).toISOString(),
    reason: i === 49 ? 'unverified' : 'out_of_scope' });
  const { snapshotId, cursor } = await read(token);
  const request = await analysis({ snapshotId });
  await ask(user, request, 409);
  await send('search', 200, { version: 1, snapshotId, cursor }, token);
  await ask(user, request, 409);
  assert.equal(calls.length, 0);
  assert.equal(await remaining(user), 10);
});

test('a five-minute bar can match a private fill after the hour without admitting omitted evidence or future gaps', async t => {
  const day = 86_400_000;
  const updatedAt = new Date(end - day).toISOString().replace('.000Z', '.000001Z');
  const observedAt = new Date(end - day + 1).toISOString();
  const early = { ...article, articleId: '12', versionHash: 'b'.repeat(64), url: article.url + '/2',
    createdAt: updatedAt, updatedAt, observedAt, versionAvailableAt: observedAt };
  const versions = [early, article];
  const exclusions = [{ articleId: '13', reason: 'unverified',
    knownAt: new Date(end).toISOString().replace('.000Z', '.000002Z') }];
  const gaps = [{ from: end + 1, to: end + 20, reason: 'interrupted' }];
  const { model, send, pair, ask, calls, remaining } = await start(t, { versions, exclusions, gaps });
  const user = await model(), token = await pair();
  const request = async () => analysis(await send('search', 200, { ...query, bucketEnd: end + 3600000 }, token));
  // Only a sub-millisecond interval exists after the early article expires
  // and before the later exclusion becomes known.
  await ask(user, await request(), 200);
  exclusions[0].knownAt = new Date(end).toISOString().replace('.000Z', '.000001Z');
  await ask(user, await request(), 409);
  exclusions.pop();
  gaps[0] = { from: end - day, to: end - day + 2, reason: 'interrupted' };
  await ask(user, await request(), 200);
  gaps[0] = { from: end - day, to: end - day + 300000, reason: 'interrupted' };
  await ask(user, await request(), 409);
  assert.equal(calls.length, 2);
  assert.equal(await remaining(user), 8);
});

test('snapshot expiration and AI unpair abort in-flight analysis without refunding a dispatched request', async t => {
  let started;
  const { pair, model, read, ask, send, remaining, calls, clock } = await start(t, {
    fetcher(url, { signal }) {
      started.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  });
  const token = await pair(), user = await model();
  for (const expire of [true, false]) {
    started = Promise.withResolvers();
    const pending = ask(user, await analysis(await read(token)), expire ? 409 : 401);
    await Promise.race([pending, started.promise]);
    if (expire) {
      clock.now += 300000;
      await read(token);
    } else await send('/unpair', 200, {}, user);
    await pending;
  }
  assert.equal(calls.length, 2);
  assert.equal(await remaining(await model()), 8);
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

test('on-demand continuation retains the query mode without another search and expires from retrieval', async t => {
  const exclusions = Array.from({ length: 51 }, (_, i) => ({ articleId: String(i + 100),
    knownAt: new Date(end - 24 * 3600000).toISOString(), reason: 'out_of_scope' }));
  const { send, pair, read, clock, reads } = await start(t, { versions: [], exclusions,
    searchMode: 'on_demand', coveredIntervals: [], license: { retentionMs: 300000 } });
  const token = await pair();
  const first = await read(token);
  assert.equal(first.searchMode, 'on_demand');
  assert.equal(first.expiresAt, clock.now + 300000);
  const last = await send('search', 200,
    { version: 1, snapshotId: first.snapshotId, cursor: first.cursor }, token);
  assert.equal(last.searchMode, 'on_demand');
  assert.deepEqual(last.coveredIntervals, []);
  assert.equal(last.exclusions.length, 1);
  assert.equal(reads.length, 1);
  assert.notEqual((await read(token)).snapshotId, first.snapshotId);
  assert.equal(reads.length, 2);
});

for (const revoke of ['unpair', 'pair']) {
  test('search session ' + revoke + ' aborts every in-flight provider query', async t => {
    const started = Promise.withResolvers();
    let calls = 0, aborted = 0;
    const { send, pair } = await start(t, {
      overrides: { APCA_API_KEY_ID: 'offline', APCA_API_SECRET_KEY: 'offline' },
      feed(url, { signal }) {
        if (++calls === 2) started.resolve();
        return new Promise((_, reject) => signal.addEventListener('abort', () => {
          aborted++;
          reject(signal.reason);
        }, { once: true }));
      },
    });
    const token = await pair();
    const requests = [send('search', 401, query, token), send('search', 401, query, token)];
    await Promise.race([started.promise, ...requests]);
    if (revoke === 'unpair') await send('unpair', 200, {}, token);
    else await pair();
    await Promise.all(requests);
    assert.equal(calls, 2);
    assert.equal(aborted, 2);
  });
}

test('the selected candle is the exchange return even when spot moves the other way', async t => {
  const review = {kind:'candle'};
  const target = {...query, reviewVersion:1};
  const synthesis = {refs:['F1'],summary:'The perpetual candle fell while spot rose.'};
  const app = await start(t, {
    ...reviewConfig, fetcher:() => completion({synthesis}),
    feed:url => Response.json(new URL(url).hostname === 'api.cryptobriefing.com'
      ? [item(1,end-60000)] : {prices:[[end,100]]}),
  });
  const search = await app.pair(), ai = await app.model();
  for (const [venue, expected] of [
    [{basis:'trade', unit:'USD', change:'-0.06', spread:'-0.14'}, /selected perpetual candle .* fell/],
    [{basis:'oracle', unit:'USD', change:'0', spread:null}, /selected oracle candle .* was flat/],
    [null, /Omit any discussion of the exchange return or its availability/],
  ]) {
    const metrics = {...market, venue, price:'0.06'};
    const page = await app.send('search',200,target,search);
    const {articles, coinGecko, refs} = selectEvidence({asset:'SOL',...metrics,review},page,metrics);
    const input = modelInput('SOL','en',metrics,articles,coinGecko,review);
    await app.ask(ai,{version:1,asset:'SOL',locale:'en',market:metrics,review,
      snapshotId:page.snapshotId,refs,inputHash:await canonicalHash(input)},200);
    const prompt = JSON.parse(app.calls.at(-1)[1].body).instructions;
    assert.match(prompt,expected);
    assert.match(prompt,/separate spot pool rose/);
  }
});
