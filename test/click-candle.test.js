import test from 'node:test';
import assert from 'node:assert/strict';
import { clickCandle } from '../extension/click-candle.js';
import { createLiveService } from '../extension/live-worker.js';

const start = Date.UTC(2026, 11, 4);
const minute = 60_000;
const step = 5 * minute;
const now = start + 86_400_000;
const prices = { open: 70, high: 72, low: 69, close: 71 };
const selection = { start, minutes: 5, exchange: 'BULK', symbol: 'SOL-USD', ...prices };
const bulk = (time, volume = 20) => [time, 70, 72, 69, 71, volume];
const pool = 'api.geckoterminal.com';
const offline = () => new Response('', { status: 503 });
const options = venue => ({ now, fetcher: async href => {
  const url = new URL(href);
  return url.hostname === pool ? offline() : Response.json(venue(url.searchParams));
} });

test('invalid candle sources, clocks, unfinished bars and malformed OHLC cannot initiate a request', async () => {
  let requests = 0;
  for (const [venue, patch, clock = now] of [
    ['pacifica', {}], ['bulk', { symbol: 'BTC-USD' }], ['bulk', { start: start + 1 }],
    ['bulk', { minutes: 2 }], ['bulk', { high: 69 }], ['bulk', {}, start + step - 1],
    ['bulk', {}, NaN], ['bulk', { provisional:true, observedAt:start + step - 1 }, start + step], ['unknown', {}], [['bulk'], {}],
  ]) await assert.rejects(clickCandle(venue, { ...selection, ...patch }, { now: clock, fetcher: () => requests++ }));
  assert.equal(requests, 0);
});

test('1m, 5m, 15m and daily previews bound historical reads at the selected close and return only matched data', async () => {
  for (const minutes of [1, 5, 15, 1440]) {
    const interval = minutes === 1 ? minute : step;
    const parts = minutes * minute / interval;
    const end = start + parts * interval;
    const requests = [];
    const fetcher = async (href, init) => {
      const url = new URL(href);
      requests.push({ url, init });
      if (url.hostname !== pool) return Response.json([
        ...Array.from({ length: parts }, (_, i) => bulk(start + i * interval)),
        [end, 71, 99, 60, 90, 1000],
      ]);
      const until = (Number(url.searchParams.get('before_timestamp')) + 1) * 1000;
      const count = Number(url.searchParams.get('limit'));
      const rows = Array.from({ length: count }, (_, i) => {
        const t = until - (i + 1) * interval;
        return [t / 1000, 69, 71, 68, 70, t >= start ? 8 : 4];
      });
      return Response.json({ data: { attributes: { ohlcv_list: [[end / 1000, 70, 92, 69, 72, 1000], ...rows] } } });
    };
    const match = await clickCandle('bulk', { ...selection, minutes, account: 'never-send' }, { now, fetcher });
    const { retrievedAt, gaps, ...figures } = match;
    assert.ok(Number.isSafeInteger(retrievedAt));
    assert.equal(typeof gaps, 'string');
    assert.deepEqual(figures, { end, perp: { ...prices, volume: 20 * parts },
      spot: { open: 69, high: 71, low: 68, close: 70, volume: 8 * parts },
      previousClose: null, volumeRatio: 2, oracle: false, spotSource: 'Orca SOL/USDC' });
    for (const { url, init } of requests) {
      assert.equal(init.credentials, 'omit');
      assert.equal(init.referrerPolicy, 'no-referrer');
      assert.equal(init.redirect, 'error');
      assert.equal(init.body, undefined);
      assert.ok(!url.href.includes('never-send'));
    }
    const spot = requests.filter(({ url }) => url.hostname === pool);
    assert.equal(spot.reduce((count, { url }) => count + Number(url.searchParams.get('limit')), 0), 13 * parts);
    assert.equal(spot[0].url.searchParams.get('aggregate'), String(interval / minute));
    const perp = requests.filter(({ url }) => url.hostname !== pool);
    assert.equal(perp.length, 1);
    assert.equal(perp[0].url.searchParams.get('endTime'), String(end - 1));
    if (minutes !== 1) assert.equal(perp[0].url.searchParams.get('limit'), String(Math.min(864, 13 * parts)));
  }
});

test('equivalent decimal volumes across multi-part candles stay at the median', async () => {
  const fetcher = async href => {
    if (new URL(href).hostname !== pool) return Response.json([0, 1, 2].map(i => bulk(start + i * step)));
    const rows = Array.from({ length: 39 }, (_, i) => [
      (start + (i - 36) * step) / 1000, 69, 71, 68, 70, i < 36 ? 0.1 : [0.15, 0.1, 0.05][i - 36],
    ]);
    return Response.json({ data: { attributes: { ohlcv_list: rows } } });
  };
  const match = await clickCandle('bulk', { ...selection, minutes: 15 }, { now, fetcher });
  assert.equal(match.spot.volume, 0.3);
  assert.equal(match.volumeRatio, 1);
});

