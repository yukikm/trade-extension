import test from 'node:test';
import assert from 'node:assert/strict';
import { clickMarket } from '../extension/click-market.js';

const BAR = 300_000;
const time = Date.UTC(2026, 11, 4, 12);
const now = time + 23_000;
const from = time - 13 * BAR;
const candles = Array.from({ length: 13 }, (_, i) => ({
  time: time - (i + 1) * BAR,
  open: 100, high: i === 12 ? 500 : 103 + i, low: i === 12 ? 10 : 98 - i,
  close: i === 0 ? 101 : i === 12 ? 80 : 100, volume: 2,
}));
const expected = { time, close: 101, change15: 1, change60: 26.25, high: 114, low: 87, oracle: false };
const sol = (perp, extra = {}) => async () => ({ until: time, priceBasis: 'trade', perp, ...extra });
const bulk = ({ time, open, high, low, close, volume }) => [time, open, high, low, close, volume];

test('SOL uses the existing worker read and only the latest complete hour for its price range', async () => {
  const calls = [];
  const readSol = async venue => {
    calls.push(venue);
    return sol([...candles, { ...candles[0], time, close: 102 }, { ...candles[0], time: from - BAR, high: 600 }])();
  };
  const result = await clickMarket('bulk', 'SOL', { now, readSol, fetcher: () => calls.push('network') });
  assert.deepEqual(result, expected);
  assert.deepEqual(calls, ['bulk']);
  const reference = sol(candles.map(bar => ({ ...bar, volume: null })), { priceBasis: 'oracle' });
  assert.deepEqual(await clickMarket('jupiter', 'SOL', { now, readSol: reference }), { ...expected, oracle: true });
});

test('missing data affects only the comparisons and range that require the missing candle', async () => {
  const metrics = without => clickMarket('bulk', 'SOL', {
    now, readSol: sol(candles.filter((_, i) => i !== without)),
  });
  assert.deepEqual(await metrics(12), { ...expected, change60: null });
  assert.deepEqual(await metrics(3), { ...expected, change15: null, high: null, low: null });
  assert.deepEqual(await metrics(6), { ...expected, high: null, low: null });
  assert.equal(await metrics(0), null);
});

test('stale, mismatched, conflicting, synthetic, partial and untraded cached prices stay unavailable', async () => {
  const first = candles[0];
  const reads = [
    sol(candles, { until: time - BAR }), sol(candles, { exchange: 'phoenix' }),
    sol(candles, { symbol: 'ETH' }), sol(candles, { mode: 'demo' }), sol(candles, { priceBasis: 'oracle' }),
    sol([...candles, { ...first, close: 102 }]),
    ...[{ isFinal: false }, { volume: 0 }, { availableAt: time + 1 }, { low: 102 }].map(patch =>
      sol([{ ...first, ...patch }, ...candles.slice(1)])),
    async () => { throw new Error('offline'); },
  ];
  let requests = 0;
  for (const readSol of reads) {
    assert.equal(await clickMarket('bulk', 'SOL', { now, readSol, fetcher: () => requests++ }), null);
  }
  assert.equal(requests, 0);
});

test('BULK requests one bounded public contract window and ignores another market and current candle', async () => {
  const requests = [];
  const fetcher = async (href, options) => {
    requests.push({ url: new URL(href), options });
    return Response.json([...candles.map(bulk), bulk({ ...candles[0], time, close: 102 }),
      { s: 'SOL-USD', i: '5m', t: time - BAR, o: 100, h: 120, l: 90, c: 115, v: 10 }]);
  };
  const readSol = () => requests.push('wrong-cache');
  assert.deepEqual(await clickMarket('bulk', 'BTC', { now, fetcher, readSol }), expected);
  assert.equal(requests.length, 1);
  const [{ url, options }] = requests;
  assert.equal(url.origin + url.pathname, 'https://mainnet-api1.bulk.trade/api/v1/klines');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    symbol: 'BTC-USD', interval: '5m', startTime: String(from), endTime: String(time - 1), limit: '13',
  });
  assert.equal(options.credentials, 'omit');
  assert.equal(options.referrerPolicy, 'no-referrer');
  assert.equal(options.redirect, 'error');
  assert.equal(options.body, undefined);
});

