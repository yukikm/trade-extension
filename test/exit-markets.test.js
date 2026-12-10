import test from 'node:test';
import assert from 'node:assert/strict';
import { createExitMarkets, missingExitDays, loadExitDays, EXIT_DAY_LIMIT } from '../extension/exit-markets.js';
import { loadExitDay, loadMarket } from '../extension/market.js';
import { compareExits } from '../extension/exit-comparison.js';

const DAY = 86_400_000;
const BAR = 300_000;
const start = Date.UTC(2026, 11, 4);
const now = start + 3 * DAY;
const position = (symbol, venue = 'bulk') => ({ symbol, venue, account: 'private-account' });
const cache = () => ({ bars: new Map() });
const row = (position, ...times) => ({ position, results: times.map(missingExitBarAt => ({ missingExitBarAt })) });
const day = (offset, contract = 'SOL-USD') => ({ contract, time: start + offset * DAY });

const roundTrip = {
  ...position('SOL'), side: 'long', openedAt: start, closedAt: start + BAR,
  netExact: '0', costExact: '0',
  events: [{ type: 'fill', action: '新規', time: start, quantity: '1', price: '100', fee: '0' }],
};
const compare = (marketFor, minutes) => compareExits({
  positions: [roundTrip], marketFor, venue: 'bulk', asOf: now, minutes, feeBps: 0, slippageBps: 0,
});
const marketWith = raw => loadMarket('bulk', { now, allowPerpOnly: true, fetcher: async url =>
  url.includes('bulk.trade') ? new Response(raw) : Response.json({ data: { attributes: { ohlcv_list: [] } } }) });

test('a conflicting dashboard opening stays blocked even when a different exit fetches the same day', async () => {
  const candle = (t, o) => [t, o, 101, 99, 100, 1];
  const at = start + BAR;
  const { perp } = await marketWith(JSON.stringify([
    candle(start, 100), candle(at, '100.000000000000000001'), candle(at, 100),
  ]));
  assert.deepEqual(perp.map(bar => bar.time), [start]);
  const options = { venue: 'bulk', historicalExits: cache(), perp, now };
  const market = createExitMarkets(options);
  const before = compare(market, [5, 15]);
  assert.equal(before.rows[0].results[0].missingExitBarAt, undefined);
  const days = missingExitDays(before.rows, market);
  assert.deepEqual(days, [day(0)]);
  await loadExitDays(days, { ...options, fetcher: async () =>
    Response.json([candle(at, 101), candle(start + 3 * BAR, 99)]) });
  const after = compare(createExitMarkets(options), [5, 15]);
  assert.equal(after.common, 0);
  assert.equal(after.rows[0].results[0].status, 'held');
  assert.equal(after.rows[0].results[1].netExact, '-1');
});

test('dashboard and backfill preserve the original decimal openings across half-cent and sign boundaries', async () => {
  const raw = `[[${start + BAR},100.004999999999999999,101,99,100,1],
    [${start + 3 * BAR},"99.999999999999999999",101,99,100,1]]`;
  const { perp } = await marketWith(raw);
  assert.ok(perp.every(bar => Number.isFinite(bar.open)));
  const historicalExits = cache();
  await loadExitDays([day(0)], { venue: 'bulk', historicalExits, now, fetcher: async () => new Response(raw) });
  for (const data of [{ perp }, { historicalExits }]) {
    const result = compare(createExitMarkets({ venue: 'bulk', ...data }), [5, 15]);
    assert.deepEqual(result.scenarios.map(s => s.total), ['0.004999999999999999', '-0.000000000000000001']);
    assert.equal(result.scenarios[1].worsened, 1);
  }
});

test('BULK does not use another contract, an unfinished bar or a late price as an on-time exit', async () => {
  const bar = { s: 'SOL-USD', i: '5m', o: 100, h: 101, l: 98, c: 100, v: 3 };
  const historicalExits = cache();
  const fetcher = async () => Response.json([
    { ...bar, t: start, s: 'NEAR-USD' },
    { ...bar, t: start + BAR, availableAt: start + 2 * BAR + 1, availabilityBasis: 'published' },
    { ...bar, t: start + 2 * BAR, i: '1m' },
    { ...bar, t: start + 3 * BAR, isFinal: false },
    { ...bar, t: start + 4 * BAR },
  ]);
  await loadExitDays([day(0)], { venue: 'bulk', historicalExits, now, fetcher });
  const market = createExitMarkets({ venue: 'bulk', historicalExits });
  assert.deepEqual(market(roundTrip).perp.map(b => b.time), [start + BAR, start + 4 * BAR]);
  const result = compare(market, [5, 20]);
  assert.equal(result.common, 0);
  assert.match(result.rows[0].results[0].reason, /終了まで/);
  assert.equal(result.rows[0].results[1].netExact, '0');
});