test('spot outages leave venue prices available, but zero volume, missing, late, conflicting or mismatched trades fail closed', async () => {
  const read = rows => clickCandle('bulk', selection, options(() => rows));
  const result = await read([bulk(start)]);
  assert.deepEqual(result.perp, { ...prices, volume: 20 });
  assert.equal(result.spot, null);
  assert.equal(result.volumeRatio, null);
  const row = { t: start, o: 70, h: 72, l: 69, c: 71, v: 20 };
  for (const rows of [
    [bulk(start, 0)], [bulk(start - step)], [{ ...row, availableAt: start + step + 1 }],
    [{ ...row, isFinal: false }], [row, { ...row, h: 73 }], [{ ...row, l: 68 }],
  ]) await assert.rejects(read(rows));
  await assert.rejects(clickCandle('bulk', selection, { now, fetcher: offline }), /503/);
});

test('rate limits explain missing spot prices without hiding a verified exchange interval', async () => {
  for (const minutes of [1, 5]) {
    const result = await clickCandle('bulk', { ...selection, minutes }, { now, fetcher: async href =>
      new URL(href).hostname === pool ? new Response('', { status: 429 }) : Response.json([bulk(start)]) });
    assert.equal(result.spot, null);
    assert.equal(result.perp.close, prices.close);
    assert.match(result.spotError, /HTTP 429/);
  }
});

test('minute and five-minute trades require their own closing time and decimal prices', async () => {
  for (const minutes of [1, 5]) {
    const end = start + minutes * minute;
    const row = { t: start, T: end, o: '70', h: '72', l: '69', c: '71', v: '20', n: 2 };
    for (const venue of ['bulk', 'pacifica']) {
      const bar = venue === 'bulk' ? { ...selection, minutes } :
        { ...selection, minutes, exchange: 'Pacifica', symbol: 'SOL' };
      const inspect = patch => clickCandle(venue, bar, options(() => {
        const trade = { ...row, ...patch };
        return venue === 'bulk' ? [trade] :
          { success: true, data: [{ s: 'SOL', i: minutes + 'm', ...trade }] };
      }));
      assert.equal((await inspect({})).end, end);
      for (const patch of [{ T: end - 1 }, { T: end + minute }, { o: '0x46' }, { n: 0 }, { n: true }])
        await assert.rejects(inspect(patch), JSON.stringify({ venue, minutes, patch }));
    }
  }
});

test('Jupiter and GMTrade keep the oracle distinction and exclude newer reference candles', async () => {
  const jupiter = await clickCandle('jupiter', { ...selection, exchange: 'Jupiter Perps', symbol: 'SOLUSD' },
    options(() => ({ s: 'ok', t: [start / 1000], o: [70], h: [72], l: [69], c: [71] })));
  let limit;
  const gm = await clickCandle('gmtrade', { ...selection, exchange: 'GMX', symbol: 'SOL/USD' },
    options(params => {
      limit = params.get('limit');
      return { tokenSymbol: 'SOL', period: '5m', candles: [
        [start / 1000, 70, 72, 69, 71], [(start + step) / 1000, 71, 80, 65, 78],
      ] };
    }));
  assert.equal(limit, '1000');
  assert.equal(jupiter.oracle, true);
  assert.deepEqual(jupiter.perp, { ...prices, volume: null });
  assert.ok(Number.isSafeInteger(gm.retrievedAt));
  assert.ok(Number.isSafeInteger(jupiter.retrievedAt));
  assert.deepEqual({ ...gm, retrievedAt: 0 }, { ...jupiter, retrievedAt: 0 });
});

test('Phoenix uses the prior close only to verify a continuous display and Pacifica can confirm a sparse interval', async () => {
  const phoenix = await clickCandle('phoenix', { ...selection, exchange: 'Phoenix', symbol: 'SOL', open: 68, low: 68 },
    options(params => ({ symbol: 'SOL', timeframe: '5m', from: Number(params.get('from')), to: start + step,
      bars: [{ time: start - step, ...prices, low: 67, close: 68, isFinal: true, volume: 10 },
        { time: start, ...prices, isFinal: true, volume: 20 }] })));
  assert.equal(phoenix.previousClose, 68);
  assert.deepEqual(phoenix.perp, { ...prices, volume: 20 });
  const pacifica = await clickCandle('pacifica', { ...selection, exchange: 'Pacifica', symbol: 'SOL', minutes: 15 },
    options(params => ({ success: true, data: [{ i: params.get('interval'), s: 'SOL', t: start,
      T: params.get('interval') === '15m' ? start + 3 * step : start + step, o: 70, h: 72, l: 69, c: 71 }] })));
  assert.deepEqual(pacifica.perp, prices);
  assert.equal(pacifica.end, start + 3 * step);
});

