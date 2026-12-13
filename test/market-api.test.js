import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarketServer } from '../server/market-api.js';
import { marketDirectory } from '../server/market-data.js';

const step = 300_000;
const from = Date.UTC(2026, 11, 4);
const to = from + 2 * step;
const path = '/v1/markets/orca-sol-usdc/';
const bars = (knownThrough = to) =>
  path + 'bars?' + new URLSearchParams({ from, to, knownThrough, quote: 'USD', intervalMs: step });
const row = (start, close = 102, volume = 2) => [start / 1000, 100, 104, 98, close, volume];
const response = (payload) => Response.json(payload);
const candles = (...rows) => response({ data: { attributes: { ohlcv_list: rows } } });
async function server(t, options) {
  const api = createMarketServer({ now: () => to + 100, proKey: 'test-key', ...options });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => api.close(resolve)));
  return (route, init) => fetch('http://127.0.0.1:' + api.address().port + route, init);
}
const jsonPost = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

function discoveredPool(symbol) {
  const attributes = {symbol, address:'token', coingecko_coin_id:'test-' + symbol.toLowerCase()};
  const quote = {symbol:'USDC', address:'quote', coingecko_coin_id:'usd-coin'};
  return {included:[attributes,quote].map(attributes => ({id:'eth_' + attributes.address, type:'token', attributes})),
    data:[{id:'eth_pool', type:'pool', attributes:{address:'pool', reserve_in_usd:'3000'}, relationships:{
      base_token:{data:{id:'eth_token',type:'token'}}, quote_token:{data:{id:'eth_quote',type:'token'}},
    }}]};
}

test('local reads discover the exact token and pool before sharing credentials with the data API', async t => {
  const calls = [];
  const tokens = [{ symbol:'1000PEPE', address:'token', coingecko_coin_id:'pepe-contract' },
    { symbol:'USDC', address:'quote', coingecko_coin_id:'usd-coin' }];
  const request = await server(t, { fetcher: async (url, options) => {
    calls.push(url.href);
    if (url.host === 'api.geckoterminal.com') {
      assert.equal(options.headers, undefined);
      assert.equal(options.redirect, 'manual');
      assert.equal(url.searchParams.get('query'), '1000PEPE');
      return response({ included:tokens.map(attributes => ({id:'eth_' + attributes.address, type:'token', attributes})),
        data:[{id:'eth_pool', type:'pool', attributes:{address:'pool', reserve_in_usd:'3000'}, relationships:{
          base_token:{data:{id:'eth_token',type:'token'}}, quote_token:{data:{id:'eth_quote',type:'token'}},
        }}] });
    }
    assert.equal(url.host, 'pro-api.coingecko.com');
    assert.equal(options.headers['x-cg-pro-api-key'], 'test-key');
    if (url.pathname.endsWith('/coins/markets')) {
      assert.equal(url.searchParams.get('ids'), 'pepe-contract');
      return response([{ id:'pepe-contract', current_price:99, total_volume:1, last_updated:new Date(0).toISOString() }]);
    }
    assert.equal(url.pathname, '/api/v3/onchain/networks/eth/pools/pool/ohlcv/minute');
    return response({meta:{base:tokens[0],quote:tokens[1]},data:{attributes:{ohlcv_list:[row(from),row(from+step)]}}});
  } });
  const market = 'gt:1000PEPE:eth:pool';
  const route = id => bars().replace('orca-sol-usdc', id);
  assert.equal((await request(route('gt:1000PEPE:eth:pool%2Fextra'))).status, 404);
  assert.equal((await request(route('asset:1000PEPE'))).status, 404);
  assert.equal(calls.length, 0);
  assert.equal((await request(route(market + '2'))).status, 404);
  assert.equal(calls.length, 1);
  const result = await (await request(route(market))).json();
  assert.equal(result.market,market);
  assert.equal(result.data.length,2);
  const snapshot = await (await request('/v1/markets/asset:1000PEPE/snapshot?quote=USD')).json();
  assert.equal(snapshot.market,'asset:1000PEPE');
  assert.equal(snapshot.data[0].value,'99');
});

