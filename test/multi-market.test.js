import test from 'node:test';
import assert from 'node:assert/strict';
import { demoEntryPrice, demoMarket, loadChartMinute, loadMarket, loadExitDay, loadRecentPerp } from '../extension/market.js';
import { candleContext } from '../extension/analysis.js';
import { marketExplanation } from '../extension/pretrade-explanations.js';
import { orderBook, priceAtSize } from '../extension/book-impact.js';
import { loadVenueMetrics } from '../extension/venue-metrics.js';
import { reviewMarkets } from '../extension/review-markets.js';
import { reviewSpotCache } from '../extension/review-spot.js';
import { similarTrades, accountKey } from '../extension/similar-trades.js';
import { createExitMarkets } from '../extension/exit-markets.js';
import { jupiterMints } from '../extension/markets.js';
import { matchChartSelection } from '../extension/live-chart.js';
import { discoveredSpotSeries } from '../extension/spot-series.js';

const now = Date.UTC(2026, 11, 5, 12), step = 300_000, time = now - step;
const row = { t: time, o: '1000', h: '1100', l: '990', c: '1050', v: '3', i: '5m' };
function spot(symbol) {
  const { token, coin, counter, counterCoin } = reviewMarkets[symbol];
  return {
    meta: {
      base: { address: token, coingecko_coin_id: coin },
      quote: { address: counter, coingecko_coin_id: counterCoin },
    },
    data: { attributes: { ohlcv_list: [[time / 1000, 1000, 1100, 995, 1070, 55]] } },
  };
}

for (const symbol of ['SOL', 'BTC', 'ETH']) {
  test(symbol + ' identifies the spot pair, venue price basis and signed candle evidence on five native formats', async () => {
    const payloads = {
      bulk: url => {
        assert.equal(url.searchParams.get('symbol'), symbol + '-USD');
        return [{ ...row, s: symbol + '-USD' }];
      },
      pacifica: url => {
        assert.equal(url.searchParams.get('symbol'), symbol);
        return { success: true, data: [{ ...row, s: symbol, c: '995' }] };
      },
      phoenix: url => {
        assert.ok(url.pathname.endsWith('/' + symbol));
        return { symbol, timeframe: '5m', from: Number(url.searchParams.get('from')), to: now,
          bars: [{ time, open: 1000, close: 1000, high: 1100, low: 990, volume: 3, isFinal: true }] };
      },
      jupiter: url => {
        assert.equal(url.searchParams.get('symbol'), symbol + 'USD');
        return { s: 'ok', t: [time / 1000], o: [1000], h: [1100], l: [990], c: [991] };
      },
      gmtrade: url => {
        assert.equal(url.searchParams.get('tokenSymbol'), symbol);
        return { tokenSymbol: symbol, period: '5m', candles: [[time / 1000, 1000, 1100, 990, 1050]] };
      },
    };
    for (const [venue, payload] of Object.entries(payloads)) {
      const market = await loadMarket(venue, { now, symbol, fetcher: async (href, opts) => {
        const url = new URL(href);
        assert.equal(opts.credentials, 'omit');
        if (url.host !== 'api.geckoterminal.com') return Response.json(payload(url));
        const network = reviewMarkets[symbol].network;
        assert.ok(url.pathname.includes('/' + network + '/pools/' + reviewMarkets[symbol].pool + '/'));
        assert.equal(url.searchParams.get('token'), reviewMarkets[symbol].token);
        const response = spot(symbol);
        const last = response.data.attributes.ohlcv_list[0];
        last[4] = { SOL: 1000, BTC: 1070, ETH: 997 }[symbol];
        last[5] = { SOL: 10, BTC: 6, ETH: 20 }[symbol];
        const prior = Array.from({length:12}, (_, i) => [(time-(i+1)*step)/1000,1000,1010,990,1000,10]);
        response.data.attributes.ohlcv_list.push(...prior);
        return Response.json(response);
      } });
      assert.equal(market.symbol, symbol);
      assert.equal(market.spot.at(-1).close, { SOL: 1000, BTC: 1070, ETH: 997 }[symbol]);
      assert.equal(market.perp[0].close, { bulk: 1050, pacifica: 995, phoenix: 1000, jupiter: 991, gmtrade: 1050 }[venue]);
      assert.ok(market.spotSource.includes(reviewMarkets[symbol].label.split(' · ')[0]));
      assert.ok(market.perpSource.includes(symbol));
      if (symbol !== 'SOL') assert.ok(!market.perpSource.includes('SOL'));
      const oracle = ['jupiter', 'gmtrade'].includes(venue);
      assert.equal(market.priceBasis, oracle ? 'oracle' : 'trade');
      const question = (bars) => marketExplanation({ now, selectedTime:time, oracle,
        context:candleContext({ spot:bars, perp:market.perp, time, asOf:now }) });
      const result = question(market.spot);
      assert.deepEqual(result.input.facts, [
        { SOL:'spot_flat', BTC:'spot_up', ETH:'spot_down' }[symbol],
        { bulk:'perp_up', pacifica:'perp_down', phoenix:'perp_flat', jupiter:'perp_down', gmtrade:'perp_up' }[venue],
        { SOL:'volume_equal', BTC:'volume_below', ETH:'volume_above' }[symbol],
      ]);
      assert.equal(/オラクル|oracle/i.test(result.local), oracle);
      assert.equal(question(market.spot.slice(1)).input, null, 'twelve previous spot bars are required');
    }
  });
}

