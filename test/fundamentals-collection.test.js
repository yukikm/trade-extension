import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalCollection, startFundamentalsCollection } from '../server/fundamentals-local.js';
import { readFundamentalsLicense } from '../server/fundamentals-collection.js';

const minute = 60_000, hour = minute * 60;
const at = Date.UTC(2026,0,1,9,40);
const iso = ms => new Date(ms).toISOString();
const license = {
  scope: 'local', id: 'fixture', holder: 'test', verifiedAt: 1, expiresAt: Date.UTC(2100,0),
  rights: ['fetch','process','store','display','externalAI','translate','derivatives','retention'],
  delayMs: 0, retentionMs: 5 * minute, requestsPerDay: 10,
  requestMicros: 1, dailyMicros: 10, searchLimit: 12,
};
const environment = overrides => ({
  FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1',
  FUNDAMENTALS_LICENSE: JSON.stringify({ ...license, ...overrides }),
  APCA_API_KEY_ID: 'offline-id', APCA_API_SECRET_KEY: 'offline-key',
});
const story = {
  id: 24899683, symbols: ['SOLUSD','ETHUSD'], source: 'benzinga',
  url: 'https://www.benzinga.com/crypto/fixture?utm_source=test',
  created_at: iso(at - minute), updated_at: '2026-01-01T09:39:58.123456789Z',
  headline: '<b>Solana</b> adopted for payments',
  summary: 'The company said it will use the network for payments for all of its merchants in the United States.',
};
const page = (news = [], next_page_token = null) => Response.json({ news, next_page_token });
const input = { version: 1, asset: 'SOL', bucketEnd: at + 20 * minute, hours: 25 };
const briefingRights = { provider: 'cryptobriefing', historyDays: 30 };
const briefingArticle = {
  id: '562d5144-8978-44d2-8ca8-8de46576e490', source_type: 'article', version: 1, corrected_at: null,
  timestamp: (at - minute) / 1000, tickers: [{ symbol:'SOL', asset_class:'crypto', public_id:'cg:solana' }],
  source_url: 'https://cryptobriefing.com/solana-test/', headline: story.headline,
  short_context: story.summary, long_context: 'Entire article. It must not reach the result.',
};
const dynamic = { ...input, asset: '1000PEPE' };
function pools(symbol = dynamic.asset, coin = 'pepe-contract') {
  const tokens = [{ symbol, address: 'base', coingecko_coin_id: coin },
    { symbol: 'USDC', address: 'quote', coingecko_coin_id: 'usd-coin' }];
  return {
    included: tokens.map(attributes => ({ id: 'eth_' + attributes.address, type: 'token', attributes })),
    data: [{ id: 'eth_pool', type: 'pool', attributes: { address: 'pool', reserve_in_usd: '3000' },
      relationships: { base_token: { data: { id: 'eth_base', type: 'token' } },
        quote_token: { data: { id: 'eth_quote', type: 'token' } } } }],
  };
}
function setup(t, { path = ':memory:', config, feed = () => page() } = {}) {
  let clock = at;
  const env = environment(config), calls = [];
  const options = { now: () => clock, fetcher(url, init) {
    calls.push({ url, init });
    return feed(calls.length, init);
  } };
  let collection = openLocalCollection(env, path, options);
  t.after(() => collection.close());
  return {
    calls, env, path,
    search(query = input, signal) { return collection.search(query, signal); },
    setTime(time) { clock = time; },
    setFeed(next) { feed = next; },
    restart() { collection.close(); collection = openLocalCollection(env, path, options); },
    stop() { collection.close(); },
  };
}