test('a discovered wrapper can supply pool bars without sending null coin IDs for news or snapshots', async t => {
  const pool = discoveredPool('WRAPPED');
  const [base, quote] = pool.included.map(t => t.attributes);
  const reads = [];
  const request = await server(t, { fetcher: async url => {
    if (url.host === 'api.geckoterminal.com') return response(pool);
    reads.push(url.pathname);
    return response({ meta: { base, quote }, data: { attributes: { ohlcv_list: [row(from), row(from + step)] } } });
  } });
  for (const id of ['asset:WRAPPED', 'gt:WRAPPED:eth:pool']) {
    const root = '/v1/markets/' + id + '/';
    for (const route of ['snapshot?quote=USD', 'materials?' + new URLSearchParams({ from, to, knownThrough: to })]) {
      const result = await request(root + route);
      assert.equal(result.status, 404);
      assert.equal((await result.json()).code, 'unknown_market');
    }
  }
  assert.deepEqual(reads, []);
  assert.equal((await request(bars().replace('orca-sol-usdc', 'gt:WRAPPED:eth:pool'))).status, 200);
  assert.deepEqual(reads, ['/api/v3/onchain/networks/eth/pools/pool/ohlcv/minute']);
});

test('refreshing a discovered pool preserves observed candle revisions at earlier cutoffs', async t => {
  let clock = to + 100, searches = 0, close = 99, unavailable = false, pool = 'pool';
  const tokens = [{ symbol:'TEST', address:'token', coingecko_coin_id:'test-coin' },
    { symbol:'USDC', address:'quote', coingecko_coin_id:'usd-coin' }];
  const request = await server(t, { now:() => clock, fetcher:async url => {
    if (url.host === 'api.geckoterminal.com') {
      searches++;
      if (unavailable) return new Response(null, {status:503});
      return response({ included:tokens.map(attributes => ({id:'eth_' + attributes.address, type:'token', attributes})),
        data:[{id:'eth_' + pool, type:'pool', attributes:{address:pool, reserve_in_usd:'3000'}, relationships:{
          base_token:{data:{id:'eth_token',type:'token'}}, quote_token:{data:{id:'eth_quote',type:'token'}},
        }}] });
    }
    return response({meta:{base:tokens[0],quote:tokens[1]},data:{attributes:{ohlcv_list:[row(from,close),row(from+step)]}}});
  } });
  const route = cutoff => bars(cutoff).replace('orca-sol-usdc', 'gt:TEST:eth:pool');
  await request(route(to));
  clock += 300_001;
  close = 103;
  unavailable = true;
  assert.equal((await request(route(to))).status, 503);
  unavailable = false;
  pool = 'another';
  assert.equal((await request(route(to))).status, 404);
  pool = 'pool';
  const historical = await (await request(route(to))).json();
  const current = await (await request(route(clock))).json();
  assert.equal(searches, 4, 'expired identity is rechecked after failures without discarding observed history');
  assert.deepEqual(historical.data.filter(x => x.startAt === from).map(x => x.close), ['99']);
  const correction = current.data.find(x => x.revision === 'r2');
  assert.equal(correction.close, '103');
  assert.equal(correction.availabilityBasis, 'observed');
  assert.equal(correction.availableAt, clock);
});