test('unsupported markets and unknown providers cannot cause cross-asset requests', async () => {
  let calls = 0;
  const fetcher = () => { calls++; };
  for (const options of [{ symbol: 'BTC/ETH' }, { symbol: 'ETH', spotProvider: 'invalid' }, { symbol: 'NEAR-USD' }])
    await assert.rejects(loadMarket('bulk', { now, fetcher, ...options }), /銘柄/);
  assert.equal(calls, 0);
  for (const side of ['base', 'quote']) {
    const payload = spot('ETH');
    payload.meta[side].address = reviewMarkets.BTC.token;
    await assert.rejects(loadMarket('bulk', { now, symbol: 'ETH',
      fetcher: async url => Response.json(url.includes('gecko') ? payload : [row]) }), /形式/);
  }
});

test('backfilled SOL data, same-time BTC chart, and ETH trades remain separate in similar outcomes and exits', () => {
  const cache = reviewSpotCache('BTC');
  const bars = Array.from({ length: 13 }, (_, i) => ({
    time: now - (13 - i) * step, open: 1000, high: 1100, low: 990, close: 1050, volume: 1,
  }));
  cache.setSource(bars);
  cache.add(bars.map(b => ({ ...b, close: 995 })), 'SOL', [time]);
  cache.add(bars.map(b => ({ ...b, close: 995 })), 'BTC', [time]);
  const context = cache.context(bars);
  const positions = ['SOL-USD', 'BTC-USD', 'ETH-USD'].map((symbol, i) => ({
    id: String(i), venue: 'bulk', account: 'local', side: 'long', symbol, openedAt: now,
    closedAt: now + 1, netExact: String(i + 1), costExact: '0',
  }));
  const [sol, btc, eth] = positions;
  assert.equal(context(sol).move, -1);
  assert.equal(context(btc).move, 1);
  assert.equal(context(eth), null);
  const selection = { symbol: 'BTC', reference: context(btc), cutoff: now + 1 };
  const report = similarTrades({ closed: positions, group: accountKey(btc), selection, context });
  assert.deepEqual(report.rows, [btc]);
  assert.equal(report.stats.total, 2);
  for (const venue of ['bulk', 'pacifica', 'phoenix']) {
    const market = createExitMarkets({ venue, perp: bars, historicalExits: { sourceSymbol: 'BTC', bars: new Map() } });
    for (const symbol of ['SOL', 'BTC', 'ETH'])
      assert.equal(market({ venue, symbol }).perp.length, symbol === 'BTC' ? 13 : 0);
  }
});

test('traded BTC and ETH exits filter out wrong-market rows, even if the timestamp is right', async () => {
  for (const symbol of ['BTC', 'ETH']) {
    const bars = await loadExitDay('pacifica', symbol, time, { now, fetcher: async href => {
      assert.equal(new URL(href).searchParams.get('symbol'), symbol);
      return Response.json({ success: true, data: [{ ...row, s: 'SOL', o: '999' }, { ...row, s: symbol }] });
    } });
    assert.deepEqual(bars.map(b => b.open), [1000]);
  }
});

