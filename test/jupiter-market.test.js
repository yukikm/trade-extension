import test from 'node:test';
import assert from 'node:assert/strict';
import { jupiterPerpRequest } from '../extension/jupiter-market.js';

test('Jupiter requests SOLUSD closed oracle OHLC without claiming traded volume', () => {
  const from = Date.UTC(2026, 11, 6);
  const spec = jupiterPerpRequest(from, from + 300000);
  assert.equal(spec.url.origin, 'https://perps-api.jup.ag');
  assert.equal(spec.url.searchParams.get('symbol'), 'SOLUSD');
  assert.equal(spec.url.searchParams.get('resolution'), '5');
  assert.equal(spec.url.searchParams.get('to'), String(from / 1000 + 299));
  const data = { s: 'ok', t: [from / 1000], o: [57], h: [60], l: [55], c: [59], v: [100] };
  assert.deepEqual(spec.extract(data).map(spec.unpack), [[from, 57, 60, 55, 59, null]]);
  assert.deepEqual(spec.extract({ s: 'no_data' }), []);
  assert.equal(spec.extract({ ...data, h: [] }), null);
  assert.equal(spec.extract({ ...data, s: 'error' }), null);
});
