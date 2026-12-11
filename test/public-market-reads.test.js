import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicReads, publicMarketFetch } from '../extension/public-market-reads.js';
import { loadRecentPerp } from '../extension/market.js';
import { candleCoverage } from '../extension/market-coverage.js';

const bulk = 'https://mainnet-api1.bulk.trade/api/v1/ticker/SOL-USD';
const step = 300_000;
const start = Date.UTC(2026, 11, 7, 12);
const http = (status, body = null, headers = {}) => new Response(body, { status, headers });
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('two tabs share one GET for each of the five venues; leaving one tab preserves the other', async () => {
  for (const url of [bulk, 'https://api.pacifica.fi/api/v1/kline?symbol=BTC',
    'https://api.pacifica.fi/api/v1/kline/mark?symbol=SOL',
    'https://perp-api.phoenix.trade/v1/candles_v2/ETH',
    'https://perps-api.jup.ag/v1/pyth/fixed_rate%40200ms/history?symbol=SOLUSD',
    'https://gmtrade-web-backend.gmtrade.xyz/v2/cache/prices/candles?tokenSymbol=BTC']) {
    let calls = 0, upstream;
    const ready = deferred();
    const get = createPublicReads({ fetcher: async (_url, { signal }) => {
      calls++;
      upstream = signal;
      await ready.promise;
      return http(200, '[1.00000000000000001]');
    }});
    const first = new AbortController(), second = new AbortController();
    const old = get(url, first.signal);
    const retained = get(url, second.signal);
    first.abort();
    await assert.rejects(old, {name:'AbortError'});
    assert.equal(upstream.aborted, false);
    ready.resolve();
    assert.equal((await retained).body, '[1.00000000000000001]');
    assert.equal(calls, 1);
  }
});

test('a shared latest-N response is normalized against each historical cutoff', async () => {
  const ready = deferred();
  let calls = 0;
  const get = createPublicReads({fetcher:async () => {
    calls++;
    await ready.promise;
    return Response.json({tokenSymbol:'SOL', period:'5m', candles:[
      [(start - step)/1000, 10, 10, 10, 10], [start/1000, 20, 20, 20, 20],
    ]});
  }});
  const fetcher = async (url, {signal}) => {
    const response = await get(url, signal);
    return http(response.status, response.body, response.headers);
  };
  const early = loadRecentPerp('gmtrade', 'SOL', { now:start, fetcher });
  const later = loadRecentPerp('gmtrade', 'SOL', { now:start + step, fetcher });
  ready.resolve();
  assert.deepEqual((await early).map(b => b.close), [10]);
  assert.deepEqual((await later).map(b => b.close), [10,20]);
  assert.equal(calls, 1);
});

test('retry waits until the provider deadline and runs only for the remaining selection', async () => {
  let now = start, calls = 0;
  const waiting = deferred(), resume = deferred();
  const get = createPublicReads({clock:() => now, sleep:async (ms, signal) => {
    assert.equal(ms, 2000); waiting.resolve(); await resume.promise;
    signal.throwIfAborted(); now += ms;
  }, fetcher:async () => {
    if (++calls === 1) return http(429, '', {'Retry-After': new Date(start + 2000).toUTCString()});
    assert.ok(now >= start + 2000);
    return http(200, '42');
  }});
  const first = new AbortController(), second = new AbortController();
  const old = get(bulk, first.signal), retained = get(bulk, second.signal);
  await waiting.promise;
  first.abort(); await assert.rejects(old);
  resume.resolve();
  assert.equal((await retained).body, '42');
  assert.equal(calls, 2);

  let attempts = 0;
  const delayed = deferred(), release = deferred(), last = new AbortController();
  const stopped = createPublicReads({clock:() => now, sleep:async (_ms, signal) => {
    delayed.resolve(); await release.promise; signal.throwIfAborted();
  }, fetcher:async () => { attempts++; return http(429, '', {'Retry-After':'1'}); }});
  const abandoned = stopped(bulk, last.signal);
  await delayed.promise; last.abort();
  await assert.rejects(abandoned); release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
});

test('consecutive 429s stop at the retry limit, long backoffs cover other windows, outage recovers', async () => {
  let now = start, calls = 0;
  const get = createPublicReads({clock:() => now, sleep:async ms => {now += ms;}, fetcher:async () => {
    calls++;
    if (calls === 1) return http(429, '', {'Retry-After':'1'});
    if (calls === 2) return http(429, '', {'Retry-After':'120'});
    if (calls === 3) return http(503);
    return http(200, '100');
  }});
  assert.equal((await get(bulk)).status, 429);
  const eth = bulk.replace('SOL', 'ETH');
  assert.equal((await get(eth)).headers['Retry-After'], '120');
  assert.equal(calls, 2);
  now += 120_000;
  assert.equal((await get(eth)).status, 503);
  assert.equal((await get(eth)).body, '100');
  assert.equal(calls, 4);
});