test('two sizes independently walk asks or bids in best-price order, with a partial final level', () => {
  const [bids, asks] = orderBook([[[80, 2], [90, 1]], [[110, 2], [100, 1]]], r => r);
  assert.deepEqual(priceAtSize(asks, 'long', 100), { average: 100, bps: 0 });
  assert.deepEqual(priceAtSize(asks, 'long', 210), { average: 105, bps: 500 });
  assert.equal(priceAtSize(bids, 'short', 170).average, 85);
  assert.ok(Math.abs(priceAtSize(bids, 'short', 170).bps - 555.55556) < 0.00001);
  assert.equal(priceAtSize(asks, 'long', 320).average, 320 / 3);
  assert.deepEqual(priceAtSize(asks, 'long', '320.00000000000000001'), { visible: '320' });
  assert.equal(priceAtSize(asks, 'long', NaN), null);
  assert.deepEqual(priceAtSize(bids, 'short', '0.01'), { average: 90, bps: 0 });
  assert.equal(orderBook([[[1, 2]], [[3, 2], ['3.0', 1]]], r => r), null);
});

test('book inputs must be lossless at the fixed-point precision, including exponent notation', () => {
  const [, asks] = orderBook([[[90, 1]], [[100, 1]]], r => r);
  assert.equal(priceAtSize(asks, 'long', '100.0000000000000000000000000000001'), null);
  assert.equal(priceAtSize(asks, 'long', '100.0000000000000000000000000000000').average, 100);
  assert.equal(priceAtSize(asks, 'long', '123e-31'), null);
  assert.equal(priceAtSize(asks, 'long', '120e-31').average, 100);
  assert.equal(orderBook([[[90, 1]], [[100, '1.0000000000000000000000000000001']]], r => r), null);
  const [bids] = orderBook([[['1e-25', '3e-25']], [[100, 1]]], r => r);
  assert.equal(priceAtSize(bids, 'short', 1).visible, '0.' + '0'.repeat(49) + '3');
});

test('current BTC metrics never reuse a SOL book, pool, or GMTrade ticker', async () => {
  const now = Date.now();
  const symbol = 'BTC', calls = [];
  const fetcher = async href => {
    calls.push(href);
    return Response.json({ symbol: 'SOL-USD', levels: [[{ px: 10, sz: 2 }], [{ px: 11, sz: 1 }]],
      updateType: 'snapshot', timestamp: now * 1e6 });
  };
  const [book, ticker] = await loadVenueMetrics('bulk', { symbol, fetcher });
  assert.ok(book.error && ticker.error && !book.levels);
  assert.ok(calls.every(url => url.includes('BTC-USD')));
  await loadVenueMetrics('jupiter', { symbol, fetcher });
  assert.ok(calls.at(-1).endsWith(jupiterMints.BTC));
  const gm = await loadVenueMetrics('gmtrade', { symbol, fetcher });
  assert.equal(calls.length, 3);
  assert.equal(gm.length, 1);
  assert.match(gm[0].source, /docs.gmtrade/);
});

test('a numeric book size just below the requested amount must not round up to a fill', async () => {
  const [row] = await loadVenueMetrics('phoenix', { symbol: 'BTC', fetcher: async () =>
    new Response('{"symbol":"BTC","slot":1,"bids":[[49999,1]],"asks":[[50000,0.00199999999999999999]]}') });
  assert.ok(row.levels, row.error);
  assert.deepEqual(priceAtSize(row.levels[1], 'long', 100), { visible: '99.9999999999999995' });
  assert.ok(row.lines[1].includes('0.00199999999999999999 BTC'));
  assert.equal(priceAtSize(row.levels[1], 'long', 99).average, 50000);
});

test('SOL spot data and Jupiter pool metrics reject contradictory token identities', async () => {
  await assert.rejects(loadMarket('bulk', { now, symbol: 'SOL',
    fetcher: async url => Response.json(url.includes('gecko') ? spot('BTC') : [row]) }), /形式/);
  const values = { longBorrowRatePercent: 1, shortBorrowRatePercent: 2, openFeePercent: 3,
    longAvailableLiquidity: 10, shortAvailableLiquidity: 20 };
  for (const tags of [{ mint: jupiterMints.SOL }, { symbol: 'SOL' }, {}, { mint: jupiterMints.BTC, symbol: 'BTC' }]) {
    const [pool] = await loadVenueMetrics('jupiter', { symbol: 'BTC', fetcher: async () => Response.json({ ...values, ...tags }) });
    assert.equal(Boolean(pool.error), tags.mint === jupiterMints.SOL || tags.symbol === 'SOL');
  }
});