test('coin-level news keeps its revisions when discovery selects a different pool for the same coin', async t => {
  let clock = to + 100, pool = 'first', title = 'Original';
  const tokens = [{ symbol:'TEST', address:'token', coingecko_coin_id:'test-coin' },
    { symbol:'USDC', address:'quote', coingecko_coin_id:'usd-coin' }];
  const request = await server(t, { now:() => clock, fetcher:async url => {
    if (url.host === 'api.geckoterminal.com') return response({
      included:tokens.map(attributes => ({id:'eth_' + attributes.address, type:'token', attributes})),
      data:[{id:'eth_' + pool, type:'pool', attributes:{address:pool, reserve_in_usd:'3000'}, relationships:{
        base_token:{data:{id:'eth_token',type:'token'}}, quote_token:{data:{id:'eth_quote',type:'token'}},
      }}],
    });
    assert.equal(url.pathname, '/api/v3/news');
    assert.equal(url.searchParams.get('coin_id'), 'test-coin');
    return response([{related_coin_ids:['test-coin'], type:'news', title, source_name:'Publisher',
      url:'https://example.org/story', posted_at:new Date(from).toISOString(), updated_at:new Date(from).toISOString()}]);
  } });
  const route = cutoff => '/v1/markets/asset:TEST/materials?' + new URLSearchParams({from,to,knownThrough:cutoff});
  await request(route(to));
  clock += 300_001;
  pool = 'second';
  title = 'Corrected';
  const historical = await (await request(route(to))).json();
  assert.deepEqual(historical.data.map(article => article.title), ['Original']);
  const current = await (await request(route(clock))).json();
  assert.deepEqual(current.data.map(article => article.title), ['Corrected']);
  assert.equal(current.data[0].versionAvailableAt, clock);
  assert.equal(current.data[0].availabilityBasis, 'observed');
});

test('market capacity rejects new readers without evicting observed revisions and permits existing refreshes', async t => {
  let clock = to + 100, close = 99, searches = 0;
  const request = await server(t, {now:() => clock, fetcher:async url => {
    if (url.host === 'api.geckoterminal.com') {
      searches++;
      return response(discoveredPool(url.searchParams.get('query')));
    }
    if (url.pathname.endsWith('/coins/markets')) return response([{id:url.searchParams.get('ids'),
      current_price:1,total_volume:1,last_updated:new Date(clock).toISOString()}]);
    return candles(row(from,close),row(from+step));
  }});
  for (let i = 0; i < 32; i++)
    assert.equal((await request('/v1/markets/asset:INVALID' + i + '/snapshot?quote=EUR')).status, 422);
  assert.equal(searches, 0, 'invalid requests cannot consume reader capacity or discover a pool');
  await request(bars());
  for (let i = 0; i < 31; i++)
    assert.equal((await request('/v1/markets/asset:T' + i + '/snapshot?quote=USD')).status, 200);
  const full = await request('/v1/markets/asset:NEW/snapshot?quote=USD');
  assert.equal(full.status, 503);
  assert.equal((await full.json()).code, 'market_capacity');
  assert.equal(searches, 31, 'capacity is reserved before upstream discovery');
  clock += 300_001;
  close = 103;
  assert.equal((await request('/v1/markets/asset:T0/snapshot?quote=USD')).status, 200);
  assert.equal(searches, 32, 'an existing reader can refresh at capacity');
  const historical = await (await request(bars())).json();
  assert.deepEqual(historical.data.filter(x => x.startAt === from).map(x => x.close), ['99']);
});

test('32 concurrent failed discoveries release their reservations without losing existing history', async () => {
  let clock = to + 100, close = 99, searches = 0, release;
  const pendingSearch = new Promise(resolve => { release = resolve; });
  const read = marketDirectory({now:() => clock, proKey:'test-key', fetcher:async url => {
    if (url.host === 'api.geckoterminal.com') {
      searches++;
      await pendingSearch;
      return new Response(null, {status:503});
    }
    return candles(row(from,close),row(from+step));
  }});
  const params = new URLSearchParams({from,to,knownThrough:to,quote:'USD',intervalMs:step});
  await read('orca-sol-usdc','bars',params);
  const attempts = Promise.allSettled(Array.from({length:32}, (_,i) =>
    read('asset:T' + i,'snapshot',new URLSearchParams({quote:'USD'}))));
  assert.equal(searches, 31);
  release();
  const results = await attempts;
  assert.equal(results.filter(result => result.reason?.code === 'market_capacity').length, 1);
  assert.equal(results.filter(result => result.reason?.code === 'source_unavailable').length, 31);
  await assert.rejects(read('asset:NEW','snapshot',new URLSearchParams({quote:'USD'})),
    error => error.code === 'source_unavailable');
  assert.equal(searches, 32, 'failed initial discoveries return their capacity');
  clock += 300_001;
  close = 103;
  const historical = await read('orca-sol-usdc','bars',params);
  assert.deepEqual(historical.data.filter(x => x.startAt === from).map(x => x.close), ['99']);
});

