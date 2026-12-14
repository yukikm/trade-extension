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

function setup(t, { overrides, count = 1, read = () => Response.json(data), now = () => at } = {}) {
  const calls = [];
  const env = { FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1', FUNDAMENTALS_LICENSE: JSON.stringify(license),
    CRYPTOBRIEFING_KEY: 'article-fixture', COINGECKO_API_KEY: 'market-fixture', ...overrides };
  const collection = openLocalCollection(env, ':memory:', { now, fetcher(href, init) {
    const url = new URL(href);
    calls.push({ url, init });
    if (url.hostname !== 'api.cryptobriefing.com') return read(init);
    const after = url.searchParams.get('after');
    const first = after ? Number(after.slice(-12)) + 1 : 0;
    return Response.json(Array.from({ length: Math.min(count - first, 25) }, (_, i) => article(first + i)));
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
  const {session,calls} = setup(t, {count:0});
  const search = await session();
  const page = await search({...query,reviewVersion:1});
  assert.deepEqual(page.coinGecko,expected);
  assert.equal(calls.length,2);
  const news = calls.find(c => c.url.hostname === 'api.cryptobriefing.com').url;
  assert.equal(news.searchParams.get('to_date'),new Date(at).toISOString().slice(0,10));
  assert.equal(news.searchParams.get('from_date'),new Date(end - 169 * hour).toISOString().slice(0,10));
  assert.equal(page.gaps[0].from,at + 1);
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
