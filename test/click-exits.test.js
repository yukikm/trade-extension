import test from 'node:test';
import assert from 'node:assert/strict';
import { clickExits } from '../extension/click-exits.js';

const start = Date.UTC(2026, 11, 4);
const bar = 300_000;
const day = 86_400_000;
const now = start + 2 * day;
const trade = {
  side: 'long', entry: '10.01', quantity: '2.5', exit: '11.01',
  openedAt: start, closedAt: start + bar, account: 'private-account',
};
const candle = (index, open, volume = 3) => [start + index * bar, open, 20, 1, 12, volume];

test('one public day supplies three gross comparisons using opens, without sending execution data', async () => {
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url: new URL(url), options });
    return Response.json([candle(12, 9.99), candle(3, 11.11), candle(6, 10.01)]);
  };
  const results = await clickExits('bulk', 'NEAR-USD', trade, { now, fetcher });
  assert.deepEqual(results, [
    { minutes: 15, time: start + 3 * bar, price: 11.11, gross: 2.75, difference: 0.25 },
    { minutes: 30, time: start + 6 * bar, price: 10.01, gross: 0, difference: -2.5 },
    { minutes: 60, time: start + 12 * bar, price: 9.99, gross: -0.05, difference: -2.55 },
  ]);
  assert.equal(requests.length, 1);
  const [{ url, options }] = requests;
  assert.equal(url.origin + url.pathname, 'https://mainnet-api1.bulk.trade/api/v1/klines');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    symbol: 'NEAR-USD', interval: '5m', startTime: String(start), endTime: String(start + day - 1), limit: '864',
  });
  assert.equal(options.credentials, 'omit');
  assert.equal(options.referrerPolicy, 'no-referrer');
  assert.equal(options.redirect, 'error');
  assert.equal(options.body, undefined);
  assert.equal(options.headers, undefined);
});

test('shorts wait for the first boundary after the full hold and for its candle to finish', async () => {
  const fetcher = async () => Response.json({ success: true, data: [3, 4, 7].map(i => ({
    t: start + i * bar, s: 'SOL', i: '5m', o: 9.01, h: 10, l: 9, c: 10, v: 1,
  })) });
  for (const offset of [{ openedAt: start + 1 }, { openedAfterMs: true }]) {
    const short = { ...trade, ...offset, side: 'short' };
    const results = await clickExits('pacifica', 'SOL', short, { now: start + 8 * bar - 1, fetcher });
    assert.deepEqual(results, [{ minutes: 15, time: start + 4 * bar, price: 9.01, gross: 2.5, difference: 5 }]);
  }
});

test('a missing, conflicting, late, untraded or wrong-contract price is never replaced by a later candle', async () => {
  const row = { t: start + 6 * bar, s: 'SOL-USD', i: '5m', o: 9, h: 10, l: 9, c: 10, v: 1 };
  const fetcher = async () => Response.json([
    candle(3, 10), candle(3, 11), candle(4, 9),
    { ...row, availableAt: start + 7 * bar + 1 }, { ...row, s: 'NEAR-USD' },
    candle(12, 10, 0), candle(13, 11),
  ]);
  assert.deepEqual(await clickExits('bulk', 'SOL', trade, { now, fetcher }), []);
});

test('only confirmed targets are returned across UTC days and a failed day does not fabricate exits', async () => {
  const late = { ...trade, openedAt: start + day - 6 * bar, closedAt: start + day - 5 * bar };
  const requests = [];
  const fetcher = async href => {
    const from = Number(new URL(href).searchParams.get('startTime'));
    requests.push(from);
    return from === start ? new Response('', { status: 500 }) : Response.json([candle(288, 10.01)]);
  };
  const results = await clickExits('bulk', 'SOL-USD', late, { now, fetcher });
  assert.deepEqual(requests.sort(), [start, start + day]);
  assert.deepEqual(results, [{ minutes: 30, time: start + day, price: 10.01, gross: 0, difference: -2.5 }]);
});

test('invalid inputs, non-traded markets and premature requests never contact an exchange', async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return Response.json([]); };
  for (const patch of [
    { side: 'buy' }, { quantity: 0 }, { entry: null }, { exit: Infinity }, { openedAt: -1 },
    { openedAt: trade.closedAt + 1 }, { closedAt: now + 1 }, { closedAt: now, closedAfterMs: true },
  ]) assert.deepEqual(await clickExits('bulk', 'SOL', { ...trade, ...patch }, { now, fetcher }), []);
  for (const [venue, symbol] of [['bulk', 'NEAR/SOL'], ['phoenix', 'BTC-PERP'], ['jupiter', 'SOL'], ['gmtrade', 'SOL']])
    assert.deepEqual(await clickExits(venue, symbol, trade, { now, fetcher }), []);
  assert.deepEqual(await clickExits('bulk', 'SOL', trade, { now: start + 4 * bar - 1, fetcher }), []);
  assert.deepEqual(await clickExits('bulk', 'SOL', trade, { now, signal: AbortSignal.abort(), fetcher }), []);
  assert.equal(calls, 0);
});

test('a response arriving after the selection was cancelled cannot supply an exit', async () => {
  const controller = new AbortController();
  const fetcher = async () => {
    controller.abort();
    return Response.json([candle(3, 10)]);
  };
  const results = await clickExits('bulk', 'SOL', trade, { now, signal: controller.signal, fetcher });
  assert.deepEqual(results, []);
});