test('the generic CoinGecko key uses the Pro API and explicit plan keys take precedence', async (t) => {
  const names = ['COINGECKO_PRO_API_KEY', 'COINGECKO_DEMO_API_KEY', 'COINGECKO_API_KEY'];
  const saved = names.map((name) => process.env[name]);
  t.after(() => {
    names.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
  });
  for (const name of names) delete process.env[name];
  process.env.COINGECKO_API_KEY = 'generic-key';
  for (const [name, value, host, header] of [
    ['COINGECKO_API_KEY', 'generic-key', 'pro-api.coingecko.com', 'x-cg-pro-api-key'],
    ['COINGECKO_DEMO_API_KEY', 'demo-key', 'api.coingecko.com', 'x-cg-demo-api-key'],
    ['COINGECKO_PRO_API_KEY', 'pro-key', 'pro-api.coingecko.com', 'x-cg-pro-api-key'],
  ]) {
    process.env[name] = value;
    let observed;
    const api = createMarketServer({
      fetcher: async (url, options) => {
        observed = [url.hostname, options.headers];
        return response([
          { id: 'solana', current_price: 99, total_volume: 1, last_updated: new Date(0).toISOString() },
        ]);
      },
    });
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
    try {
      const result = await fetch('http://127.0.0.1:' + api.address().port + path + 'snapshot?quote=USD');
      assert.equal(result.status, 200);
      assert.deepEqual(observed, [host, { [header]: value }]);
    } finally {
      await new Promise((resolve) => api.close(resolve));
    }
  }
});

test('market API validates fields, duplicate arguments, boundaries and caller origin before upstream calls', async (t) => {
  const request = await server(t, { fetcher: () => assert.fail('should not call upstream') });
  for (const [route, status, code] of [
    [bars() + '&account=abc', 400, 'invalid_request'],
    [bars() + '&from=2', 400, 'invalid_request'],
    [bars().replace('USD', 'EUR'), 422, 'unsupported_series'],
    [bars().replace('intervalMs=300000', 'intervalMs=60000'), 422, 'unsupported_series'],
    [bars().replace('from=' + from, 'from=' + (from - 999 * step)), 400, 'invalid_request'],
    [bars().replace('from=' + from, 'from=' + (from + 1)), 400, 'invalid_request'],
    [bars(to + 101), 400, 'invalid_request'],
    [bars().replace('orca-sol-usdc', 'fake'), 404, 'unknown_market'],
  ]) {
    const result = await request(route);
    assert.equal(result.status, status);
    assert.equal((await result.json()).code, code);
  }
  assert.equal((await request(bars(), { headers: { origin: 'https://example.com' } })).status, 403);
});

test('concurrent cutoffs share a fetch, preserve zero volume, and exclude later bars', async (t) => {
  let count = 0;
  const request = await server(t, {
    fetcher: async (url, options) => {
      count++;
      assert.equal(url.host, 'pro-api.coingecko.com');
      assert.equal(url.searchParams.get('before_timestamp'), String(to / 1000 - 1));
      assert.equal(options.headers['x-cg-pro-api-key'], 'test-key');
      assert.equal(options.redirect, 'error');
      await new Promise((resolve) => setTimeout(resolve, 15));
      return candles(row(from, 99, 0), row(from + step));
    },
  });
  const [early, late] = await Promise.all(
    [bars(from + step), bars()].map(async (route) => (await request(route)).json())
  );
  assert.equal(count, 1);
  assert.equal(early.coverage, 'partial');
  assert.equal(early.data[0].volume, '0');
  assert.equal(early.data[0].availabilityBasis, 'assumed');
  assert.deepEqual(early.gaps, [{ from: from + step, to, reason: 'version_unavailable' }]);
  assert.equal(late.coverage, 'complete');
  assert.deepEqual(
    late.data.map((x) => x.startAt),
    [from, from + step]
  );
});