test('local BTC and ETH candles validate the market ID, freshness and series before using revisions', async () => {
  for (const symbol of ['BTC', 'ETH']) {
    const id = reviewMarkets[symbol].market;
    const load = extra => loadMarket('bulk', { now, symbol, spotProvider: 'local', fetcher: async href => {
      const url = new URL(href);
      if (url.hostname !== '127.0.0.1') return Response.json([{ ...row, s: symbol + '-USD' }]);
      assert.equal(url.pathname, '/v1/markets/' + id + '/bars');
      return Response.json({ market: id, seriesId: id + ':spot:usd:5m', freshness: 'fresh',
        priceKind: 'spot', quote: 'USD', intervalMs: step, data: [{
          startAt: time, endAt: now, closed: true, availableAt: now, revision: 'r1', availabilityBasis: 'assumed',
          open: '101', high: '103', low: '100', close: '102', volume: '2',
        }], ...extra });
    } });
    const data = await load();
    assert.equal(data.spot[0].revision, 'r1');
    assert.ok(data.spotSource.includes(reviewMarkets[symbol].label));
    assert.match(data.spotSource, /ローカル/);
    await assert.rejects(load({ market: 'orca-sol-usdc' }));
    await assert.rejects(load({ seriesId: 'orca-sol-usdc:spot:usd:5m' }));
    await assert.rejects(load({ freshness: 'stale' }));
  }
});

const ticker = 'L2.TEST_V2';
function searchResults() {
  const token = (address, symbol, coin) => ({
    type: 'token', id: 'test_' + address, attributes: { address, symbol, coingecko_coin_id: coin },
  });
  const pool = (address, reserve) => ({
    id: 'test_' + address, type: 'pool', attributes: { address, reserve_in_usd: reserve },
    relationships: {
      base_token: { data: { type: 'token', id: 'test_payment' } },
      quote_token: { data: { type: 'token', id: 'test_asset' } },
    },
  });
  return { data: [pool('low', '100'), pool('high', '200')], included: [
    token('asset', ticker, 'test-asset'), token('payment', 'USDC', 'usd-coin'),
  ] };
}

test('dynamic references verify both token addresses and coin IDs and keep one pool across timeframes and replay', async () => {
  const { validSpotMarket } = await import('../extension/spot-series.js');
  const market = 'gt:' + ticker + ':test:high';
  assert.ok(validSpotMarket(ticker, market));
  assert.ok(!validSpotMarket('L2', market));
  assert.ok(!validSpotMarket(ticker, market + '/x'));
  let searches = 0, reads = 0, wrong = false;
  const fetcher = async (href, options) => {
    assert.equal(options.credentials, 'omit');
    const url = new URL(href);
    if (url.host === 'mainnet-api1.bulk.trade') {
      assert.equal(url.searchParams.get('symbol'), ticker + '-USD');
      return Response.json([{ ...row, s: ticker + '-USD', i: url.searchParams.get('interval') }]);
    }
    if (url.pathname === '/api/v2/search/pools') {
      searches++;
      assert.equal(url.searchParams.get('query'), ticker);
      assert.equal(url.searchParams.get('include'), 'base_token,quote_token');
      return Response.json(searchResults());
    }
    if (url.host === '127.0.0.1:8787') {
      assert.equal(url.pathname, '/v1/markets/' + market + '/bars');
      return Response.json({ market, quote: 'USD', priceKind: 'spot', intervalMs: step, freshness: 'fresh',
        data: [{ closed: true, startAt: time, endAt: now, availableAt: now, open: 1, high: 2, low: 1, close: 2, volume: 20 }] });
    }
    reads++;
    assert.equal(url.pathname, '/api/v2/networks/test/pools/high/ohlcv/minute');
    assert.equal(url.searchParams.get('token'), 'asset');
    const meta = { base: { address: 'asset', coingecko_coin_id: wrong ? 'other' : 'test-asset' },
      quote: { address: 'payment', coingecko_coin_id: 'usd-coin' } };
    return Response.json({ meta, data: { attributes: { ohlcv_list: [[time / 1000, 1, 2, 1, 2, 20]] } } });
  };
  const options = { now, fetcher, symbol: ticker, allowPerpOnly: false };
  const data = await loadMarket('bulk', { ...options, chartMinutes: 1440 });
  assert.equal(searches, 1);
  assert.equal(reads, 4);
  assert.equal(data.spotSpec.market, market);
  assert.ok(data.spotSource.includes(ticker + '/USDC'));
  assert.equal(data.spot[0].close, 2);
  assert.equal((await loadChartMinute('bulk', time, options)).spotSpec.market, market);
  assert.equal((await loadMarket('bulk', { ...options, spotProvider: 'local' })).spot[0].close, 2);
  const cache = reviewSpotCache(ticker);
  cache.setSource(data.spot);
  assert.equal(cache.label(ticker), data.spotSpec.label);
  assert.throws(() => cache.add(Object.assign([], { spotSpec: { market: market + '-other' } }), ticker, []));
  wrong = true;
  await assert.rejects(loadMarket('bulk', options), /形式/);
  assert.equal((await loadRecentPerp('bulk', ticker, options))[0].close, 1050);
});

