import assert from 'node:assert/strict';
import test from 'node:test';
import { knownSpotSeries } from '../extension/spot-series.js';
import { checkFundamentalsLive } from '../scripts/check-fundamentals-live.js';
import { personalFundamentalsEnv } from '../server/fundamentals-personal.js';
import { readFundamentalsLicense } from '../server/fundamentals-collection.js';

const end = Date.UTC(2026, 0, 2, 10);
const previous = end - 86_400_000;
const env = { OPENAI_API_KEY: 'private-openai', CRYPTOBRIEFING_KEY: 'private-news', COINGECKO_API_KEY: 'private-market' };
const summary = '決済への採用は需要拡大の可能性を示す。現物プールは上昇し、CoinGeckoの価格と時価総額も前日を上回るが、因果関係は不明。';

test('personal settings opt in only for local use and preserve explicit restrictions', () => {
  const config = personalFundamentalsEnv(env, end);
  assert.match(config.FUNDAMENTALS_EXTENSION_ORIGIN, /^chrome-extension:\/\/[a-p]{32}$/);
  assert.equal(readFundamentalsLicense(env, 'local', end), null);
  assert.equal(readFundamentalsLicense(config, 'invite', end), null);
  const license = readFundamentalsLicense(config, 'local', end);
  assert.equal(license.provider, 'cryptobriefing');
  assert.equal(license.ai, true);
  const policy = JSON.parse(config.FUNDAMENTALS_LICENSE);
  const use = patch => personalFundamentalsEnv({ ...env, FUNDAMENTALS_LICENSE: JSON.stringify({ ...policy, ...patch }) }, end);
  assert.deepEqual(readFundamentalsLicense(use({ symbols: ['ETH'] }), 'local', end).symbols, ['ETH']);
  for (const invalid of [{ provider: 'alpaca' }, { scope: 'invite' }, { expiresAt: end },
    { rights: policy.rights.filter(right => right !== 'externalAI') }]) assert.throws(() => use(invalid));
  for (const patch of [{ EXPLANATIONS_INVITES_FILE: 'invites' }, { EXPLANATIONS_EXTENSION_ORIGIN: 'beta' },
    { FUNDAMENTALS_EXTENSION_ORIGIN: '*' }]) assert.throws(() => personalFundamentalsEnv({ ...env, ...patch }, end));
});

function setup(failure) {
  const calls = [], reports = [];
  const options = {
    args: ['--confirm-paid'], env, now: () => end + 1000, budgetFile: ':memory:',
    report: x => reports.push(x),
    async fetcher(url, init) {
      const { hostname } = new URL(url);
      calls.push({ hostname, url, init });
      if (hostname === failure) return new Response('private-error', { status: 429 });
      switch (hostname) {
        case 'api.geckoterminal.com': {
          const pool = knownSpotSeries.BTC;
          const ohlcv_list = Array.from({ length: 13 }, (_, i) => [(end - (13 - i) * 300_000) / 1000, 100, 102, 99, 101, 30]);
          return Response.json({ data: { attributes: { ohlcv_list } },
            meta: { base: { address: pool.token, coingecko_coin_id: pool.coin },
              quote: { address: pool.counter, coingecko_coin_id: pool.counterCoin } } });
        }
        case 'api.cryptobriefing.com':
          return Response.json(failure === 'empty' ? [] : [{
            id: '562d5144-8978-44d2-8ca8-8de46576e490', source_type: 'article', version: 1, corrected_at: null,
            timestamp: (end - 600_000) / 1000, tickers: [{ symbol: 'BTC', asset_class: 'crypto', public_id: 'cg:bitcoin' }],
            source_url: 'https://cryptobriefing.com/bitcoin-test/', headline: 'Bitcoin adopted for payments',
            short_context: 'The company said it will use the network for payments for all of its merchants in the United States.',
            long_context: 'private-full-text',
          }]);
        case 'pro-api.coingecko.com':
          return Response.json({ prices: [[previous, 90], [end, 100]], market_caps: [[previous, 900], [end, 1000]],
            total_volumes: [[previous, 40], [end, 50]] });
        case 'api.openai.com': {
          const input = JSON.parse(JSON.parse(init.body).input);
          const synthesis = {refs:failure === 'ref' ? ['F2'] : input.articles.length ? ['F1'] : [],
            summary:input.articles.length ? summary : '記事がなく、市場の動きだけでは背景を判断できない。'};
          if (input.review) synthesis.detail = {market:'現物プールの価格が上昇した。', news:'決済での利用機会が増える可能性がある。',
            risks:'取引増加が続くかは不明。'};
          const analysis = input.review ? {synthesis} : { focus: 'price', events: [{ ref: 'F1', summary: '決済へのビットコインの採用。',
            stage: 'active', channel: 'demand', effect: 'positive', uncertainty: 'none' }],
            synthesis };
          return Response.json({ status: 'completed', usage: { input_tokens: 100, output_tokens: 20 },
            output: [{ type: 'message', role: 'assistant', status: 'completed',
              content: [{ type: 'output_text', text: JSON.stringify(analysis) }] }] });
        }
        default: throw Error('unexpected service');
      }
    },
  };
  return { calls, reports, options };
}