test('Pacifica checks each trade candle against the requested symbol and interval', async () => {
  const fetcher = async href => {
    const url = new URL(href);
    assert.equal(url.origin + url.pathname, 'https://api.pacifica.fi/api/v1/kline');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      symbol: 'ETH', interval: '5m', start_time: String(from), end_time: String(time - 1),
    });
    const data = candles.map(b => ({ s: 'ETH', i: '5m', t: b.time, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
    return Response.json({ success: true, data: [...data, { ...data[0], s: 'SOL', c: 102 }, { ...data[0], i: '1m', c: 102 }] });
  };
  assert.deepEqual(await clickMarket('pacifica', 'ETH', { now, fetcher }), expected);
});

test('Phoenix requires the requested symbol, completed exchange-native bars and exact time window', async () => {
  const read = patch => clickMarket('phoenix', 'BTC', { now, fetcher: async href => {
    const url = new URL(href);
    assert.equal(url.origin + url.pathname, 'https://perp-api.phoenix.trade/v1/candles_v2/BTC');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      timeframe: '5m', from: String(from), to: String(time), limit: '13', includePartial: 'false',
    });
    const bars = candles.map(b => ({ ...b, isFinal: true }));
    return Response.json({ symbol: 'BTC', timeframe: '5m', from, to: time, bars, ...patch });
  } });
  assert.deepEqual(await read({}), expected);
  assert.equal(await read({ symbol: 'SOL' }), null);
  assert.equal(await read({ bars: [{ ...candles[0], isFinal: true, externalSource: 'other' }] }), null);
});

test('Jupiter and GMTrade expose reference prices and do not silently use a SOL series', async () => {
  const jupiter = async href => {
    const url = new URL(href);
    assert.equal(url.hostname, 'perps-api.jup.ag');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      symbol: 'BTCUSD', resolution: '5', from: String(from / 1000), to: String(time / 1000 - 1),
    });
    return Response.json({ s: 'ok', t: candles.map(b => b.time / 1000), o: candles.map(b => b.open),
      h: candles.map(b => b.high), l: candles.map(b => b.low), c: candles.map(b => b.close) });
  };
  assert.deepEqual(await clickMarket('jupiter', 'BTC', { now, fetcher: jupiter }), { ...expected, oracle: true });
  const gmtrade = tokenSymbol => async href => {
    const url = new URL(href);
    assert.equal(url.hostname, 'gmtrade-web-backend.gmtrade.xyz');
    assert.deepEqual(Object.fromEntries(url.searchParams), { tokenSymbol: 'ETH', period: '5m', limit: '14' });
    return Response.json({ tokenSymbol, period: '5m', candles: [
      [time / 1000, 1, 1, 1, 1], ...candles.map(b => [b.time / 1000, b.open, b.high, b.low, b.close]),
    ] });
  };
  assert.deepEqual(await clickMarket('gmtrade', 'ETH', { now, fetcher: gmtrade('ETH') }), { ...expected, oracle: true });
  assert.equal(await clickMarket('gmtrade', 'ETH', { now, fetcher: gmtrade('SOL') }), null);
});

test('invalid symbols and unsupported venues cannot initiate reads, and unavailable markets return null', async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return new Response('', { status: 404 }); };
  for (const [venue, symbol] of [
    ['other', 'SOL'], ['bulk', 'BTC-USD'], ['phoenix', '../SOL'], ['pacifica', 'SOL?foo'],
    ['gmtrade', 'eth'], ['bulk', ''], ['jupiter', 'NEAR/USD'], ['phoenix', 'A'.repeat(33)],
  ]) assert.equal(await clickMarket(venue, symbol, { now, fetcher, readSol: fetcher }), null);
  assert.equal(calls, 0);
  for (const [venue, symbol] of [['gmtrade', 'NEAR'], ['jupiter', 'NEAR'], ['phoenix', 'A'.repeat(32)]])
    assert.equal(await clickMarket(venue, symbol, { now, fetcher }), null);
  assert.equal(calls, 3);
});