test('the local bars feed preserves numeric opening and closing digits and rejects quoted prices', async t => {
  const open = '100.0000000000000000001', close = '100.0000000049999999999';
  const request = await server(t, { fetcher: async () => new Response(`{"data":{"attributes":{"ohlcv_list":[
    [${from / 1000},${open},104,98,${close},2],[${(from + step) / 1000},100,104,98,"${close}",2]
  ]}}}`) });
  const result = await (await request(bars())).json();
  assert.deepEqual(result.data.map(b => [b.open,b.close]), [[open,close]]);
  assert.deepEqual(result.gaps, [{from:from + step,to,reason:'invalid_ohlcv'}]);
});

test('refresh preserves historical revision and excludes a later correction at earlier cutoff', async (t) => {
  let clock = to + 100,
    changed = false;
  const request = await server(t, {
    now: () => clock,
    fetcher: async () => candles(row(from, changed ? 103 : 99), row(from + step)),
  });
  await request(bars());
  changed = true;
  clock += 61000;
  const historical = await (await request(bars(clock - 1))).json();
  const current = await (await request(bars(clock))).json();
  assert.deepEqual(
    historical.data.filter((x) => x.startAt === from).map((x) => x.close),
    ['99']
  );
  const correction = current.data.find((x) => x.revision === 'r2');
  assert.equal(correction.close, '103');
  assert.equal(correction.availabilityBasis, 'observed');
  assert.equal(correction.availableAt, clock);
});

test('invalid or conflicting bars stay gaps and a later 429 serves the last success with original times', async (t) => {
  let clock = to + 100,
    limited = false;
  const request = await server(t, {
    now: () => clock,
    fetcher: async () =>
      limited
        ? new Response(null, { status: 429, headers: { 'retry-after': '90' } })
        : candles(row(from), row(from + step, 99), row(from + step, 102)),
  });
  const old = await (await request(bars())).json();
  limited = true;
  clock += 62_000;
  const stale = await (await request(bars())).json();
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.failureReason, 'rate_limited');
  assert.equal(stale.coverage, 'partial');
  assert.equal(old.fetchedAt, stale.fetchedAt);
  assert.equal(old.expiresAt, stale.expiresAt);
  assert.deepEqual(stale.gaps, [{ from: from + step, to, reason: 'conflicting_revision' }]);
  const miss = await request(bars().replace('from=' + from, 'from=' + (from - step)));
  assert.equal(miss.status, 429);
  assert.equal(miss.headers.get('retry-after'), '90');
  assert.equal((await miss.json()).lastSuccessAt, null);
});

test('a candle still forming on the first page stays open when pagination crosses its close', async t => {
  let clock = to - 100;
  const request = await server(t, {
    now: () => clock,
    fetcher: async url => {
      if (Number(url.searchParams.get('before_timestamp')) === to / 1000 - 1) return candles(row(from + step));
      clock = to + 100;
      return candles(row(from));
    },
  });
  const first = await (await request(bars(clock))).json();
  const recent = first.data.find(b => b.startAt === from + step);
  assert.equal(recent?.closed, false);
  assert.equal(recent.observedAt, to - 100);
  const cached = await (await request(bars(to))).json();
  assert.equal(cached.data.find(b => b.startAt === from + step).closed, false);
});

test('wrapped spot markets reject array and string timestamps instead of coercing them to seconds', async t => {
  const { spotSeries: { BTC } } = await import('../extension/spot-series.js');
  const request = await server(t, { fetcher: async () => response({
    meta: { base: { address: BTC.token, coingecko_coin_id: BTC.coin },
      quote: { address: BTC.counter, coingecko_coin_id: BTC.counterCoin } },
    data: { attributes: { ohlcv_list: [
      [[from / 1000], ...row(from).slice(1)], [String((from + step) / 1000), ...row(from).slice(1)],
    ] } },
  }) });
  const result = await (await request(bars().replace('orca-sol-usdc', BTC.market))).json();
  assert.equal(result.coverage, 'none');
  assert.deepEqual(result.data, []);
});

