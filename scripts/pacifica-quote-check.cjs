const assert = require('node:assert/strict');

// Keep the requests the installed extension actually made. A later public read
// can contain a trade or candle that was unavailable when the panel decided.
function observePublicRequests(context, worker) {
  let snapshot = {};
  context.on('request', (request) => {
    if (request.serviceWorker()?.url() !== worker.url()) return;
    const url = new URL(request.url());
    if (url.origin !== 'https://api.pacifica.fi' || url.searchParams.get('symbol') !== 'SOL') return;
    if (url.pathname === '/api/v1/trades') snapshot = { ...snapshot, trades: request };
    if (url.pathname === '/api/v1/kline' && url.searchParams.get('interval') === '5m')
      snapshot = { ...snapshot, candles: request };
  });
  return () => snapshot;
}

async function responseRows(request) {
  const response = await request?.response();
  assert.ok(response, 'Missing Pacifica response from the extension worker');
  assert.ok(response.ok(), 'Pacifica public API returned ' + response.status());
  const body = await response.json();
  assert.ok(body.success === true && Array.isArray(body.data), 'Pacifica response missing data');
  return body.data;
}

async function assertMarketHold(snapshot, now) {
  const [trades, candles] = await Promise.all([responseRows(snapshot.trades), responseRows(snapshot.candles)]);
  const fills = trades.filter((row) => ['fulfill_maker', 'fulfill_taker'].includes(row.event_type));
  assert.ok(fills.every((fill) => Number.isSafeInteger(fill.created_at) && (fill.symbol == null || fill.symbol === 'SOL')),
    'Cannot verify the market or timestamp of a Pacifica fill');
  const latest = fills.reduce((time, fill) => Math.max(time, fill.created_at), -Infinity);
  if (latest > now - 60_000 && latest <= now) {
    const prices = new Set();
    for (const fill of fills.filter((fill) => fill.created_at === latest)) {
      const price = Number(fill.price);
      assert.ok(typeof fill.price === 'string' && /^\d+(?:\.\d+)?$/.test(fill.price) &&
        Number.isFinite(price) && price > 0, 'Invalid latest SOL fill price');
      prices.add(price);
    }
    assert.ok(prices.size > 1, 'A unique fresh SOL trade price was available');
  }
  const bar = 300_000;
  const lastClosed = Math.floor(now / bar) * bar - bar;
  assert.ok(candles.every((row) => row.s === 'SOL' && row.i === '5m' &&
    Number.isSafeInteger(row.t) && (row.t !== lastClosed || row.v === 0 ||
      (typeof row.v === 'string' && /^0+(?:\.0+)?$/.test(row.v)))),
    'The latest confirmed SOL candle is available or its identity is unclear');
}

module.exports = { observePublicRequests, assertMarketHold };
