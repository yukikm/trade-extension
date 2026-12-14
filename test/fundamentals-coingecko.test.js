import test from 'node:test';
import assert from 'node:assert/strict';
import { createFundamentalsGate, digest } from '../server/fundamentals-api.js';
import { openLocalCollection, sqliteAdapter } from '../server/fundamentals-local.js';

const hour = 3_600_000;
const end = Date.UTC(2026, 0, 2, 10);
const at = end - 20 * 60_000;
const query = { version: 1, asset: 'SOL', bucketEnd: end, hours: 25 };
const license = {
  scope: 'local', id: 'fixture', holder: 'test', verifiedAt: 1, expiresAt: end + hour,
  provider: 'cryptobriefing', historyDays: 30,
  rights: ['fetch','process','store','display','externalAI','translate','derivatives','retention'],
  delayMs: 0, retentionMs: 300_000, requestsPerDay: 100, requestMicros: 1, dailyMicros: 100, searchLimit: 12,
};
const article = i => ({
  id: '562d5144-8978-44d2-8ca8-' + String(i).padStart(12, '0'), source_type: 'article', version: 1,
  timestamp: at / 1000 - 600 - i, tickers: [{ symbol: 'SOL', asset_class: 'crypto', public_id: 'cg:solana' }],
  source_url: 'https://cryptobriefing.com/solana-test/', headline: 'Solana adopted for payments',
  short_context: 'The company said it will use the network for payments for all of its merchants in the United States.',
});
const past = at - 24 * hour;
const data = {
  prices: [[at, 200], [past, 150]], market_caps: [[past, 1e12], [at, 1.2e12]],
  total_volumes: [[at, 3000], [past, 0]],
};
const expected = [
  { at: past, priceUsd: 150, marketCapUsd: 1e12, volume24hUsd: 0 },
  { at, priceUsd: 200, marketCapUsd: 1.2e12, volume24hUsd: 3000 },
];

function setup(t, { overrides, count = 1, read = () => Response.json(data), now = () => at, report = article } = {}) {
  const calls = [];
  const env = { FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1', FUNDAMENTALS_LICENSE: JSON.stringify(license),
    CRYPTOBRIEFING_KEY: 'article-fixture', COINGECKO_API_KEY: 'market-fixture', ...overrides };
  const collection = openLocalCollection(env, ':memory:', { now, fetcher(href, init) {
    const url = new URL(href);
    calls.push({ url, init });
    if (url.hostname !== 'api.cryptobriefing.com') return read(init, url);
    const after = url.searchParams.get('after');
    const first = after ? Number(after.slice(-12)) + 1 : 0;
    return Response.json(Array.from({ length: Math.min(count - first, Number(url.searchParams.get('limit'))) },
      (_, i) => report(first + i)));
  } });
  t.after(() => collection.close());
  async function session({ modelKey = 'model-fixture', eligible = true } = {}) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const gate = createFundamentalsGate({ env, scope: 'local', ...sqliteAdapter(db), now, modelKey, usage: {},
      canAnalyze: () => eligible, search: collection.search, pending: new Map(), schedule() {},
      invites: () => new Map([['invite', 'user']]) });
    const origin = 'test';
    const { token } = await gate.handle({ action: 'pair', id: 'invite', source: 'local', origin });
    return (input = query) => gate.handle({ action: 'search', id: digest(token), origin, input,
      signal: new AbortController().signal });
  }
  return { calls, search: collection.search, session };
}

test('one uncached CoinGecko history per new search, bound to the same coin and confirmation across pages', async t => {
  const { calls, session } = setup(t, { count: 51 });
  const search = await session();
  const first = await search();
  assert.deepEqual(first.coinGecko, expected);
  assert.equal(first.versions.length, 50);
  assert.equal(calls.length, 4);
  for (const call of calls.slice(0, 3)) {
    assert.equal(call.url.searchParams.get('public_id'), 'cg:solana');
    assert.deepEqual(call.init.headers, { 'X-API-Key': 'article-fixture' });
  }
  const { url, init } = calls[3];
  assert.equal(url.origin + url.pathname, 'https://pro-api.coingecko.com/api/v3/coins/solana/market_chart/range');
  assert.deepEqual(Object.fromEntries(url.searchParams), { vs_currency: 'usd',
    from: String((end - 28 * hour) / 1000), to: String(at / 1000) });
  assert.deepEqual(init.headers, { 'x-cg-pro-api-key': 'market-fixture' });
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.cache, 'no-store');
  const last = await search({ version: 1, snapshotId: first.snapshotId, cursor: first.cursor });
  assert.deepEqual(last.coinGecko, expected);
  assert.equal(last.cursor, null);
  assert.equal(calls.length, 4);
  assert.notEqual((await search()).snapshotId, first.snapshotId);
  assert.equal(calls.length, 8);
});