test('bars collect shorter upstream pages and mark ranges after timeout', async (t) => {
  let n = 0;
  const request = await server(t, {
    fetcher: async () => {
      n++;
      if (n === 1) return candles(row(from + step));
      throw new DOMException('test', 'TimeoutError');
    },
  });
  const body = await (await request(bars())).json();
  assert.equal(n, 2);
  assert.equal(body.coverage, 'partial');
  assert.equal(body.data.length, 1);
  assert.deepEqual(body.gaps, [{ from, to: from + step, reason: 'source_timeout' }]);
});

test('snapshot distinguishes coin aggregate from a specific perp; news filters symbol, links and publication time', async (t) => {
  const article = (when, title, extra = {}) => ({
    related_coin_ids: ['solana'],
    type: 'news',
    posted_at: new Date(when).toISOString(),
    updated_at: new Date(when).toISOString(),
    source_name: 'Publisher',
    title,
    url: 'https://example.org/' + title,
    ...extra,
  });
  const request = await server(t, {
    fetcher: async (url) => {
      if (url.pathname.endsWith('/news'))
        return response([
          article(from - 1, 'older'),
          article(from + step, 'included'),
          article(from + step + 1, 'future'),
          article(from, 'unrelated', { related_coin_ids: ['bitcoin'] }),
          article(from, 'bad', { url: 'javascript:alert(1)' }),
        ]);
      return response([
        {
          id: 'solana',
          current_price: 1e-7,
          total_volume: 3000000000,
          last_updated: new Date(to).toISOString(),
        },
      ]);
    },
  });
  const snap = await (await request(path + 'snapshot?quote=USD')).json();
  assert.deepEqual(
    snap.data.map((x) => x.value),
    ['0.0000001', '3000000000']
  );
  assert.equal(snap.gaps[0].reason, 'contract_unmapped');
  const args = new URLSearchParams({ from, to: from + step + 1, knownThrough: from + step });
  const news = await (await request(path + 'materials?' + args)).json();
  assert.equal(news.coverage, 'complete');
  assert.deepEqual(
    news.data.map((x) => x.title),
    ['included']
  );
});

test('commentary is opt-in, rejects unknown metrics and only returns evidence present in the request', async (t) => {
  const input = {
    market: 'orca-sol-usdc',
    asOf: to,
    metrics: { spotReturnPct: '0.43', baselineBarCount: 12 },
  };
  const disabled = await server(t, { commentaryEnabled: false, fetcher: () => assert.fail('disabled') });
  assert.equal(
    (await (await disabled('/v1/commentaries', jsonPost(input))).json()).code,
    'commentary_disabled'
  );
  let count = 0;
  const prompts = [];
  const request = await server(t, {
    commentaryEnabled: true,
    modelKey: 'test-model-key',
    fetcher: async (url, opts) => {
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      assert.equal(opts.headers.authorization, 'Bearer test-model-key');
      const { messages } = JSON.parse(opts.body);
      prompts.push(messages[0].content);
      const passed = JSON.parse(messages[1].content);
      assert.deepEqual(passed, input);
      count++;
      const evidence = count === 1 ? ['arbitrary'] : ['spotReturnPct'];
      return response({
        choices: [{ message: { content: JSON.stringify({ text: '現物価格は上昇しました。', evidence }) } }],
      });
    },
  });
  assert.equal(
    (await request('/v1/commentaries', jsonPost({ ...input, metrics: { ...input.metrics, orderId: 1 } })))
      .status,
    400
  );
  assert.equal(count, 0);
  const limited = await server(t, {
    commentaryEnabled: true, modelKey: 'test-model-key', fetcher: async () => new Response(null, { status: 429 }),
  });
  assert.equal((await limited('/v1/commentaries', jsonPost(input))).status, 429);
  assert.equal((await request('/v1/commentaries', jsonPost(input))).status, 503);
  const ok = await request('/v1/commentaries', jsonPost(input));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await ok.json()).evidence, ['spotReturnPct']);
  for (const language of ['en', 'en, arbitrary']) {
    const post = jsonPost(input);
    post.headers['accept-language'] = language;
    assert.equal((await request('/v1/commentaries', post)).status, 200);
  }
  assert.match(prompts[2], /in English/);
  assert.match(prompts[1], /日本語/);
  assert.equal(prompts[3], prompts[1]);
});