function cacheWindow() {
  const rows = Array.from({ length: 14 }, (_, i) => ({
    ...prices, time: start + (i - 12) * step, availableAt: start + (i - 11) * step,
    volume: i < 12 ? 4 : i === 12 ? 8 : 1000,
  }));
  return { exchange: 'bulk', symbol: 'SOL', mode: 'live', priceBasis: 'trade', until: start + 2 * step,
    spot: rows, perp: rows.slice(12).map(row => ({ ...row })) };
}

test('verified worker history avoids network and excludes later candles and post-selection revisions', async () => {
  const cache = cacheWindow();
  cache.spot.push({ ...cache.spot[12], availableAt: cache.until, volume: 900 });
  cache.perp.push({ ...cache.perp[0], availableAt: cache.until, high: 80 });
  const reads = [];
  const result = await clickCandle('bulk', selection, { now: cache.until + 1000,
    readCache: venue => { reads.push(venue); return cache; },
    fetcher: () => { reads.push('network'); return offline(); } });
  assert.deepEqual(reads, ['bulk']);
  assert.equal(result.volumeRatio, 2);
  assert.equal(result.perp.high, 72);
  assert.equal(result.end, start + step);
  const oracle = await clickCandle('jupiter', { ...selection, symbol: 'SOLUSD', exchange: 'Jupiter Perps' }, {
    now: cache.until, readCache: () => ({ ...cache, exchange: 'jupiter', priceBasis: 'oracle',
      perp: [{ ...cache.perp[0], volume: null }] }), fetcher: offline });
  assert.equal(oracle.oracle, true);
  assert.equal(oracle.perp.volume, null);
});

test('unusable, stale, partial, conflicting or mismatched cache entries trigger independent reads', async () => {
  for (const mutate of [
    () => { throw Error('storage unavailable'); }, data => data.exchange = 'pacifica',
    data => data.symbol = 'ETH', data => data.mode = 'demo', data => data.priceBasis = 'oracle',
    data => data.until -= step, data => data.until += step, data => data.historyError = 'incomplete',
    data => data.intervalMs = minute, data => data.spot.shift(), data => data.spot.splice(12, 1),
    data => data.availabilityBasis = 'synthetic', data => data.spot[0].availabilityBasis = 'unknown',
    data => data.perp[0].isFinal = 'false',
    data => data.spot[0].volume = 0, data => data.perp[0].high++, data => data.perp[0].isFinal = false,
    data => data.perp[0].volume = 0, data => data.perp[0].availableAt++, data => data.spot[0].availableAt++,
    data => data.perp.push({ ...data.perp[0], high: 74 }), data => data.spot[1].close = 75,
  ]) {
    let calls = 0;
    const fallback = options(() => { calls++; return [bulk(start)]; });
    const result = await clickCandle('bulk', selection, { ...fallback, now: start + 2 * step,
      readCache: () => { const data = cacheWindow(); mutate(data); return data; } });
    assert.equal(calls, 1, String(mutate));
    assert.equal(result.spot, null);
    assert.equal(result.perp.volume, 20);
  }
  let reads = 0;
  await clickCandle('bulk', { ...selection, minutes: 1 },
    { ...options(() => [bulk(start)]), readCache: () => reads++ });
  assert.equal(reads, 0);
});

test('a cache-only lookup survives worker restarts and expires at the next close without refreshing', async () => {
  const cache = cacheWindow();
  let clock = cache.until + 10_000;
  const memory = {};
  const session = {
    async set(values) { Object.assign(memory, structuredClone(values)); },
    async get(key) { return { [key]: structuredClone(memory[key]) }; },
  };
  let reads = 0;
  const service = () => createLiveService({ clock: () => clock, session,
    fetcher: () => { reads++; return offline(); }, load: () => { reads++; return cache; } });
  const original = service();
  assert.equal(await original.cachedBars('bulk'), null);
  assert.equal(reads, 0);
  await original.refresh('bulk', 'fixture');
  assert.equal(await original.cachedBars('bulk'), cache);
  const resumed = service();
  assert.equal(await resumed.cachedBars('pacifica'), null);
  const result = await clickCandle('bulk', selection, { now: clock, readCache: resumed.cachedBars, fetcher: offline });
  assert.equal(result.volumeRatio, 2);
  clock = cache.until + step;
  assert.equal(await original.cachedBars('bulk'), null);
  assert.equal(await resumed.cachedBars('bulk'), null);
  assert.equal(await service().cachedBars('bulk'), null);
  assert.equal(reads, 2);
});