test('explicit CoinGecko Pro and Demo credentials take precedence over the generic alias', async t => {
  for (const pro of [true, false]) {
    const overrides = { COINGECKO_DEMO_API_KEY: 'demo', COINGECKO_PRO_API_KEY: pro ? 'pro' : '' };
    const { search, calls } = setup(t, { overrides });
    assert.deepEqual((await search(query)).coinGecko, expected);
    assert.equal(calls[1].url.hostname, pro ? 'pro-api.coingecko.com' : 'api.coingecko.com');
    assert.deepEqual(calls[1].init.headers, pro ? { 'x-cg-pro-api-key': 'pro' } : { 'x-cg-demo-api-key': 'demo' });
  }
});

test('historical searches never extend beyond the selected UTC bucket even when newer data exists', async t => {
  const now = () => end + 60_000;
  const { calls, search } = setup(t, { now });
  assert.deepEqual((await search(query)).coinGecko, expected);
  assert.equal(calls[1].url.searchParams.get('to'), String(end / 1000));
  const future = { prices: [[end + 1, 1]], market_caps: [[end + 1, 1]], total_volumes: [[end + 1, 1]] };
  const late = setup(t, { now, read: () => Response.json(future) });
  assert.equal((await late.search(query)).coinGecko, null);
});

test('one hourly review read covers both weeks and isolates later observations on the first page', async t => {
  const bucketEnd = end - 8 * 24 * hour;
  const target = {...query, bucketEnd, reviewVersion:1};
  const prices = Array.from({length:343}, (_, i) => [bucketEnd + (169 - i) * hour, 500 - i]);
  const lastAt = bucketEnd + 168 * hour;
  const {session, calls} = setup(t, { count:51,
    report:i => ({...article(i),timestamp:(bucketEnd - hour) / 1000 - i}),
    read:() => Response.json({prices,market_caps:[[lastAt,1000]],total_volumes:[[lastAt - 1,999],[lastAt,0]]}),
  });
  const search = await session();
  const page = await search(target);
  assert.equal(page.tradeReview,true);
  assert.equal(page.coinGeckoWeek.length,144);
  assert.equal(page.coinGecko.length,29);
  assert.equal(page.coinGecko.at(-1).at,bucketEnd);
  assert.equal(page.coinGeckoAfter.length,168);
  assert.deepEqual(page.coinGeckoAfter[0],{at:bucketEnd + hour,priceUsd:332,marketCapUsd:null,volume24hUsd:null});
  assert.deepEqual(page.coinGeckoAfter.at(-1),{at:lastAt,priceUsd:499,marketCapUsd:1000,volume24hUsd:0});
  const last = await search({version:1,snapshotId:page.snapshotId,cursor:page.cursor});
  assert.equal(last.tradeReview,undefined);
  assert.equal(last.coinGeckoAfter,undefined);
  assert.deepEqual(last.coinGecko,page.coinGecko);
  assert.equal(calls.length,2);
  assert.deepEqual(Object.fromEntries(calls[0].url.searchParams),{vs_currency:'usd', interval:'hourly',
    from:String((bucketEnd - 172 * hour)/1000),to:String(lastAt/1000)});
});

test('unfinished review windows stop at retrieval and corrupt later rows leave prior prices intact', async t => {
  const now = () => end + 60_000;
  for (const corrupt of [false,true]) {
    const {session,calls} = setup(t,{now,read:() => Response.json({...data,
      prices:[...data.prices,[now(),210],[now() + 1,999],...(corrupt ? [[now(),211]] : [])]})});
    const page = await (await session())({...query,reviewVersion:1});
    assert.equal(calls[0].url.searchParams.get('to'),String(now()/1000));
    assert.deepEqual(page.coinGecko,expected);
    assert.deepEqual(page.coinGeckoAfter,corrupt ? undefined : [
      {at:now(),priceUsd:210,marketCapUsd:null,volume24hUsd:null}]);
  }
});

test('no additional market request without a key, AI access or articles', async t => {
  for (const options of [{ overrides: { COINGECKO_API_KEY: '' } }, { overrides: { FUNDAMENTALS_AI: '0' } },
    { count: 0 }, { eligible: false }, { modelKey: '' }]) {
    const { calls, session } = setup(t, options);
    const search = await session(options);
    await assert.rejects(search({ ...query, skipCoinGecko: true }), { status: 400 });
    assert.equal('coinGecko' in await search(), false);
    assert.equal(calls.length, 1);
  }
});