test('unsupported paths and POST never enter public read retries', async () => {
  await assert.rejects(createPublicReads()('https://api.pacifica.fi/api/v1/account'));
  const original = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (...args) => {calls.push(args); return http(429);};
    for (const url of [bulk, 'http://127.0.0.1:8787/v1/commentary',
      'https://api.pacifica.fi/api/v1/orders/create']) {
      assert.equal((await publicMarketFetch(url, {method:'POST', body:'test fixture'})).status, 429);
    }
    assert.equal(calls.length, 3);
  } finally {globalThis.fetch = original;}
});

test('gap labels describe exact missing UTC candle windows; zero volume is a reported observation', () => {
  const spot = [{time:start}, {time:start + 2*step, volume:0}];
  const report = candleCoverage(spot, [], start, start + 3*step, step);
  assert.match(report, /12:05 – 2026-12-07 12:10 UTC/);
  assert.match(report, /12:00 – 2026-12-07 12:15 UTC/);
  assert.equal(spot.length, 2);
});

test('two dashboard ports and the worker share a read; one navigation detaches only its subscriber', async () => {
  const { installPublicReads } = await import('../extension/public-market-reads.js');
  function events() {
    const entries = new Set();
    return { addListener: f => entries.add(f), removeListener: f => entries.delete(f),
      emit: (...args) => { for (const f of [...entries]) f(...args); } };
  }
  const runtime = {id:'atlas', getURL:path => 'chrome-extension://atlas/' + path, onConnect:events()};
  installPublicReads(runtime);
  function tab(id) {
    const received = deferred();
    const port = {name:'perp-atlas-public-market-get',
      sender:{id:'atlas', tab:{id}, frameId:0, url:runtime.getURL('dashboard.html#journal')},
      onMessage:events(), onDisconnect:events(), postMessage:r => received.resolve(r)};
    runtime.onConnect.emit(port);
    return {request:url => port.onMessage.emit({url}), leave:() => port.onDisconnect.emit(), received};
  }
  const original = globalThis.fetch, gate = deferred(), fetched = [];
  try {
    globalThis.fetch = async (url, init) => { fetched.push({url, init}); await gate.promise; return http(200, '7'); };
    const first = tab(1), second = tab(2);
    first.request(bulk); second.request(bulk);
    const worker = publicMarketFetch(bulk);
    first.leave();
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0].init.signal.aborted, false);
    gate.resolve();
    assert.equal((await second.received.promise).result.body, '7');
    assert.equal(await (await worker).text(), '7');
    const forbidden = tab(3);
    forbidden.request('https://api.pacifica.fi/api/v1/orders');
    assert.deepEqual(await forbidden.received.promise, {error:true});
    assert.equal(fetched.length, 1);
  } finally {globalThis.fetch = original;}
});

test('a new MV3 broker restores Retry-After before fetching another market on the same origin', async () => {
  let now = start;
  const saved = {}, calls = [];
  const session = {
    async get(key) { return { [key]: saved[key] }; },
    async set(items) { Object.assign(saved, items); },
  };
  const worker = () => createPublicReads({ session, clock: () => now, fetcher: async url => {
    calls.push(url);
    return calls.length === 1 ? http(429, '', { 'Retry-After': '120' }) : http(200, 'ok');
  } });
  assert.equal((await worker()(bulk)).status, 429);
  const restarted = worker();
  now += 10_000;
  const other = bulk.replace('SOL', 'BTC');
  assert.equal((await restarted(other)).headers['Retry-After'], '110');
  assert.equal(calls.length, 1);
  assert.equal((await restarted('https://api.pacifica.fi/api/v1/info/prices')).status, 200);
  now += 110_000;
  assert.equal((await restarted(other)).status, 200);
  assert.equal(calls.length, 3);
});

