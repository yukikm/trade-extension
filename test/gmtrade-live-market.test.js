import test from 'node:test';
import assert from 'node:assert/strict';
import { gmtradeCandleRequest, gmtradeTicker } from '../extension/gmtrade-live-market.js';

const row = {
  tokenAddress: 'So1Zu7vPQQxrguzUehKAyVLpjcc769zxgBuDAsxTUMH', tokenSymbol: 'SOL',
  minPrice: '59107850814682445500000', maxPrice: '59114949024047336500000',
  updatedAt: 1796750603000, timestamp: 1796750603,
};

test('GMTrade SOL oracle midpoint uses token decimals, both bounds and the venue timestamp', () => {
  const result = gmtradeTicker.read([{ tokenSymbol: 'ETH' }, row]);
  assert.ok(Math.abs(result.price - 59.11139991936489) < 1e-10);
  assert.equal(result.observedAt, row.updatedAt);
  assert.equal(gmtradeTicker.priceKind, 'oracle-mid');
  for (const patch of [{ tokenAddress: 'other' }, { tokenSymbol: 'WSOL' }, { minPrice: '' },
    { minPrice: '0' }, { minPrice: row.maxPrice, maxPrice: row.minPrice }, { timestamp: row.timestamp - 10 }])
    assert.throws(() => gmtradeTicker.read([{ ...row, ...patch }]));
  assert.throws(() => gmtradeTicker.read([row, row]));
});

test('GMTrade charts require a matching SOL interval and preserve unknown volume', () => {
  const { url, extract, unpack } = gmtradeCandleRequest();
  assert.equal(url.searchParams.get('tokenSymbol'), 'SOL');
  assert.equal(url.searchParams.get('period'), '5m');
  assert.match(url.origin, /^https:\/\/gmtrade-web-backend\.gmtrade\.xyz$/);
  const row = [1796750400, 59, 60, 56, 58];
  assert.deepEqual(extract({ tokenSymbol: 'SOL', period: '5m', candles: [row] }), [row]);
  assert.equal(extract({ tokenSymbol: 'SOL', period: '1m', candles: [row] }), false);
  assert.equal(extract({ tokenSymbol: 'BTC', period: '5m', candles: [row] }), false);
  assert.equal(unpack(row.slice(0, 4)), null);
  assert.deepEqual(unpack(row), [1796750400000, 59, 60, 56, 58, null]);
});

test('GMTrade snapshot preserves venue timestamp and separates the published base fees', async () => {
  const {gmtradeMetrics} = await import('../extension/gmtrade-live-market.js');
  const updatedAt=Math.floor(Date.now()/1000)*1000;
  const [current, schedule]=await gmtradeMetrics(async()=>Response.json([{...row,updatedAt,timestamp:updatedAt/1000}]));
  assert.equal(current.observedAt,updatedAt);
  assert.match(current.lines[0],/59\.11139992/);
  assert.match(schedule.source,/docs\.gmtrade\.xyz/);
  assert.match(schedule.lines[0],/0\.040%.*0\.060%/);
  const [old]=await gmtradeMetrics(async()=>Response.json([{...row,updatedAt:1000000,timestamp:1000}]));
  assert.equal(old.observedAt,undefined);
  assert.match(old.lines[0],/保留/);
});