test('BTC and ETH local markets isolate pool bars, aggregate prices, news and commentary', async t => {
  const { spotSeries } = await import('../extension/spot-series.js');
  const ids = { BTC: ['orca-cbbtc-usdc', 'bitcoin', 103], ETH: ['uniswap-weth-usdc', 'ethereum', 101] };
  const requests = [];
  const request = await server(t, {
    commentaryEnabled: true, modelKey: 'fixture',
    fetcher: async (url, init) => {
      if (init.method === 'POST') {
        const input = JSON.parse(JSON.parse(init.body).messages[1].content);
        return response({ choices: [{ message: { content: JSON.stringify({
          text: input.market, evidence: ['spotReturnPct'],
        }) } }] });
      }
      requests.push(url);
      if (url.pathname.endsWith('/coins/markets')) return response(Object.values(ids).map(([, id, price]) =>
        ({ id, current_price: price, total_volume: 7, last_updated: new Date(from).toISOString() })));
      if (url.pathname.endsWith('/news')) return response(Object.values(ids).map(([, id]) => ({
        type: 'news', related_coin_ids: [id], title: id, source_name: 'sample', url: 'https://example.org/' + id,
        posted_at: new Date(from + 1).toISOString(), updated_at: new Date(from + 1).toISOString(),
      })));
      const symbol = ['BTC', 'ETH'].find(s => url.pathname.includes(spotSeries[s].pool));
      const spec = spotSeries[symbol];
      assert.equal(url.pathname, '/api/v3/onchain/networks/' + spec.network + '/pools/' + spec.pool + '/ohlcv/minute');
      assert.equal(url.searchParams.get('token'), spec.token);
      return response({ meta: {
        base: { address: spec.token, coingecko_coin_id: spec.coin },
        quote: { address: spec.counter, coingecko_coin_id: spec.counterCoin },
      }, data: { attributes: { ohlcv_list: [row(from, ids[symbol][2])] } } });
    },
  });
  for (const [market, coin, price] of Object.values(ids)) {
    const base = '/v1/markets/' + market + '/';
    const data = await (await request(bars().replace('orca-sol-usdc', market))).json();
    assert.equal(data.market, market);
    assert.equal(data.seriesId, market + ':spot:usd:5m');
    assert.deepEqual(data.data.map(v => [v.close, v.revision]), [[String(price), 'r1']]);
    const snapshot = await (await request(base + 'snapshot?quote=USD')).json();
    assert.equal(requests.at(-1).searchParams.get('ids'), coin);
    assert.equal(snapshot.data[0].seriesId, coin + ':coin:usd:spot_price');
    assert.equal(snapshot.data[0].value, String(price));
    const news = await (await request(base + 'materials?' + new URLSearchParams({ from, to, knownThrough: to }))).json();
    assert.equal(requests.at(-1).searchParams.get('coin_id'), coin);
    assert.deepEqual(news.data.map(n => n.title), [coin]);
    const answer = await request('/v1/commentaries', jsonPost({ market, asOf: to, metrics: { spotReturnPct: '1' } }));
    assert.equal((await answer.json()).text, market);
  }
  assert.equal(requests.length, 6);
});

test('a mismatched token, coin or quote cannot seed a local wrapped market series', async t => {
  const { spotSeries: { BTC } } = await import('../extension/spot-series.js');
  let bad = 'address';
  const request = await server(t, { fetcher: async () => response({
    meta: { base: { address: BTC.token, coingecko_coin_id: BTC.coin, [bad]: 'wrong' },
      quote: { address: BTC.counter, coingecko_coin_id: bad === 'quote' ? 'wrong' : BTC.counterCoin } },
    data: { attributes: { ohlcv_list: [row(from)] } },
  }) });
  for (bad of ['address', 'coingecko_coin_id', 'quote']) {
    const result = await request(bars().replace('orca-sol-usdc', BTC.market));
    assert.equal(result.status, 503);
    assert.equal((await result.json()).code, 'source_unavailable');
  }
});