test('Phoenix does not form an exit from an explicit zero or invalid fill count', async () => {
  const fetcher = async () => Response.json({
    symbol: 'SOL', timeframe: '5m', from: start, to: start + DAY,
    bars: ['0', -1, '1'].map((tradeCount, i) => ({
      time: start + i * BAR, isFinal: true, open: 100, high: 101, low: 99, close: 100, volume: 3, tradeCount,
    })),
  });
  const bars = await loadExitDay('phoenix', 'SOL', start, { now, fetcher });
  assert.deepEqual(bars.map(b => b.time), [start + 2 * BAR]);
});

test('late revisions do not add candles to the dashboard coverage count or rewrite a historical exit', async () => {
  const bars = Array.from({ length: 864 }, (_, i) => ({
    t: start + i * BAR, o: 100, h: 101, l: 99, c: 100, v: 5,
  }));
  bars.push({ ...bars[1], o: 101, c: 101, availableAt: start + 2 * BAR + 1000, availabilityBasis: 'published' });
  const { perp, missingPerp } = await marketWith(JSON.stringify(bars));
  assert.equal(missingPerp, 0);
  assert.equal(perp.length, 864);
  assert.equal(perp[1].close, 100);
  const result = compare(createExitMarkets({ venue: 'bulk', perp }), [5]);
  assert.equal(result.scenarios[0].total, '0');
  bars.splice(1, 1);
  const lateOnly = await marketWith(JSON.stringify(bars));
  assert.equal(lateOnly.missingPerp, 1);
  assert.equal(lateOnly.perp.some(bar => bar.time === start + BAR), false);
  const held = compare(createExitMarkets({ venue: 'bulk', perp: lateOnly.perp }), [5]);
  assert.equal(held.common, 0);
  assert.equal(held.rows[0].results[0].missingExitBarAt, undefined);
});

test('conflicting backfill prices never escape as valid bars or get replaced on a subsequent same-day read', async () => {
  const venue = 'bulk', historicalExits = cache();
  const candle = (time, price) => [time, price, 102, 99, 100, 5];
  const fetcher = async () => Response.json([candle(start + BAR, 100), candle(start + BAR, 101)]);
  assert.deepEqual(await loadExitDay(venue, 'SOL', start, { now, fetcher }), []);
  await loadExitDays([day(0)], { venue, historicalExits, now: start + 2 * BAR, fetcher });
  const market = () => createExitMarkets({ venue, historicalExits });
  const rows = compare(market(), [5, 15]).rows;
  assert.equal(rows[0].results[0].missingExitBarAt, undefined);
  await loadExitDays(missingExitDays(rows, market()), { venue, historicalExits, now, fetcher: async () =>
    Response.json([candle(start + BAR, 101), candle(start + 3 * BAR, 102)]) });
  const result = compare(market(), [5, 15]);
  assert.equal(result.common, 0);
  assert.equal(result.rows[0].results[1].netExact, '2');
});

test('a price published during the initial read cannot be backdated by a later unversioned day read', async () => {
  const requestTime = start + 2 * BAR;
  const { perp } = await loadMarket('bulk', {
    now: requestTime, allowPerpOnly: true, fetcher: async href => href.includes('bulk.trade')
      ? Response.json([
          [start, 100, 101, 99, 100, 1],
          { t: start + BAR, o: 101, h: 101, l: 99, c: 100, v: 5, availableAt: requestTime + 10 },
        ])
      : Response.json({ data: { attributes: { ohlcv_list: [] } } }),
  });
  assert.deepEqual(perp.map(bar => bar.time), [start]);
  const options = { venue: 'bulk', historicalExits: cache(), perp };
  await loadExitDays([day(0)], { ...options, now: requestTime + 50, fetcher: async () =>
    Response.json([[start + BAR, 101, 101, 99, 100, 5]]) });
  const result = compare(createExitMarkets(options), [5]);
  assert.equal(result.common, 0);
  assert.match(result.rows[0].results[0].reason, /終了まで/);
});