test('paid CLI requires explicit authorization, a valid asset and all three API keys before any lookup', async () => {
  const { calls, options } = setup();
  for (const args of [[], ['--confirm'], ['--confirm-paid', 'extra'], ['--confirm-paid', '--asset=../FAKE'],
    ['--review'], ['--review','--asset=BTC'], ['--confirm-paid','--review','--review'],
    ['--confirm-paid','--review','--action=open'], ['--confirm-paid','--review','--asset=BTC','--asset=ETH']])
    await assert.rejects(checkFundamentalsLive({ ...options, args }), /confirm-paid/);
  for (const key of Object.keys(env))
    await assert.rejects(checkFundamentalsLive({ ...options, env: { ...env, [key]: '' } }), /API/);
  assert.equal(calls.length, 0);
});

test('paid review CLI uses the current market, weekly feed and exactly one validated assessment', async () => {
  const { calls, reports, options } = setup();
  const args = ['--confirm-paid','--review','--asset=BTC'];
  assert.equal(await checkFundamentalsLive({...options,args}),true);
  const news = new URL(calls.find(c => c.hostname === 'api.cryptobriefing.com').url);
  assert.equal(news.searchParams.get('public_id'),'cg:bitcoin');
  assert.equal(news.searchParams.get('from_date'),'2025-12-26');
  assert.equal(news.searchParams.get('to_date'),'2026-01-02');
  const model = calls.filter(c => c.hostname === 'api.openai.com');
  assert.equal(model.length,1);
  const body = JSON.parse(model[0].init.body), input = JSON.parse(body.input);
  assert.deepEqual(input.review,{kind:'market'});
  assert.equal(input.asset,'BTC');
  assert.equal(input.market.end,end);
  assert.equal(input.coinGecko.current.priceUsd,100);
  assert.equal(input.articles[0].ref,'F1');
  assert.deepEqual(body.text.format.schema.required,['synthesis']);
  assert.deepEqual(Object.keys(reports.at(-1).詳細),['market','news','risks']);
  assert.equal(reports[0].reviewVersion,1);
  assert.equal(reports[0].asOf,new Date(end + 1000).toISOString());
  assert.equal(reports.at(-1).総合所見,summary);
  assert.doesNotMatch(JSON.stringify(reports),/private-|Bitcoin adopted|source_url/);
});