test('review history is independent of news availability and model access, and still respects the daily cap', async t => {
  const old = at - 40 * 86_400_000;
  const target = {...query, reviewVersion:1, bucketEnd:end - 40 * 86_400_000};
  const {session,calls} = setup(t, {
    overrides:{FUNDAMENTALS_LICENSE:JSON.stringify({...license, requestsPerDay:1})},
    read:() => Response.json({prices:[[old,10]], market_caps:[[old,100]], total_volumes:[[old,0]]}),
  });
  const search = await session({modelKey:''});
  const page = await search(target);
  assert.equal(page.model,null);
  assert.equal(page.gaps[0].reason,'archive_limit');
  assert.deepEqual(page.coinGecko,[{at:old,priceUsd:10,marketCapUsd:100,volume24hUsd:0}]);
  assert.equal(calls.length,1);
  assert.equal(calls[0].url.hostname,'pro-api.coingecko.com');
  assert.equal((await search(target)).coinGecko,null);
  assert.equal(calls.length,1);
});

test('a live review clips news at today and never includes reports after retrieval', async t => {
  const published = new Date(at).toISOString();
  const row = {title:'<b>Solana</b> &amp; payments', type:'news', related_coin_ids:['solana'],
    url:'https://publisher.example/news?utm_source=cg#anchor', source_name:'Publisher', posted_at:published};
  const {session,calls} = setup(t, {count:0, read:(_, url) => url.pathname === '/api/v3/news' ?
    Response.json([row, row, ...[
      {posted_at:new Date(at + 1).toISOString()}, {posted_at:new Date(end - 169 * hour - 1).toISOString()},
      {posted_at:published.replace('.000Z','.0001Z')}, {posted_at:'2026-02-31T15:15:00Z'},
      {updated_at:new Date(at - 1).toISOString()}, {type:'guide'}, {related_coin_ids:['wrong']},
      {url:'https://example.org/redirect?target=invalid'}, {url:'https://untrusted@example.org/foo'},
      {url:'javascript:alert(0)'}, {url:'https://example.org/%2f%2fexample.org'},
      {title:'x'.repeat(321)}, {source_name:''},
      {url:'https://example.org/duplicate'}, {url:'https://example.org/duplicate',title:'Conflict'},
    ].map(patch => ({...row, ...patch}))]) : Response.json(data)});
  const search = await session();
  const page = await search({...query,reviewVersion:1});
  assert.deepEqual(page.coinGecko,expected);
  assert.equal(calls.length,3);
  assert.deepEqual(page.geckoNews, [{ title:'Solana & payments', url:'https://publisher.example/news',
    source:'Publisher', publishedAt:at }]);
  assert.deepEqual(page.versions,[]);
  const {url,init} = calls[2];
  assert.equal(url.origin + url.pathname,'https://pro-api.coingecko.com/api/v3/news');
  assert.deepEqual(Object.fromEntries(url.searchParams),{coin_id:'solana',type:'news',per_page:'20',page:'1'});
  assert.deepEqual(init.headers,{'x-cg-pro-api-key':'market-fixture'});
  assert.equal(init.cache,'no-store');
  assert.equal(init.redirect,'manual');
  assert.equal(init.credentials,'omit');
  const news = calls.find(c => c.url.hostname === 'api.cryptobriefing.com').url;
  assert.equal(news.searchParams.get('to_date'),new Date(at).toISOString().slice(0,10));
  assert.equal(news.searchParams.get('from_date'),new Date(end - 169 * hour).toISOString().slice(0,10));
  assert.equal(page.gaps[0].from,at + 1);
});

test('weekly prices and supplemental headlines are display-only fields on the first review page', async t => {
  const old = end - 168 * hour;
  const {session,calls} = setup(t, {count:51, read:(_,url) => Response.json(url.pathname === '/api/v3/news' ?
    [] : {...data,prices:[...data.prices,[old,120]]})});
  const search = await session();
  const first = await search({...query,reviewVersion:1});
  assert.deepEqual(first.coinGecko,expected);
  assert.deepEqual(first.coinGeckoWeek,[{at:old,priceUsd:120,marketCapUsd:null,volume24hUsd:null}]);
  assert.deepEqual(first.geckoNews,[]);
  assert.equal(calls[0].url.searchParams.get('from'),String((end - 172 * hour) / 1000));
  assert.equal(calls[0].url.searchParams.get('interval'),'hourly');
  const last = await search({version:1,snapshotId:first.snapshotId,cursor:first.cursor});
  assert.equal(last.versions.length,1);
  assert.deepEqual(last.coinGecko,expected);
  assert.equal('coinGeckoWeek' in last,false);
  assert.equal('geckoNews' in last,false);
  assert.equal(calls.length,3);
});