test('only compatible traded-price series are indexed, once per contract, without mixing demo and public histories', () => {
  const historicalExits = cache();
  const perp = [{ time: start, close: 10 }];
  const extra = { time: start - BAR, close: 9 };
  historicalExits.bars.set('SOL-USD', new Map([[extra.time, extra]]));
  historicalExits.bars.set('NEAR-USD', new Map([[start, { time: start, close: 3 }]]));
  const marketFor = createExitMarkets({ venue: 'bulk', perp, historicalExits });
  const sol = marketFor(position('SOL'));
  assert.equal(sol, marketFor(position('SOL-USD')));
  assert.deepEqual(sol.perp, [...perp, extra]);
  assert.equal(sol.symbol, 'SOL');
  const near = marketFor(position('NEAR-USD'));
  assert.equal(near.symbol, 'NEAR');
  assert.deepEqual(near.perp, [{ time: start, close: 3 }]);
  assert.equal(marketFor(position('SOL', 'phoenix')), null);
  assert.equal(marketFor(position('SOL-PERP')), null);
  assert.equal(marketFor(position('NEAR')), null);
  assert.equal(createExitMarkets({ venue: 'bulk', priceBasis: 'oracle', perp })(position('SOL')), null);
  for (const venue of ['jupiter', 'gmtrade']) {
    assert.equal(createExitMarkets({ venue, perp })(position('SOL', venue)), null);
  }
  for (const venue of ['bulk', 'phoenix', 'pacifica', 'jupiter', 'gmtrade']) {
    const demo = createExitMarkets({ venue, demo: true, perp, historicalExits });
    assert.equal(demo(position('SOL', venue)).perp, perp);
    assert.equal(demo(position('NEAR-USD', venue)), null);
    assert.deepEqual(missingExitDays([row(position('SOL', venue), start - BAR)], demo), []);
  }
});

test('missing bars coalesce by UTC day and contract, excluding unresolvable revisions and non-fetchable rows', async () => {
  const historicalExits = cache();
  const perp = [{ time: start, availableAt: start + BAR + 1, close: 8 }];
  const market = () => createExitMarkets({ venue: 'bulk', historicalExits, perp });
  const rows = [
    row(position('SOL-USD'), start, start + BAR, start + DAY - BAR, start + DAY),
    row(position('SOL'), start + DAY, start + BAR, start + 2 * DAY + 1),
    row(position('NEAR-USD'), start + 2 * DAY),
    row(position('SOL', 'pacifica'), start + 2 * DAY),
  ];
  const days = missingExitDays(rows, market());
  assert.deepEqual(days, [day(2, 'NEAR-USD'), day(1), day(0)]);
  const requests = [];
  const progress = [];
  const result = await loadExitDays(days, { venue: 'bulk', historicalExits, now, onProgress: p => progress.push(p),
    fetcher: async (href, opts) => {
      const url = new URL(href);
      requests.push([url.searchParams.get('symbol'), Number(url.searchParams.get('startTime'))]);
      assert.equal(opts.credentials, 'omit');
      assert.equal(opts.referrerPolicy, 'no-referrer');
      assert.equal(href.includes('private-account'), false);
      return Response.json([[start, 12, 12, 12, 12, 20], [start + BAR, 13, 13, 13, 13, 5]]);
    } });
  assert.deepEqual(requests, days.map(d => [d.contract, d.time]));
  assert.deepEqual(result, { completed: 3, failed: 0, remaining: 0, lastError: '' });
  assert.equal(progress.length, 3);
  const refreshed = market();
  // The original bar was published late. An assumed-on-time replacement
  // from the same day must not appear in the merged series.
  const bars = refreshed(position('SOL')).perp;
  assert.equal(bars.length, 2);
  assert.equal(bars[0], perp[0]);
  assert.equal(bars[1].time, start + BAR);
  assert.deepEqual(missingExitDays(rows, refreshed), []);
  assert.deepEqual(missingExitDays([row(position('SOL'), start)], market()), []);
});

test('Pacifica requests only the canonical SOL 5m market, never a position ID or exact exit time', async () => {
  const venue = 'pacifica';
  const historicalExits = cache();
  const market = () => createExitMarkets({ venue, historicalExits });
  assert.equal(market()(position('SOL-USD', venue)), null);
  const rows = [row(position('SOL', venue), start + BAR, start + 2 * BAR)];
  const days = missingExitDays(rows, market());
  assert.deepEqual(days, [day(0, 'SOL')]);
  const fetcher = async (href, opts) => {
    const url = new URL(href);
    assert.equal(url.origin + url.pathname, 'https://api.pacifica.fi/api/v1/kline');
    assert.equal(opts.credentials, 'omit');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      symbol: 'SOL', interval: '5m', start_time: String(start), end_time: String(start + 2 * BAR - 1),
    });
    const bar = { t: start + BAR, o: 10, h: 12, l: 10, c: 11, v: 4, s: 'SOL', i: '5m' };
    return Response.json({ success: true, data: [bar, { ...bar, s: 'BTC', o: 12 }, { ...bar, i: '1m', o: 12 }] });
  };
  const result = await loadExitDays(days, { venue, historicalExits, now: start + 2 * BAR + 1, fetcher });
  assert.equal(result.completed, 1, result.lastError);
  const refreshed = market();
  const bars = refreshed(position('SOL', venue)).perp;
  assert.equal(bars.length, 1);
  assert.equal(bars[0].open, 10);
  // On the same UTC day the next completed candle may still be requested.
  assert.deepEqual(missingExitDays(rows, refreshed), days);
  await assert.rejects(loadExitDay(venue, 'BTC-PERP', start, { now, fetcher }), /契約/);
});

