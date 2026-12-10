import test from 'node:test';
import assert from 'node:assert/strict';
import { demoMarket, exitPriceBars, loadExitDay, loadMarket } from '../extension/market.js';

const step = 300000;
const now = Date.UTC(2026, 11, 7, 12, 23);
const end = Math.floor(now / step) * step;
const time = end - step;
const spotRow = (t, c = 150) => [t / 1000, 149, 152, 148, c, 1234.5];
const spotPayload = (...rows) => ({ data: { attributes: { ohlcv_list: rows } } });
const perpBar = { t: time, o: '149', h: '153', l: '148', c: '150.1', v: '12' };

test('oracle exits and prior GMTrade closes keep original JSON digits in the chart and backfill', async () => {
  const opening = '149.004999999999999999', closing = '150.000000000000000001';
  for (const venue of ['gmtrade', 'jupiter']) {
    const raw = venue === 'gmtrade'
      ? `{"tokenSymbol":"BTC","period":"5m","candles":[[${time / 1000},${opening},153,148,${closing}]]}`
      : `{"s":"ok","t":[${time / 1000}.0],"o":[${opening}],"h":[153],"l":[148],"c":[${closing}]}`;
    const fetcher = async url => url.includes('geckoterminal') ? new Response('', { status: 503 }) : new Response(raw);
    const { perp } = await loadMarket(venue, { now, symbol: 'BTC', fetcher, allowPerpOnly: true });
    assert.ok(Number.isFinite(perp[0].open) && Number.isFinite(perp[0].close));
    const backfill = await loadExitDay(venue, 'BTC', time, { now, priceBasis: 'oracle', fetcher });
    for (const [bar] of [exitPriceBars(perp), backfill]) {
      assert.equal(bar.open, opening, venue);
      assert.equal(bar.close, closing, venue);
    }
  }
});