test('a primary report inside every possible prior week avoids the supplemental lookup', async t => {
  const {calls,search} = setup(t,{report:i => ({...article(i),timestamp:(end - hour) / 1000})});
  const page = await search({...query,reviewVersion:1});
  assert.equal(calls.length,2);
  assert.equal(page.versions.length,1);
  assert.equal('geckoNews' in page,false);
});

test('a dated edit to an indexed headline needs a valid revision within the selection bucket', async t => {
  const change = time => ({title:'Edited', type:'news', source_name:'Example', related_coin_ids:['solana'],
    url:'https://publisher.example/article/' + time, posted_at:new Date(at - hour).toISOString(),
    updated_at:new Date(time).toISOString()});
  const {search} = setup(t,{count:0,read:(_,url) => Response.json(url.pathname === '/api/v3/news' ?
    [change(at - hour - 1),change(at),change(at + 1)] : data)});
  const result = await search({...query,reviewVersion:1});
  assert.deepEqual(result.geckoNews.map(row => row.revisedAt), [at]);
});

test('supplemental headlines honor historical, provider-delay and archive cutoffs', async t => {
  const row = {title:'News', type:'news', related_coin_ids:['solana'], source_name:'Publisher'};
  const target = {...query,reviewVersion:1};
  for (const [now,through] of [[end + 2 * hour,end], [at,at - hour]]) {
    const first = Math.floor(now / 86400000) * 86400000;
    const policy = {...license, delayMs:hour, historyDays:1, expiresAt:now + hour};
    const {search} = setup(t, {count:0, now:() => now, overrides:{FUNDAMENTALS_LICENSE:JSON.stringify(policy)},
      read:(_,url) => Response.json(url.pathname !== '/api/v3/news' ? data :
        [first - 1,first,through,through + 1].map(ms => ({...row, url:'https://publisher.example/' + ms,
          posted_at:new Date(ms).toISOString()})))});
    const page = await search(target);
    assert.deepEqual(page.geckoNews.map(item => item.publishedAt),[through,first]);
  }
});

test('supplemental news shares the daily cap and never calls the demo host or reimports deleted items', async t => {
  const target = {...query,reviewVersion:1};
  for (const overrides of [{COINGECKO_DEMO_API_KEY:'demo'}, {FUNDAMENTALS_DELETIONS:JSON.stringify([article(0).id])},
    {FUNDAMENTALS_LICENSE:JSON.stringify({...license, requestsPerDay:1})}]) {
    const {calls,search} = setup(t,{overrides,count:0});
    const result = await search(target);
    assert.equal(calls.length,2);
    assert.deepEqual(result.coinGecko,expected);
    assert.ok(result.geckoNews == null);
  }
});

test('failed or malformed supplemental news cannot erase verified market data or primary reports', async t => {
  for (const response of [new Response(null,{status:429}), Response.redirect('https://example.org'),
    Response.json({}), Response.json(Array(21).fill(null)), new Response('x'.repeat(262145))]) {
    const {calls,search} = setup(t,{read:(_,url) => url.pathname === '/api/v3/news' ? response : Response.json(data)});
    const page = await search({...query,reviewVersion:1});
    assert.equal(calls.length,3);
    assert.equal(page.geckoNews,null);
    assert.deepEqual(page.coinGecko,expected);
    assert.equal(page.versions.length,1);
  }
});

test('market failure or inconsistent observations preserve the articles and mark history unavailable', async t => {
  const invalid = [
    { prices: [] }, { prices: [[past, 1], [past, 2]] }, { prices: [[at + 1, 5], [past, 2]] },
    { prices: [[at, '1'], [past, 2]] }, { market_caps: [[past, 0], [at, 1]] },
    { total_volumes: [[past, -1], [at, 2]] }, { market_caps: [[past, 1], [at - 1, 2]] },
    { prices: Array.from({ length: 65 }, (_, i) => [at - i, 1]) }, { padding: 'x'.repeat(32_768) },
  ];
  for (const read of [() => { throw Error('upstream error'); }, () => new Response(null, { status: 429 }),
    () => Response.redirect('https://example.com/'), ...invalid.map(change => () => Response.json({ ...data, ...change }))]) {
    const { session } = setup(t, { read });
    const search = await session();
    const page = await search();
    assert.equal(page.coinGecko, null);
    assert.equal(page.versions.length, 1);
  }
});

test('cancelling a market read cancels the entire search', async t => {
  const controller = new AbortController();
  const { search, calls } = setup(t, { read(init) {
    controller.abort();
    init.signal.throwIfAborted();
  } });
  await assert.rejects(search(query, controller.signal), { name: 'AbortError' });
  assert.equal(calls.length, 2);
});