// Offline fixtures test the protocol and controls; they do not establish live
// provider access or license entitlement.
test('on-demand license needs actual access/display/transient storage rights and real per-call budgets', async t => {
  for (const config of [{ retentionMs: 0 }, { rights: ['fetch'] }, { scope: 'invite' }, { dailyMicros: 0 },
    { requestsPerDay: 0 }, { verifiedAt: at + 1 }, { expiresAt: at }, { id: '' }, { holder: '' }]) {
    const c = setup(t, { config });
    await assert.rejects(c.search(), { status: 403, code: 'fundamentals_disabled' });
    assert.equal(c.calls.length, 0);
  }
  const env = environment({ requestsPerDay: 1, dailyMicros: 1 });
  assert.equal(readFundamentalsLicense(env, 'local', at).ai, true);
  delete env.FUNDAMENTALS_AI;
  assert.equal(readFundamentalsLicense(env, 'local', at).ai, false);
  delete env.FUNDAMENTALS_SEARCH;
  assert.equal(readFundamentalsLicense(env, 'local', at), null);
  const c = setup(t);
  delete c.env.APCA_API_SECRET_KEY;
  await assert.rejects(c.search(), { status: 503, code: 'source_unavailable' });
  assert.equal(c.calls.length, 0);
});

test('each search fetches only its asset/window immediately and never reuses a prior result', async t => {
  const c = setup(t, { config: { symbols: '*' }, feed: () => page([story]) });
  assert.equal(c.calls.length, 0);
  const first = await c.search();
  const target = new URL(c.calls[0].url), init = c.calls[0].init;
  assert.equal(target.origin + target.pathname, 'https://data.alpaca.markets/v1beta1/news');
  assert.deepEqual(Object.fromEntries(target.searchParams), { symbols: 'SOLUSD', limit: '50',
    sort: 'asc', include_content: 'false', start: iso(input.bucketEnd - 25 * hour), end: iso(at) });
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.headers['APCA-API-SECRET-KEY'], 'offline-key');
  assert.equal(first.searchMode, 'on_demand');
  assert.deepEqual(first.coveredIntervals, []);
  assert.equal(first.versions[0].availabilityBasis, 'reported');
  assert.equal(first.versions[0].observedAt, iso(at));
  assert.equal(first.versions[0].versionAvailableAt, story.updated_at);
  assert.equal(first.versions[0].headline, 'Solana adopted for payments');
  c.setFeed(() => page());
  const second = await c.search();
  assert.equal(c.calls.length, 2);
  assert.deepEqual(second.versions, []);
  assert.equal(second.exclusions.length, 0);
});

test('Crypto Briefing uses currency identity and UTC dates, then checks the exact hour and source', async t => {
  const otherId = n => '562d5144-8978-44d2-8ca8-' + String(n).padStart(12, '0');
  const c = setup(t, { config: briefingRights, feed: () => Response.json([
    briefingArticle,
    { ...briefingArticle, id: otherId(1), tickers: [{ symbol:'SOL', asset_class:'crypto', public_id:'cg:solayer' }] },
    { ...briefingArticle, id: otherId(2), timestamp: (at - 26 * hour) / 1000 },
    { ...briefingArticle, id: otherId(3), source_url: 'https://www.benzinga.com/foreign/' },
  ]) });
  c.env.CRYPTOBRIEFING_KEY = 'offline-briefing';
  const result = await c.search();
  const { url, init } = c.calls[0];
  assert.equal(new URL(url).origin, 'https://api.cryptobriefing.com');
  assert.deepEqual(Object.fromEntries(new URL(url).searchParams), {
    public_id:'cg:solana', source:'articles', from_date:'2025-12-31', to_date:'2026-01-01', limit:'25',
  });
  assert.deepEqual(init.headers, { 'X-API-Key':'offline-briefing' });
  assert.equal(init.cache, 'no-store');
  assert.deepEqual(result.versions.map(v => [v.articleId, v.source, v.url, v.summary]), [
    [briefingArticle.id, 'cryptobriefing', briefingArticle.source_url, briefingArticle.short_context],
  ]);
  assert.equal('long_context' in result.versions[0], false);
  assert.equal(result.exclusions[0].reason, 'unverified');
  assert.equal(result.exclusions[0].articleId, otherId(3));
});

