import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import acceptance from '../scripts/pacifica-quote-check.cjs';

const { observePublicRequests, assertMarketHold } = acceptance;
const bar = 300_000;
const boundary = Date.UTC(2026, 11, 9, 12);
const now = boundary + 15_000;
const fill = (price, created_at = now - 1) => ({ event_type: 'fulfill_taker', price, created_at });
const candle = { s: 'SOL', i: '5m', t: boundary - bar };
const request = (data) => ({
  response: async () => ({ ok: () => true, status: () => 200, json: async () => ({ success: true, data }) }),
});
const check = (trades, candles = []) => assertMarketHold({ trades: request(trades), candles: request(candles) }, now);

test('Pacifica acceptance permits a hold with no fills or ambiguous latest prices and no confirmed candle', async () => {
  await check([]);
  await check([fill('61'), fill('60'), fill('59', now - 2)]);
  await check([fill('60', now - 60_000)]);
  await check([], [{ ...candle, v: '0.000' }]);
});

test('Pacifica acceptance rejects a hold when a unique fresh trade or the last closed candle is available', async () => {
  await assert.rejects(check([fill('61'), fill('61.00')]), /unique fresh SOL/);
  await assert.rejects(check([fill('60', now - 2), fill('59', now - 2), fill('61')]), /unique fresh SOL/);
  await assert.rejects(check([fill('61'), fill('60')], [candle]), /latest confirmed SOL candle/);
  await assert.rejects(check([], [candle]), /latest confirmed SOL candle/);
});

test('Pacifica acceptance checks the worker responses from the observed hold even after another fill arrives', async () => {
  const context = new EventEmitter();
  const worker = { url: () => 'chrome-extension://extension/background.js' };
  const snapshot = observePublicRequests(context, worker);
  function emit(path, data, source = worker) {
    context.emit('request', {
      ...request(data), serviceWorker: () => source, url: () => 'https://api.pacifica.fi/api/v1/' + path,
    });
  }
  emit('trades?symbol=SOL', []);
  emit('kline?symbol=SOL&interval=5m', []);
  const held = snapshot();
  emit('trades?symbol=SOL', [fill('61')], null); // The venue page has its own market feed.
  assert.equal(snapshot(), held);
  emit('trades?symbol=SOL', [fill('62')]);
  await assertMarketHold(held, now);
  await assert.rejects(assertMarketHold(snapshot(), now), /unique fresh SOL/);
});
