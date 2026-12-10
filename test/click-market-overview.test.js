import assert from 'node:assert/strict';
import test from 'node:test';
import { createMarketOverview } from '../extension/click-market-overview.js';
const bar = 300_000;
const end = Date.UTC(2026, 10, 20, 12);

test('a preview belongs to one tab, document and market and sends its displayed numbers once', async () => {
  let now = end + 30_000, allowed = true;
  const requests = [];
  const service = createMarketOverview({
    permitted: async () => allowed,
    clock: () => now,
    fetcher: async (url, options) => {
      if (url.startsWith('http://127.0.0.1:8787/')) {
        requests.push(JSON.parse(options.body));
        return Response.json({ text: 'Public spot observation', evidence: ['spotReturnPct'] });
      }
      if (url.includes('api.geckoterminal.com/')) {
        const rows = Array.from({length: 13}, (_, i) => [(end - (i + 1) * bar) / 1000, 90, 105, 89, 100, 20]);
        return Response.json({ data: { attributes: { ohlcv_list: rows } } });
      }
      return new Response('', {status: 429});
    },
  });
  const read = () => service.read(1, 'document', 'bulk', 'SOL');
  const submit = token => service.comment(1, 'document', 'bulk', 'SOL', token);
  const { market, overview } = await read();
  assert.equal(market, null);
  assert.equal(overview.spot.close, 100);
  assert.equal(overview.perpStatus, 'limited');
  assert.equal(requests.length, 0);
  for (const [tab, doc, venue, symbol] of [[2,'document','bulk','SOL'],[1,'old','bulk','SOL'],
    [1,'document','bulk','ETH'],[1,'document','phoenix','SOL']])
    assert.equal((await service.comment(tab, doc, venue, symbol, overview.token)).status, 'expired');
  allowed = false;
  assert.equal((await submit(overview.token)).status, 'disabled');
  allowed = true;
  const replacement = await read();
  assert.equal((await submit(overview.token)).status, 'expired');
  assert.equal((await submit(replacement.overview.token)).ok, true);
  assert.equal((await submit(replacement.overview.token)).status, 'expired');
  assert.deepEqual(requests, [overview.input]);
  const latest = await read();
  now = end + bar;
  assert.equal((await submit(latest.overview.token)).status, 'expired');
});

test('each market click uses one BULK or GMTrade ticker observation for quote and venue metrics', async () => {
  const now = Date.now();
  for (const [venue, url, ticker] of [
    ['bulk', 'https://mainnet-api1.bulk.trade/api/v1/ticker/SOL-USD', {
      symbol: 'SOL-USD', timestamp: String(BigInt(now + 1) * 1_000_000n - 1n),
      lastPrice: '101', markPrice: '102', fundingRate: '0.0001', openInterest: '35',
    }],
    ['gmtrade', 'https://gmtrade-web-backend.gmtrade.xyz/cache/prices/tickers', [{
      tokenSymbol: 'SOL', tokenAddress: 'So1Zu7vPQQxrguzUehKAyVLpjcc769zxgBuDAsxTUMH',
      updatedAt: now, timestamp: Math.floor(now / 1000),
      minPrice: String(100n * 10n ** 21n), maxPrice: String(102n * 10n ** 21n),
    }]],
  ]) {
    let calls = 0;
    const service = createMarketOverview({
      permitted: async () => false, clock: () => now,
      fetcher: async href => {
        if (href !== url) return new Response('', {status: 503});
        if (++calls !== 1) return new Response('', {status: 429});
        // A numeric literal one nanosecond before the next millisecond must retain its boundary.
        if (venue === 'bulk') return new Response(JSON.stringify(ticker).replace('"' + ticker.timestamp + '"', ticker.timestamp));
        return Response.json(ticker);
      },
    });
    const read = () => service.read(1, 'document', venue, 'SOL');
    const { overview } = await read();
    assert.equal(calls, 1);
    assert.equal(overview.quote.price, 101);
    assert.equal(overview.quote.observedAt, now);
    const row = overview.rows.find(row => row.source === url);
    assert.equal(row.observedAt, now);
    assert.match(row.lines[0], venue === 'bulk' ? /102/ : /101/);
    const { overview: limited } = await read();
    assert.equal(calls, 2);
    assert.equal(limited.quote, null);
    assert.equal(limited.quoteStatus, 'limited');
    const failedRow = limited.rows.find(row => row.source === url);
    assert.match(failedRow.error, /HTTP 429/);
  }
});