test('Crypto Briefing pages on actual UUIDs and withholds newer corrections from earlier searches', async t => {
  const previousHour = at - 40 * minute;
  const corrected = { ...briefingArticle, timestamp: (previousHour - minute) / 1000,
    version: 2, corrected_at: iso(at - minute) };
  const extra = Array.from({length: 24}, (_, i) => ({ ...briefingArticle,
    id:'562d5144-8978-44d2-8ca8-' + String(i).padStart(12, '0'), timestamp: corrected.timestamp - i - 1,
  }));
  const c = setup(t, { config: briefingRights, feed: i => Response.json(i === 1 ? [corrected, ...extra] : []) });
  c.env.CRYPTOBRIEFING_KEY = 'offline-briefing';
  const result = await c.search({ ...input, bucketEnd: previousHour });
  assert.equal(c.calls.length, 2);
  assert.equal(new URL(c.calls[1].url).searchParams.get('after'), extra.at(-1).id);
  assert.equal(result.versions.length, 24);
  assert.deepEqual(result.exclusions, [{ articleId: corrected.id, knownAt: iso(previousHour - minute),
    reason: 'unverified', detail: 'version' }]);
  c.setFeed(() => Response.json([{ ...corrected, corrected_at: null }]));
  await assert.rejects(c.search(), { status:503, code:'partial' });
  const before = c.calls.length;
  const old = await c.search({ ...input, bucketEnd: previousHour - 35 * 24 * hour });
  assert.equal(c.calls.length, before);
  assert.deepEqual(old.gaps, [{ ...old.window, to: old.window.to + 1, reason:'archive_limit' }]);
});

const target = { ...input, reviewVersion:1 };
const briefingPage = (page, step = 1) => Array.from({length:100},(_,i) => ({
  ...briefingArticle,
  id:'562d5144-8978-44d2-8ca8-' + String(100 * page + i).padStart(12,'0'),
  timestamp:at / 1000 - 100 * page - i * step,
  tickers:i ? [] : briefingArticle.tickers,
}));
function setupReview(t, feed, config) {
  const c = setup(t, {config:{ ...briefingRights, ...config }, feed});
  c.env.CRYPTOBRIEFING_KEY = 'news';
  return c;
}

test('dense reviews retain the mixed page when narrowing, deduplicate overlap and cap page costs', async t => {
  const first = briefingPage(1);
  const complete = setupReview(t, n => Response.json(n === 1 ? first : [first[0], briefingArticle]));
  const linked = await complete.search(target);
  assert.equal(complete.calls.length,2);
  const narrowed = new URL(complete.calls[1].url).searchParams;
  assert.equal(narrowed.get('primary'),'true');
  assert.equal(narrowed.get('source'),'articles');
  assert.equal(narrowed.has('after'),false);
  assert.deepEqual(linked.versions.map(v => v.articleId),[first[0].id,briefingArticle.id]);
  assert.deepEqual(linked.gaps[0], {from:linked.window.from, to:at - 199000 + 1, reason:'page_limit'});

  const empty = setupReview(t, n => Response.json(n === 1 ? first : []));
  assert.deepEqual((await empty.search(target)).versions.map(v => v.articleId), [first[0].id]);

  const repeated = setupReview(t, () => Response.json(first));
  const failed = await repeated.search(target);
  assert.equal(repeated.calls.length,3);
  assert.deepEqual(failed.versions.map(v => v.articleId),[first[0].id]);
  assert.equal(failed.gaps[0].reason,'news_unavailable');

  const capped = setupReview(t, n => Response.json(briefingPage(n)));
  const partial = await capped.search(target);
  assert.equal(capped.calls.length,5);
  assert.equal(partial.versions.length,5);
  assert.equal(partial.gaps[0].reason,'page_limit');
  assert.equal(partial.gaps[0].to,at - 199000 + 1);
});