test('a direct Pacifica fallback rejects invalid, unfinished, late or non-traded candles', async () => {
  const bar = { ...selection, exchange: 'Pacifica', symbol: 'SOL', minutes: 15 };
  const end = start + 3 * step;
  const inspect = patch => clickCandle('pacifica', bar, options(params => {
    const row = { s: 'SOL', i: params.get('interval'), t: start, o: 70, h: 72, l: 69, c: 71 };
    return { success: true, data: [row.i === '5m' ? { ...row, T: start + step } : { ...row, T: end, ...patch }] };
  }));
  assert.equal((await inspect({ v: '0.1', isFinal: true, availableAt: end })).perp.close, 71);
  for (const patch of [{ isFinal: false }, { v: 0 }, { v: -1 }, { v: true }, { n: 0 }, { n: 1.5 },
    { availabilityBasis: 'synthetic' }, { availableAt: end + 1 }, { c: [71] }])
    await assert.rejects(inspect(patch));
});

test('a long Pacifica preview can verify its native timeframe when the five-minute feed is empty', async () => {
  const bar = { ...selection, exchange: 'Pacifica', symbol: 'SOL', minutes: 15 };
  const intervals = [];
  const inspect = patch => clickCandle('pacifica', bar, options(params => {
    const i = params.get('interval');
    intervals.push(i);
    return { success: true, data: i === '5m' ? [] : [
      { s: 'SOL', i, t: start, T: start + 3 * step, o: 70, h: 72, l: 69, c: 71, n: 1, ...patch },
    ] };
  }));
  assert.deepEqual((await inspect({})).perp, prices);
  assert.deepEqual(intervals, ['5m', '15m']);
  await assert.rejects(inspect({ c: 72 }));
});

test('BTC and ETH charts require the exact venue display, tab asset and cache key for every market', async () => {
  for (const symbol of ['BTC','ETH']) {
    const charts = {bulk:['BULK',symbol+'-USD'], pacifica:['Pacifica',symbol], phoenix:['Phoenix',symbol],
      gmtrade:['GMX',symbol+'/USD'], jupiter:['Jupiter Perps',symbol+'USD']};
    for (const [venue,[exchange,contract]] of Object.entries(charts)) {
      const oracle = ['gmtrade','jupiter'].includes(venue);
      const bar = {...selection, exchange, symbol:contract};
      const cache = {...cacheWindow(), exchange:venue, symbol, priceBasis:oracle ? 'oracle' : 'trade'};
      const opts = {now:cache.until, symbol, readCache:(v,s) => {
        assert.deepEqual([v,s],[venue,symbol]); return cache;
      },fetcher:offline};
      const result = await clickCandle(venue,bar,opts);
      assert.equal(result.oracle,oracle);
      assert.equal(result.volumeRatio,2);
      await assert.rejects(clickCandle(venue, bar, {...opts,symbol:'SOL'}));
      await assert.rejects(clickCandle(venue, bar, {...opts,readCache:() => cacheWindow()}));
    }
  }
});

test('BTC/ETH one-minute selection joins each verified pool to the matching BULK market', async () => {
  const {reviewMarkets} = await import('../extension/review-markets.js');
  for (const symbol of ['BTC','ETH']) {
    const spec = reviewMarkets[symbol];
    const fetcher = async href => {
      const url = new URL(href);
      if (url.hostname !== pool) {
        assert.ok(url.href.includes(symbol+'-USD'));
        return Response.json([bulk(start)]);
      }
      assert.equal(url.searchParams.get('aggregate'),'1');
      assert.ok(url.pathname.includes(spec.pool));
      return Response.json({meta:{base:{address:spec.token,coingecko_coin_id:spec.coin},
        quote:{address:spec.counter,coingecko_coin_id:spec.counterCoin}},
        data:{attributes:{ohlcv_list:Array.from({length:13},(_,i) => [(start-i*minute)/1000,69,71,68,70,i ? 4:8])}}});
    };
    const result = await clickCandle('bulk',{...selection,minutes:1,symbol:symbol+'-USD'},{symbol,now,fetcher});
    assert.equal(result.volumeRatio,2);
  }
});