test('rate limits and cancellation retain completed days, ignore stale responses and leave remaining days retryable', async () => {
  const historicalExits = cache();
  const days = [day(2), day(1), day(0)];
  const options = { venue: 'bulk', historicalExits, now };
  let calls = 0;
  const results = await loadExitDays(days, { ...options, fetcher: async () => {
    if (++calls === 2) return new Response('', { status: 429 });
    return Response.json([]);
  } });
  assert.equal(calls, 2);
  assert.deepEqual([results.completed, results.failed, results.remaining], [1, 1, 1]);
  assert.match(results.lastError, /429/);
  const rows = [row(position('SOL'), ...days.map(d => d.time))];
  const remaining = () => missingExitDays(rows, createExitMarkets(options));
  assert.deepEqual(remaining(), days.slice(1));
  const run = new AbortController();
  const late = await loadExitDays(remaining(), { ...options, signal: run.signal, fetcher: async () => {
    run.abort();
    return Response.json([[start + DAY, 1, 2, 1, 1, 3]]);
  } });
  assert.equal(late.completed, 0);
  assert.equal(historicalExits.bars.get('SOL-USD').size, 0);
  assert.deepEqual(remaining(), days.slice(1));
  historicalExits.signal = AbortSignal.abort();
  const cancelled = await loadExitDays(remaining(), { ...options, fetcher: () => assert.fail() });
  assert.equal(cancelled.remaining, 2);
  assert.equal(cancelled.failed, 0);
});

test('one batch is bounded and cannot overwrite a prior cached bar', async () => {
  const historicalExits = cache();
  const previous = { time: start, close: 1 };
  historicalExits.bars.set('SOL-USD', new Map([[start, previous]]));
  const days = Array.from({ length: EXIT_DAY_LIMIT + 2 }, (_, i) => day(-i));
  const result = await loadExitDays(days, { venue: 'bulk', historicalExits, now,
    fetcher: async () => Response.json([[start, 12, 12, 12, 12, 20]]) });
  assert.equal(result.completed, EXIT_DAY_LIMIT);
  assert.equal(result.remaining, 2);
  assert.equal(historicalExits.bars.get('SOL-USD').get(start), previous);
});

test('a mixed BULK history uses separate contract prices at the same timestamp after backfill', async () => {
  const historicalExits = cache();
  const options = { venue: 'bulk', historicalExits, now };
  const positions = ['SOL-USD', 'NEAR-USD'].map(symbol => ({
    ...position(symbol), side: 'long', openedAt: start, closedAt: start + BAR,
    netExact: '0', costExact: '0',
    events: [{ type: 'fill', action: '新規', time: start, quantity: '1', price: '10', fee: '0' }],
  }));
  const compare = marketFor => compareExits({ positions, marketFor, venue: 'bulk', asOf: now,
    minutes: [5, 15], feeBps: 0, slippageBps: 0 });
  const marketFor = createExitMarkets(options);
  const before = compare(marketFor);
  assert.equal(before.common, 0);
  const days = missingExitDays(before.rows, marketFor);
  assert.equal(days.length, 2);
  await loadExitDays(days, { ...options, fetcher: async href => {
    const price = new URL(href).searchParams.get('symbol') === 'SOL-USD' ? 15 : 9;
    return Response.json([1, 3].map(i => [start + i * BAR, price, price, price, price, 1]));
  } });
  const after = compare(createExitMarkets(options));
  assert.equal(after.common, 2);
  assert.deepEqual(after.rows.map(r => r.results[0].netExact), ['5', '-1']);
  assert.deepEqual(after.scenarios.map(s => s.total), ['4', '4']);
});

test('repeated failures cannot prevent backfill of an older day beyond the first batch', async () => {
  const historicalExits = cache();
  const days = Array.from({ length: EXIT_DAY_LIMIT + 1 }, (_, i) => day(-i));
  const requests = [];
  const options = { venue: 'bulk', historicalExits, now, fetcher: async href => {
    const t = Number(new URL(href).searchParams.get('startTime'));
    requests.push(t);
    return t === days.at(-1).time ? Response.json([]) : new Response('', { status: 500 });
  } };
  assert.equal((await loadExitDays(days, options)).failed, EXIT_DAY_LIMIT);
  assert.equal((await loadExitDays(days, options)).completed, 1);
  assert.equal(requests[EXIT_DAY_LIMIT], days.at(-1).time);
});