test('interrupted reviews retain verified pages and identify gaps, including provider and budget limits', async t => {
  const first = briefingPage(1, 1800);
  for (const [second, reason] of [
    [() => new Response(null, {status:500}), 'news_unavailable'],
    [() => { throw new DOMException('timeout', 'TimeoutError'); }, 'news_unavailable'],
    [() => new Response('{'), 'news_unavailable'],
    [() => new Response(null, {status:429, headers:{'retry-after':'120'}}), 'rate_limited'],
  ]) {
    const c = setupReview(t, n => n === 1 ? Response.json(first) : second());
    const result = await c.search(target);
    assert.equal(new URL(c.calls[1].url).searchParams.get('after'),first.at(-1).id);
    assert.deepEqual(result.versions.map(v => v.articleId), [first[0].id]);
    assert.deepEqual(result.gaps[0], {from:result.window.from, to:at + 1, reason});
    if (reason === 'rate_limited') {
      c.setTime(at + minute);
      assert.deepEqual((await c.search(target)).versions, []);
      assert.equal(c.calls.length, 2);
    }
  }
  const capped = setupReview(t, () => Response.json(first), {requestsPerDay:1});
  const partial = await capped.search(target);
  assert.equal(capped.calls.length, 1);
  assert.deepEqual(partial.versions.map(v => v.articleId), [first[0].id]);
  assert.equal(partial.gaps[0].reason, 'rate_limited');
});

test('a malformed or conflicting page cannot restore older revisions or publish unchecked additions', async t => {
  const first = briefingPage(1, 1800);
  first[1].tickers = briefingArticle.tickers;
  const changed = { ...first[1], headline:'Solana changes its update timeline' };
  const invalid = { ...first[1], version:2, corrected_at:null };
  for (const second of [
    [briefingArticle, changed], [briefingArticle, invalid],
    [{ ...invalid, id:briefingArticle.id }, first[0], changed],
    [{ ...first[1], tickers:[] }],
  ]) {
    const c = setupReview(t, n => Response.json(n === 1 ? first : second));
    const result = await c.search(target);
    assert.deepEqual(result.versions.map(v => v.articleId), [first[0].id]);
    assert.equal(result.gaps[0].reason, 'news_unavailable');
  }
});

test('prior review pages do not survive provider denial, cancellation or license revocation', async t => {
  const first = briefingPage(1, 1800);
  for (const status of [401,403]) {
    const c = setupReview(t, n => n === 1 ? Response.json(first) : new Response(null, {status}));
    assert.deepEqual((await c.search(target)).versions, []);
  }
  for (const abort of [true,false]) {
    const controller = new AbortController();
    const c = setupReview(t, n => {
      if (n === 1) return Response.json(first);
      if (abort) controller.abort();
      else c.env.FUNDAMENTALS_SEARCH = '0';
      return Response.json([]);
    });
    await assert.rejects(c.search(target, controller.signal),
      abort ? {name:'AbortError'} : {code:'fundamentals_disabled'});
  }
});

test('licensed asset scopes are exact and wildcard permission still queries one selected asset', async t => {
  for (const symbols of [null, [], 'HYPE', ['*'], ['HYPE', 'HYPE'], ['hype'], ['HYPE,ETH']])
    assert.equal(readFundamentalsLicense(environment({ symbols }), 'local', at), null);
  const c = setup(t, { config: { symbols: ['SOL'] } });
  await assert.rejects(c.search({ ...input, asset: 'HYPE' }), { status: 403, code: 'asset_unlicensed' });
  assert.equal(c.calls.length, 0);
  c.env.FUNDAMENTALS_LICENSE = environment({ symbols: '*' }).FUNDAMENTALS_LICENSE;
  c.setFeed(() => page([{ ...story, symbols: ['NEW_COINUSD'], headline: 'NEW_COIN adopted for payments' }]));
  const result = await c.search({ ...input, asset: 'NEW_COIN' });
  assert.equal(new URL(c.calls[0].url).searchParams.get('symbols'), 'NEW_COINUSD');
  assert.equal(result.versions.length, 1);
});