test('a missing or ambiguous ticker keeps the matching futures candle without borrowing any spot price', async () => {
  const results = searchResults();
  results.included.push({ ...results.included[0], id: 'test_other',
    attributes: { address: 'other', symbol: ticker, coingecko_coin_id: 'another-coin' } });
  for (const payload of [{}, results, { ...results, included: [] }]) {
    let requests = 0;
    const data = await loadMarket('bulk', { now, symbol: ticker, fetcher: async href => {
      requests++;
      return Response.json(href.includes('/search/pools') ? payload : [{ ...row, s: ticker + '-USD' }]);
    } });
    assert.equal(requests, 2);
    assert.deepEqual(data.spot, []);
    assert.equal(data.spotUrl, undefined);
    assert.equal(data.perp[0].close, 1050);
    assert.ok(data.historyError);
  }
});

test('wrapped pool references keep their token identity separate from asset-level news', () => {
  for (const coin of ['wrapped-asset', 'bridged-test', 'binance-peg-dogecoin', 'test-pegged-token']) {
    const payload = searchResults();
    payload.included[0].attributes.coingecko_coin_id = coin;
    const spec = discoveredSpotSeries(ticker, payload);
    assert.equal(spec.aggregateCoin, null);
    assert.equal(spec.coin, coin);
    assert.ok(spec.label.includes(coin));
  }
});

test('bundled tickers are never inferred from the underlying, and sub-cent candles need relative price agreement', async () => {
  const symbol = '1000' + ticker, amount = '0.0000000000135';
  const data = await loadMarket('bulk', { now, symbol, fetcher: async href => {
    const url = new URL(href);
    if (url.pathname === '/api/v2/search/pools') {
      assert.equal(url.searchParams.get('query'), symbol);
      return Response.json(searchResults());
    }
    assert.equal(url.searchParams.get('symbol'), symbol + '-USD');
    return Response.json([{ ...row, s: symbol + '-USD', o: amount, h: amount, l: amount, c: amount }]);
  } });
  assert.deepEqual(data.spot, []);
  assert.equal(data.perp[0].close, Number(amount));
  const selected = { ...data.perp[0], symbol: symbol + '-USD', exchange: 'BULK', start: time, minutes: 5 };
  assert.equal((await matchChartSelection(selected, data)).perp.close, Number(amount));
  await assert.rejects(matchChartSelection({ ...selected, close: Number(amount) / 1000 }, data), /一致しません/);
});

test('replay entry price is tied to the generated candle for every symbol', () => {
  const prices = ['SOL', 'BTC', 'ETH', 'NEAR', ticker].map(symbol => {
    const close = demoMarket('bulk', symbol).perp.find(bar => bar.availableAt === 1796637900000).close;
    assert.equal(demoEntryPrice(symbol), Number(close.toFixed(8)));
    return close;
  });
  assert.equal(new Set(prices).size, prices.length);
});