test('one local GET for a window selects revisions and gaps independently at millisecond cutoffs', async () => {
  const { createMarketData } = await import('../server/market-data.js');
  const from = start - 2 * step, end = start;
  let now = end + 1000, price = 12, reads = 0;
  const source = createMarketData({ now: () => now, fetcher: async href => {
    const cursor = Number(new URL(href).searchParams.get('before_timestamp'));
    return Response.json({ data: { attributes: { ohlcv_list: cursor < (end-step)/1000 ? [] :
      [[(end-step)/1000, 10, 30, 8, price, 2]] } } });
  } });
  let release = deferred();
  const broker = createPublicReads({ clock: () => now, fetcher: async href => {
    reads++;
    const params = new URL(href).searchParams;
    assert.equal(params.get('knownThrough'), 'latest');
    await release.promise;
    return Response.json(await source('bars', params));
  } });
  function url(cutoff) {
    return 'http://127.0.0.1:8787/v1/markets/orca-sol-usdc/bars?' +
      new URLSearchParams({ quote: 'USD', intervalMs: step, from, to: end, knownThrough: cutoff });
  }
  async function overlap(cutoff) {
    const early = broker(url(cutoff - 1)), later = broker(url(cutoff));
    release.resolve();
    return Promise.all([early, later].map(async task => JSON.parse((await task).body)));
  }
  const [missing, latest] = await overlap(end);
  assert.equal(reads, 1);
  assert.equal(missing.knownThrough, end - 1); assert.equal(missing.coverage, 'none');
  assert.deepEqual(missing.gaps, [{ from, to: end - step, reason: 'upstream_missing' },
    { from: end - step, to: end, reason: 'version_unavailable' }]);
  assert.deepEqual(latest.data.map(r => r.close), ['12']);
  assert.deepEqual(latest.gaps, [missing.gaps[0]]);
  now += 61_000; price = 18; release = deferred();
  const [original, revised] = await overlap(now);
  assert.equal(reads, 2);
  assert.deepEqual(original.data.map(r => r.revision), ['r1']);
  assert.deepEqual(revised.data.map(r => r.close), ['12', '18']);
  assert.equal(revised.knownThrough, now);
  assert.deepEqual(revised.gaps, latest.gaps);
});

test('servers requiring numeric knownThrough still select against the original local cutoff', async () => {
  const requests = [];
  const broker = createPublicReads({ clock: () => start, fetcher: async href => {
    const cutoff = new URL(href).searchParams.get('knownThrough');
    requests.push(cutoff);
    return cutoff === 'latest' ? http(400, JSON.stringify({ code: 'invalid_request' })) :
      Response.json({ knownThrough: Number(cutoff), data: [], coverage: 'none' });
  } });
  const base = 'http://127.0.0.1:8787/v1/markets/orca-sol-usdc/bars?';
  const query = new URLSearchParams({ quote:'USD', intervalMs:step, from:start-step, to:start, knownThrough:start-1 });
  assert.equal(JSON.parse((await broker(base + query)).body).knownThrough, start-1);
  assert.deepEqual(requests, ['latest', String(start-1)]);
});

test('later tabs joining an already serialized local observation share one follow-up only when their cutoff is uncovered', async () => {
  const { createMarketData } = await import('../server/market-data.js');
  const from = start - step;
  let now = start, reads = 0;
  const produced = deferred(), deliver = deferred();
  const market = createMarketData({ now: () => now, fetcher: async () =>
    Response.json({ data: { attributes: { ohlcv_list: [[from/1000, 10, 13, 9, 12, 2]] } } }) });
  const broker = createPublicReads({ clock: () => now, fetcher: async href => {
    const params = new URL(href).searchParams;
    assert.equal(params.get('knownThrough'), 'latest');
    const index = ++reads;
    const body = await market('bars', params);
    if (index === 1) {
      produced.resolve(); await deliver.promise;
    }
    return Response.json(body);
  } });
  const url = cutoff => 'http://127.0.0.1:8787/v1/markets/orca-sol-usdc/bars?' +
    new URLSearchParams({ quote:'USD', intervalMs:step, from, to:start, knownThrough:cutoff });
  const first = broker(url(now));
  await produced.promise;
  const historical = broker(url(now-1));
  const second = broker(url(++now));
  const third = broker(url(++now));
  assert.equal(reads, 1);
  deliver.resolve();
  const replies = await Promise.all([first, historical, second, third]);
  assert.deepEqual(replies.map(r => r.status), [200, 200, 200, 200]);
  const bodies = replies.map(r => JSON.parse(r.body));
  assert.deepEqual(bodies.map(r => r.knownThrough), [start, start-1, start+1, start+2]);
  assert.deepEqual(bodies.map(r => r.data.map(v => v.close)), [['12'], [], ['12'], ['12']]);
  assert.deepEqual(bodies[1].gaps, [{ from, to:start, reason:'version_unavailable' }]);
  assert.equal(reads, 2);
});