test('an unregistered ticker is resolved anew and the news and market requests share its exact coin ID', async t => {
  const ticker = { symbol: dynamic.asset, asset_class: 'crypto', public_id: 'cg:pepe-contract' };
  const item = { ...briefingArticle, tickers: [ticker], headline: '1000PEPE adopted for payments' };
  const c = setup(t, { config: briefingRights, feed(n) {
    if (n % 3 === 1) return Response.json(pools());
    if (n % 3 === 2) return Response.json([item,
      { ...item, tickers: [{ ...ticker, public_id: 'cg:pepe' }] },
      { ...item, id: '562d5144-8978-44d2-8ca8-8de46576e491', tickers: [ticker, { ...ticker, public_id: 'cg:another' }] },
      { ...item, tickers: [{ ...ticker, symbol: 'PEPE' }] }]);
    return Response.json({ prices: [[at, 10]], market_caps: [[at, 100]], total_volumes: [[at, 20]] });
  } });
  c.env.CRYPTOBRIEFING_KEY = 'article-key';
  c.env.COINGECKO_API_KEY = 'market-key';
  assert.equal(readFundamentalsLicense(c.env, 'local', at).symbols, '*');
  const result = await c.search(dynamic);
  assert.equal(result.discoveredPool, 'gt:1000PEPE:eth:pool');
  assert.equal(result.versions.length, 1);
  assert.equal(result.versions[0].headline, item.headline);
  assert.equal(result.coinGecko[0].priceUsd, 10);
  const [discovery, news, history] = c.calls;
  const url = new URL(discovery.url);
  assert.equal(url.origin + url.pathname, 'https://api.geckoterminal.com/api/v2/search/pools');
  assert.deepEqual(Object.fromEntries(url.searchParams), { query: dynamic.asset, include: 'base_token,quote_token' });
  assert.equal(discovery.init.headers, undefined);
  assert.equal(discovery.init.credentials, 'omit');
  assert.equal(discovery.init.cache, 'no-store');
  assert.equal(discovery.init.redirect, 'manual');
  assert.equal(new URL(news.url).searchParams.get('public_id'), ticker.public_id);
  assert.deepEqual(news.init.headers, { 'X-API-Key': 'article-key' });
  assert.equal(new URL(history.url).pathname, '/api/v3/coins/pepe-contract/market_chart/range');
  assert.deepEqual(history.init.headers, { 'x-cg-pro-api-key': 'market-key' });
  await c.search(dynamic);
  assert.equal(c.calls.length, 6);
});

test('only eligible searches without a configured or known coin ID need discovery', async t => {
  const c = setup(t, { config: { ...briefingRights, symbols: ['HYPE', dynamic.asset],
    coinIds: { HYPE: 'hyperliquid' } }, feed: () => Response.json([]) });
  c.env.CRYPTOBRIEFING_KEY = 'article-key';
  await assert.rejects(c.search({ ...input, asset: 'OTHER' }), { code: 'asset_unlicensed' });
  await c.search({ ...dynamic, bucketEnd: dynamic.bucketEnd - 40 * 24 * hour });
  assert.equal(c.calls.length, 0);
  await c.search({ ...input, asset: 'HYPE' });
  c.env.FUNDAMENTALS_LICENSE = environment({ ...briefingRights, coinIds: { [dynamic.asset]: 'manual-id' } }).FUNDAMENTALS_LICENSE;
  await c.search(dynamic);
  assert.deepEqual(c.calls.map(call => new URL(call.url).searchParams.get('public_id')), ['cg:hyperliquid', 'cg:manual-id']);
});

test('ambiguous, wrapped, mismatched and unavailable discoveries never reach the news API', async t => {
  const ambiguous = pools();
  ambiguous.included.push({ type: 'token', id: 'eth_other',
    attributes: { symbol: dynamic.asset, address: 'other', coingecko_coin_id: 'other-coin' } });
  for (const [response, code] of [
    ...[ambiguous, pools('PEPE'), pools(dynamic.asset, 'wrapped-pepe'), { data: [], included: [] }]
      .map(data => [Response.json(data), 'asset_unresolved']),
    [new Response(null, { status: 429 }), 'rate_limited'],
    [Response.redirect('https://example.com/'), 'source_unavailable'],
    [Response.json({ ...pools(), padding: 'x'.repeat(1_048_576) }), 'source_unavailable'],
  ]) {
    const c = setup(t, { config: { ...briefingRights, symbols: '*' }, feed: () => response });
    c.env.CRYPTOBRIEFING_KEY = 'article-key';
    await assert.rejects(c.search(dynamic), { code });
    assert.equal(c.calls.length, 1);
  }
});