test('conflicting GMTrade entry references cannot collapse to the same rounded close', async () => {
  const raw = `{"tokenSymbol":"ETH","period":"5m","candles":[
    [${time / 1000},149,153,148,150.000000000000000001],
    [${time / 1000},149,153,148,150.000000000000000002]]}`;
  const bars = await loadExitDay('gmtrade', 'ETH', time, {
    now, priceBasis: 'oracle', fetcher: async () => new Response(raw),
  });
  assert.deepEqual(bars, []);
  assert.deepEqual(exitPriceBars(bars), [{ time, availableAt: end }]);
});
function fakeApis(spot, perp, verify = () => {}) {
  return async (url, options) => {
    const req = new URL(url);
    verify(req, options);
    return Response.json(req.hostname === 'api.geckoterminal.com' ? spot : perp);
  };
}
test('closed SOL bars are aligned, sorted, bounded, and attributed', async () => {
  const accessed = [];
  const fetcher = fakeApis(
    spotPayload(spotRow(end), spotRow(time), spotRow(time - step)),
    [perpBar, { ...perpBar, t: time - step, v: '0' }, { ...perpBar, t: end }],
    (url, options) => {
      accessed.push(url);
      assert.equal(options.credentials, 'omit');
    }
  );
  const market = await loadMarket('bulk', { now, fetcher });
  assert.equal(market.mode, 'live');
  assert.match(market.spotSource, /CoinGecko/);
  assert.match(market.perpSource, /BULK/);
  assert.equal(
    accessed.find((x) => x.hostname.includes('bulk')).searchParams.get('endTime'),
    String(end - 1)
  );
  assert.equal(
    accessed.find((x) => x.hostname.includes('gecko')).searchParams.get('before_timestamp'),
    String(end / 1000 - 1)
  );
  assert.deepEqual(
    market.spot.map((x) => x.time),
    [time - step, time]
  );
  assert.deepEqual(
    market.perp.map((x) => x.time),
    [time - step, time]
  );
  assert.equal(market.spot[1].availableAt, end);
  assert.equal(market.perp[0].volume, 0);
  assert.equal(market.spot[1].volume, 1234.5);
  assert.equal(market.missingSpot, 862);
});
test('bad data and conflicting revisions produce gaps; absent volume remains unknown', async () => {
  const fetcher = fakeApis(
    spotPayload(
      spotRow(time),
      spotRow(time - step),
      spotRow(time - step, 149),
      [time / 1000 - 600, '', 152, 148, 150, 1],
      [time / 1000 - 900, 149, 148, 140, 150, 1],
      spotRow(time - 50)
    ),
    [perpBar, { ...perpBar, t: time - step, v: null }]
  );
  const market = await loadMarket('bulk', { now, fetcher });
  assert.equal(market.spot.length, 1);
  assert.equal(market.perp[0].volume, null);
});
test('Pacifica uses the trade feed and requires the requested series', async () => {
  const bar = { ...perpBar, s: 'SOL', i: '5m' };
  const fetcher = fakeApis(
    spotPayload(spotRow(time)),
    {
      success: true,
      data: [{ ...bar, t: time - step, s: 'BTC' }, { ...bar, t: time - step * 2, i: '1m' }, bar],
    },
    (url) => {
      if (url.hostname.includes('pacifica')) assert.equal(url.pathname, '/api/v1/kline');
    }
  );
  const market = await loadMarket('pacifica', { now, fetcher });
  assert.deepEqual(
    market.perp.map((x) => x.close),
    [150.1]
  );
});
test('Phoenix v2 reads finalized venue trades and excludes partial and third-party bars', async () => {
  const bar = {
    time,
    isFinal: true,
    open: 149,
    high: 152,
    low: 148,
    close: 150,
    markClose: 300,
    volume: 12.1,
  };
  const fetcher = fakeApis(
    spotPayload(spotRow(time)),
    {
      symbol: 'SOL',
      timeframe: '5m',
      from: end - 864 * step,
      to: end,
      bars: [
        bar,
        { ...bar, time: time - step, externalSource: 'other' },
        { ...bar, time: time - 2 * step, isFinal: false },
      ],
    },
    (url) => {
      if (url.hostname.includes('phoenix')) assert.equal(url.pathname, '/v1/candles_v2/SOL');
    }
  );
  const market = await loadMarket('phoenix', { now, fetcher });
  assert.deepEqual(
    market.perp.map((x) => [x.time, x.close, x.volume]),
    [[time, 150, 12.1]]
  );
});
test('failures do not return synthetic or unrelated history', async () => {
  await assert.rejects(
    loadMarket('unknown-venue', {
      now,
      fetcher: () => {
        throw Error('no requests');
      },
    }),
    /未接続/
  );
  await assert.rejects(loadMarket('bulk', { now, fetcher: () => new Response('', { status: 429 }) }), /429/);
  await assert.rejects(
    loadMarket('pacifica', {
      now,
      fetcher: fakeApis(spotPayload(spotRow(time)), { success: false, data: [] }),
    }),
    /形式/
  );
  await assert.rejects(
    loadMarket('bulk', {
      now,
      fetcher: fakeApis(spotPayload(spotRow(time)), [{ ...perpBar, t: time - step }]),
    }),
    /共通/
  );
});
test('offline synthetic dataset reproduces independently, covers a month and has valid bars', () => {
  const a = demoMarket();
  const b = demoMarket();
  assert.equal(a.mode, 'demo');
  assert.match(a.spotSource, /合成/);
  assert.equal(a.perp.length, 8640);
  assert.equal(a.perp[0].time, a.from);
  assert.equal(a.perp.at(-1).time, a.until - step);
  assert.deepEqual(a.perp.at(-1), b.perp.at(-1));
  for (const s of [a.spot, a.perp]) {
    assert.ok(s.every((x) => x.low > 0 && x.low <= x.close && x.high >= x.open && x.volume > 0));
  }
  a.spot[0].close = -1;
  assert.ok(b.spot[0].close > 0);
});
test('local opt-in preserves publication times and revisions while excluding unavailable versions', async () => {
  const row = {
    startAt: time,
    endAt: end,
    closed: true,
    revision: 'r1',
    availableAt: end,
    availabilityBasis: 'assumed',
    open: '149',
    high: '152',
    low: '148',
    close: '150',
    volume: '99',
  };
  const data = [
    row,
    { ...row, close: '151', revision: 'r2', availabilityBasis: 'observed', availableAt: end + 500 },
    { ...row, close: '152', revision: 'r3', availableAt: now + 500 },
    { ...row, close: '149', revision: 'r0', availableAt: null },
  ];
  const fetcher = async (href) => {
    const url = new URL(href);
    if (url.hostname !== '127.0.0.1') return Response.json([perpBar]);
    assert.equal(url.origin, 'http://127.0.0.1:8787');
    assert.equal(url.pathname, '/v1/markets/orca-sol-usdc/bars');
    assert.equal(url.searchParams.get('knownThrough'), String(now));
    return Response.json({
      market: 'orca-sol-usdc',
      priceKind: 'spot',
      quote: 'USD',
      intervalMs: step,
      freshness: 'fresh',
      data,
    });
  };
  const market = await loadMarket('bulk', { now, fetcher, spotProvider: 'local' });
  assert.deepEqual(
    market.spot.map((x) => x.revision),
    ['r1', 'r2']
  );
  assert.equal(market.spot[1].availableAt, end + 500);
  assert.equal(market.missingSpot, 863);
  assert.match(market.spotSource, /ローカル/);
});