test('review CLI preserves available evidence, never retries failed transport or invalid citations', async () => {
  for (const failure of ['api.geckoterminal.com','empty','ref','api.openai.com']) {
    const { calls, reports, options } = setup(failure);
    const ok = await checkFundamentalsLive({...options,args:['--review','--confirm-paid']});
    assert.equal(ok,failure === 'api.geckoterminal.com' || failure === 'empty');
    assert.equal(calls.filter(c => c.hostname === 'api.openai.com').length,1);
    if (failure === 'empty') assert.equal(reports[0].warning,'no_articles');
    if (!ok) assert.ok(reports.at(-1).failure);
    assert.doesNotMatch(JSON.stringify(reports),/private-/);
  }
});

test('paid CLI joins verified spot, real API response formats and a single validated synthesis', async () => {
  const { calls, reports, options } = setup();
  assert.equal(await checkFundamentalsLive(options), true);
  assert.deepEqual(calls.map(c => c.hostname), ['api.geckoterminal.com', 'api.cryptobriefing.com',
    'pro-api.coingecko.com', 'api.openai.com']);
  assert.equal(new URL(calls[1].url).searchParams.get('public_id'), 'cg:bitcoin');
  assert.equal(calls[1].init.headers['X-API-Key'], env.CRYPTOBRIEFING_KEY);
  assert.equal(calls[2].init.headers['x-cg-pro-api-key'], env.COINGECKO_API_KEY);
  const { body, headers } = calls[3].init;
  assert.equal(headers.authorization, 'Bearer ' + env.OPENAI_API_KEY);
  assert.doesNotMatch(body, /private-|source_url/);
  const parsed = JSON.parse(body), input = JSON.parse(parsed.input);
  assert.equal(parsed.store, false);
  assert.equal(input.market.price, '1');
  assert.equal(input.market.end, end);
  assert.equal(input.coinGecko.current.priceUsd, 100);
  assert.equal(input.coinGecko.previous.marketCapUsd, 900);
  assert.equal(input.articles[0].source, 'cryptobriefing');
  assert.equal(input.articles[0].headline, 'Bitcoin adopted for payments');
  assert.equal(reports.at(-1).総合所見, summary);
  assert.deepEqual(reports.at(-1).先行記事, [{ ref: 'F1', reportedAt: input.articles[0].availableAt }]);
  assert.equal(reports.at(-1).estimatedUSD, '0.000200');
  assert.doesNotMatch(JSON.stringify(reports), /private-|Bitcoin adopted/);
});

test('paid CLI checks only the requested asset when the default is overridden', async () => {
  const { calls, reports, options } = setup('api.geckoterminal.com');
  assert.equal(await checkFundamentalsLive({ ...options, args: ['--confirm-paid', '--asset=SOL'] }), false);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).searchParams.get('token'), knownSpotSeries.SOL.token);
  assert.equal(reports[0].asset, 'SOL');
});

test('paid CLI can look up a new ticker without substituting a known token or continuing after failed discovery', async () => {
  const { calls, reports, options } = setup('api.geckoterminal.com');
  assert.equal(await checkFundamentalsLive({ ...options, args: ['--confirm-paid', '--asset=1000PEPE'] }), false);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/api/v2/search/pools');
  assert.equal(url.searchParams.get('query'), '1000PEPE');
  assert.equal(reports[0].asset, '1000PEPE');
});

test('paid CLI stops for missing evidence, never retries a charge and prints no raw failure body', async () => {
  for (const failure of ['empty', 'api.geckoterminal.com', 'api.cryptobriefing.com', 'pro-api.coingecko.com',
    'api.openai.com', 'ref']) {
    const { calls, reports, options } = setup(failure);
    assert.equal(await checkFundamentalsLive({ ...options, args: ['--confirm-paid', '--asset=BTC'] }), false);
    const sent = failure === 'api.openai.com' || failure === 'ref';
    assert.equal(calls.filter(c => c.hostname === 'api.openai.com').length, sent ? 1 : 0);
    assert.ok(reports.at(-1).failure);
    assert.doesNotMatch(JSON.stringify(reports), /private-|Bitcoin adopted|決済への採用/);
  }
});