test('discovery checks cancellation and license changes before spending a news request', async t => {
  for (const abort of [false, true]) {
    const controller = new AbortController();
    const c = setup(t, { config: briefingRights, feed() {
      if (abort) controller.abort();
      else c.env.FUNDAMENTALS_SEARCH = '0';
      return Response.json(pools());
    } });
    c.env.CRYPTOBRIEFING_KEY = 'article-key';
    await assert.rejects(c.search(dynamic, controller.signal), abort ? { name: 'AbortError' } : { code: 'fundamentals_disabled' });
    assert.equal(c.calls.length, 1);
  }
});

test('all upstream pages finish before return, exact duplicates collapse, unsuitable text is excluded', async t => {
  const c = setup(t, { feed: n => n === 1 ? page([story], 'token&=') : page([story,
    { ...story, id: '2', headline: 'Solanaの決済が利用可能になりました。', summary: '利用を開始しました。' },
    { ...story, id: '3', url: 'https://benzinga.com@evil.example/abc' },
    { ...story, id: '4', source: 'other', summary: null },
    { ...story, id: '5', symbols: ['AAPL'] },
  ]) });
  const result = await c.search();
  assert.equal(c.calls.length, 2);
  assert.equal(new URL(c.calls[1].url).searchParams.get('page_token'), 'token&=');
  assert.equal(result.versions.length, 1);
  assert.deepEqual(result.exclusions.map(row => row.detail), ['language', 'version', 'source']);
  assert.equal(result.versions[0].url, story.url.split('?')[0]);
  c.setFeed(() => page([story]));
  assert.equal((await c.search({ ...input, asset: 'ETH' })).exclusions[0].detail, 'topic');
});

test('reported update times are bounded by the query, later corrections are never backdated', async t => {
  const historicalEnd = at - 40 * minute;
  const original = { ...story, created_at: iso(historicalEnd - minute), updated_at: iso(historicalEnd - 1) };
  const corrected = { ...story, id: '2', created_at: original.created_at };
  const c = setup(t, { feed: () => page([original, corrected, { ...original, id: '3',
    created_at: iso(historicalEnd - 26 * hour), updated_at: iso(historicalEnd - 26 * hour) }]) });
  const result = await c.search({ ...input, bucketEnd: historicalEnd });
  assert.deepEqual(result.versions.map(row => row.articleId), [String(story.id)]);
  assert.deepEqual(result.exclusions, [{ articleId: '2', knownAt: corrected.created_at, reason: 'unverified', detail: 'version' }]);
  assert.deepEqual(result.gaps, []);
  const delayed = setup(t, { config: { delayMs: hour } });
  const delay = await delayed.search();
  assert.equal(new URL(delayed.calls[0].url).searchParams.get('end'), iso(at - hour));
  assert.deepEqual(delay.gaps, [{ from: at - hour + 1, to: input.bucketEnd + 1, reason: 'delayed' }]);
});

test('ambiguous, truncated, cyclic or unsuccessful pagination never returns a complete snapshot', async t => {
  const feeds = [
    () => page([story], 'loop'),
    n => page([story], 'token-' + n),
    () => Response.json({ news: Array.from({ length: 50 }, () => story) }),
    () => page([{ ...story, updated_at: 'invalid' }]),
    () => page([{ ...story, updated_at: iso(at + 1) }]),
    () => page([story, { ...story, headline: 'Solana adopted a new payments network' }]),
    n => n === 1 ? page([story], 'next') : new Response('', { status: 500 }),
    () => new Response('{"news":[],"news":[]}'),
    () => new Response(new Uint8Array([255])),
  ];
  for (const feed of feeds) {
    const c = setup(t, { feed });
    await assert.rejects(c.search(), { status: 503, code: 'partial' });
    assert.ok(c.calls.length <= 5);
  }
});

test('actual attempted pages consume daily request and cost caps including failed requests', async t => {
  const c = setup(t, { config: { requestsPerDay: 2, dailyMicros: 10 }, feed: n => page([], 'next' + n) });
  await assert.rejects(c.search(), { status: 429, code: 'rate_limited' });
  assert.equal(c.calls.length, 2);
  await assert.rejects(c.search(), { status: 429 });
  const d = setup(t, { config: { requestsPerDay: 10, dailyMicros: 1 }, feed() { throw Error('offline'); } });
  await assert.rejects(d.search(), { status: 503 });
  d.setFeed(() => page());
  await assert.rejects(d.search(), { status: 429 });
  assert.equal(d.calls.length, 1);
  d.setTime(at + 24 * hour);
  await d.search();
  assert.equal(d.calls.length, 2);
  d.setTime(at);
  await assert.rejects(d.search(), { status: 429 });
});

test('parallel searches reserve separately; budgets survive restart and contract changes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'search-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'budget.db');
  const c = setup(t, { path, config: { requestsPerDay: 1 }, feed: () => page([story]) });
  const outcomes = await Promise.allSettled([c.search(), c.search()]);
  assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(c.calls.length, 1);
  c.restart();
  c.env.FUNDAMENTALS_LICENSE = environment({ requestsPerDay: 1, id: 'replacement' }).FUNDAMENTALS_LICENSE;
  await assert.rejects(c.search(), { status: 429 });
  assert.equal(readFileSync(path).includes(story.summary), false);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(path);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name),
    ['fundamental_search_budget']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM fundamental_search_budget').get().n, 1);
  db.close();
});

test('provider rate limits suspend calls until its retry deadline', async t => {
  const c = setup(t, { feed: () => new Response('', { status: 429, headers: { 'retry-after': '120' } }) });
  await assert.rejects(c.search(), { status: 429 });
  c.setTime(at + minute);
  c.setFeed(() => page());
  await assert.rejects(c.search(), { status: 429 });
  assert.equal(c.calls.length, 1);
  c.setTime(at + 2 * minute);
  await c.search();
  assert.equal(c.calls.length, 2);
});

test('revocation and user cancellation discard responses and prevent subsequent page costs', async t => {
  const c = setup(t);
  c.setFeed(() => { c.env.FUNDAMENTALS_SEARCH = '0'; return page([story], 'next'); });
  await assert.rejects(c.search(), { status: 503, code: 'fundamentals_disabled' });
  assert.equal(c.calls.length, 1);
  const controller = new AbortController();
  const d = setup(t, { feed: () => { controller.abort(); return page([story], 'next'); } });
  await assert.rejects(d.search(input, controller.signal), { name: 'AbortError' });
  assert.equal(d.calls.length, 1);
  const e = setup(t);
  const already = AbortSignal.abort();
  await assert.rejects(e.search(input, already), { name: 'AbortError' });
  assert.equal(e.calls.length, 0);
});

test('deleted IDs are excluded without persisting article text', async t => {
  const c = setup(t, { feed: () => page([story]) });
  c.env.FUNDAMENTALS_DELETIONS = JSON.stringify([String(story.id)]);
  const result = await c.search();
  assert.deepEqual(result.versions, []);
  assert.deepEqual(result.exclusions, []);
});

test('startup never polls, and disabled startup never opens or deletes an existing legacy database', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-news-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = join(dir, 'fundamentals.db');
  writeFileSync(legacy, 'existing user article data');
  const disabled = startFundamentalsCollection({}, legacy);
  assert.throws(() => disabled.search(input), { status: 503 });
  disabled.close();
  assert.equal(readFileSync(legacy, 'utf8'), 'existing user article data');
  const absent = join(dir, 'absent.db');
  startFundamentalsCollection({}, absent).close();
  assert.equal(existsSync(absent), false);
  let calls = 0;
  const enabled = startFundamentalsCollection(environment(), ':memory:', {
    now: () => at, fetcher: () => { calls++; return page(); },
  });
  t.after(() => enabled.close());
  assert.equal(typeof enabled.poll, 'undefined');
  assert.equal(calls, 0);
  await enabled.search(input);
  assert.equal(calls, 1);
});
