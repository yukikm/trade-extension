import test from 'node:test';
import assert from 'node:assert/strict';
import { bonkSpot, contracts, contractAt, contractVenues, underlyingAmounts } from '../extension/contract-registry.js';
import { contractCoversPeriod } from '../server/derivatives.js';
import { publicTradeQuotes } from '../extension/public-trade-quotes.js';
import { decimal } from '../extension/decimal.js';
import { spotSeries } from '../extension/spot-series.js';
import { createMarketData } from '../server/market-data.js';

const at = Date.UTC(2026, 11, 10, 10);
test('all 15 venue markets retain spot identity, quantity convention, price kind and effective version', () => {
  for (const venue of contractVenues) for (const spot of Object.values(spotSeries)) {
    const row = contractAt(venue, spot.symbol, at);
    assert.equal(row.spot.token, spot.token);
    assert.equal(row.spot.pool, spot.pool);
    assert.equal(row.spot.network, spot.network);
    assert.ok(row.marketIds.length);
    assert.ok(row.version && row.priceKind && row.quote && row.quantityUnit);
    assert.equal(contractAt(venue, spot.symbol, row.validFrom - 1), null);
  }
  assert.equal(contractAt('jupiter', 'SOL', at).quantityUnit, 'USD notional');
  assert.equal(contractAt('gmtrade', 'BTC', at).multiplier, null);
  assert.equal(contractAt('phoenix', 'ETH', at).quote, 'USDC');
});

test('kBONK price and size preserve notional only for the exact market and applicable revision', () => {
  const mapping = contractAt('pacifica', 'BONK', at);
  const args = ['pacifica', 'BONK', 'kBONK'];
  const old = { ...mapping, validTo: at };
  const next = { ...mapping, validFrom: at, version: 'test-revision', multiplier: '100' };
  const revisions = [old, next];
  const normalize = (time, list) => underlyingAmounts(...args, time, '0.012345', '17.25', list);
  const before = normalize(at - 1, revisions), after = normalize(at, revisions);
  assert.equal(before.price, '0.000012345');
  assert.equal(before.quantity, '17250');
  assert.equal(after.price, '0.00012345');
  assert.equal(after.quantity, '1725');
  for (const pair of [before, after])
    assert.equal(decimal('0.012345') * decimal('17.25'), decimal(pair.price) * decimal(pair.quantity));
  assert.equal(normalize(at, [old]), null);
  assert.equal(normalize(at, [mapping, next]), null);
  assert.equal(normalize(at, [{ ...mapping, multiplier: null }]), null);
  for (const wrong of ['BONK', 'KBONK', 'kbonk'])
    assert.equal(underlyingAmounts('pacifica', 'BONK', wrong, at, '0.01', '1'), null);
  assert.equal(contracts.filter(row => row.spot.symbol === 'BONK').length, 1);
});

async function snapshot(overrides = {}, venue = 'pacifica', options = {}, spot = spotSeries.SOL) {
  const cgTime = at / 1000 - 2;
  const bulk = venue === 'bulk';
  const native = spot === bonkSpot ? 'kBONK' : spot.symbol;
  const index = spot === bonkSpot ? 'KBONK' : spot.symbol;
  const listing = bulk ? { id: 'bulk', name: 'BULK', url: 'https://bulk.trade' } :
    { id: 'pacifica', name: 'Pacifica', url: 'https://pacifica.fi' };
  const ticker = { symbol: index + '-PERP', base: index, target: bulk ? 'USD' : 'USDC', target_coin_id: 'usd-coin', coin_id: spot.aggregateCoin,
    contract_type: 'perpetual', expired_at: null, trade_url: spot === bonkSpot ? 'https://app.pacifica.fi/trade/kBONK' : listing.url + '/trade/' + (bulk ? native + '-USD' : native) };
  const global = { symbol: ticker.symbol, market: listing.name, exchange_id: listing.id, coin_id: spot.aggregateCoin, index_id: index,
    contract_type: 'perpetual', expired_at: null, price: '123.456', last_traded_at: cgTime };
  const source = {
    '/api/v3/coins/markets': [{ id: spot.aggregateCoin, last_updated: new Date(at).toISOString(), current_price: 120 }],
    '/api/v3/derivatives/exchanges': [listing],
    ['/api/v3/derivatives/exchanges/' + listing.id]: { ...listing, tickers: [ticker] },
    '/api/v3/derivatives': [global],
    '/api/v1/ticker/SOL-USD': { symbol: 'SOL-USD', lastPrice: '123.47', timestamp: String(BigInt(at) * 1_000_000n - 1n) },
    '/api/v1/trades': { success: true, data: [{ event_type: 'fulfill_taker', symbol: native, price: '123.47',
      created_at: at - 100 }] },
  };
  const observed = [];
  const handler = createMarketData({ now: () => at, ...options, proKey: 'example', fetcher: async (url, options) => {
    observed.push(url);
    assert.equal(options.redirect, 'error');
    if (url.hostname === 'api.pacifica.fi') {
      assert.equal(url.searchParams.get('symbol'), native);
      assert.equal(options.headers, undefined);
    } else if (url.hostname === 'mainnet-api1.bulk.trade') {
      assert.equal(options.headers, undefined);
    } else {
      assert.equal(url.hostname, 'pro-api.coingecko.com');
      assert.equal(options.headers['x-cg-pro-api-key'], 'example');
    }
    const value = source[url.pathname];
    assert.notEqual(value, undefined);
    const fn = overrides[url.pathname];
    const firstPage = url.pathname !== '/api/v3/derivatives/exchanges' || url.searchParams.get('page') === '1';
    const page = firstPage ? value : [];
    const body = fn ? await fn(page, url, options.signal) : page;
    return body instanceof Response ? body : Response.json(body);
  } }, spot);
  const result = await handler('snapshot', new URLSearchParams({ quote: 'USD', venue }));
  return { result, observed };
}
test('snapshot binds CoinGecko global and exchange tickers to native market and records independent times', async () => {
  const { result, observed } = await snapshot();
  const query = observed.find(url => url.pathname === '/api/v3/derivatives');
  assert.deepEqual(Object.fromEntries(query.searchParams), { exchange_ids: 'pacifica', coin_ids: 'solana',
    contract_type: 'perpetual', per_page: '250', page: '1' });
  assert.equal(result.venue, 'pacifica');
  assert.equal(result.exchangeId, 'pacifica');
  assert.equal(result.contract.spot.token, spotSeries.SOL.token);
  assert.equal(result.ticker, 'SOL-PERP');
  const cg = result.data.find(row => row.kind === 'derivative_last');
  assert.deepEqual([cg.value, cg.unit, cg.priceUnit, cg.fetchedAt, cg.period.from, cg.period.to],
    ['123.456', 'USDC', 'SOL', at, at - 2000, at - 1000]);
  const native = result.data.find(row => row.kind === 'venue_last');
  assert.deepEqual([cg.timeBasis, native.timeBasis, native.value, native.period],
    ['trade', 'trade', '123.47', { from: at - 100, to: at - 99 }]);
  assert.ok(result.gaps.some(g => g.reason === 'funding_period_unverified'));
});

test('BULK dates its reported last price by the ticker snapshot and preserves the native millisecond boundary', async () => {
  // A provider can serialize the nanosecond timestamp as a string or a JSON
  // integer. Feeding the latter through a Number first rounds into the next ms.
  const bareInteger = row => new Response(JSON.stringify(row).replace(
    '"timestamp":"' + row.timestamp + '"', '"timestamp":' + row.timestamp));
  for (const overrides of [{}, { '/api/v1/ticker/SOL-USD': bareInteger }]) {
    const { result } = await snapshot(overrides, 'bulk');
    const native = result.data.find(row => row.kind === 'venue_last');
    assert.equal(native.timeBasis, 'ticker_snapshot');
    assert.deepEqual(native.period, { from: at - 1, to: at });
    assert.equal(native.fetchedAt, at);
  }
});

test('live provider aliases remain scoped to the exact BULK market and Pacifica kBONK contract', async () => {
  const detail = '/api/v3/derivatives/exchanges/';
  const link = url => row => ({ ...row, tickers: row.tickers.map(t => ({ ...t, trade_url: url })) });
  const bulk = await snapshot({ [detail + 'bulk']: link('https://early.bulk.trade/trade/SOL-USD') }, 'bulk');
  assert.ok(bulk.result.data.some(row => row.kind === 'venue_last'));
  const other = await snapshot({ [detail + 'bulk']: link('https://early.bulk.trade/trade/ETH-USD') }, 'bulk');
  assert.ok(other.result.gaps.some(row => row.reason === 'contract_mismatch'));

  const { result, observed } = await snapshot({}, 'pacifica', {}, bonkSpot);
  assert.equal(result.data.find(row => row.kind === 'derivative_last').pricePerUnderlying, '0.123456');
  assert.equal(observed.find(url => url.pathname === '/api/v3/derivatives').searchParams.get('coin_ids'), 'bonk');
  const alias = await snapshot({ [detail + 'pacifica']: link('https://app.pacifica.fi/trade/BONK') }, 'pacifica', {}, bonkSpot);
  assert.ok(alias.result.gaps.some(row => row.reason === 'contract_mismatch'));
  const zero = await snapshot({ '/api/v3/derivatives': rows => rows.map(r => ({ ...r, price: '0.0' })) }, 'pacifica', {}, bonkSpot);
  assert.ok(zero.result.gaps.some(row => row.reason === 'invalid_price'));
});

test('a full filtered ticker page is followed before testing uniqueness', async () => {
  const path = '/api/v3/derivatives';
  const { result, observed } = await snapshot({ [path]: (rows, url) => url.searchParams.get('page') === '1'
    ? Array.from({ length: 250 }, (_, i) => ({ ...rows[0], symbol: 'other-' + i })) : rows });
  assert.ok(result.data.some(row => row.kind === 'derivative_last'));
  assert.deepEqual(observed.filter(url => url.pathname === path).map(url => url.searchParams.get('page')), ['1', '2']);
  const duplicate = await snapshot({ [path]: (rows, url) => url.searchParams.get('page') === '1'
    ? [...Array(249).fill({}), ...rows] : rows });
  assert.ok(duplicate.result.gaps.some(row => row.reason === 'ambiguous_contract'));
});

test('Phoenix retains the reporting precision of a native timestamp across a revision boundary', () => {
  const read = timestamp => publicTradeQuotes.phoenix.read({
    data: [{ marketSymbol: 'SOL', price: '123.45', timestamp }], hasMore: false,
  }, 'SOL', { contractPeriod: true });
  for (const [suffix, width] of [['Z', 1000], ['.2Z', 100], ['.22Z', 10], ['.222Z', 1]]) {
    const quote = read('2026-12-10T10:00:00' + suffix);
    assert.equal(quote.precisionMs ?? 1, width);
    const period = { from: quote.observedAt, to: quote.observedAt + width };
    assert.equal(contractCoversPeriod({ validFrom: 0, validTo: period.to - 1 }, period), false);
  }
});

test('Phoenix withholds overlapping mixed-precision prices and incomplete seconds when matching contracts', () => {
  const row = (suffix, price) => ({ marketSymbol: 'SOL', price, timestamp: '2026-12-10T10:00:00' + suffix });
  const read = (data, hasMore = false) => publicTradeQuotes.phoenix.read({ data, hasMore }, 'SOL', { contractPeriod: true });
  assert.throws(() => read([row('.400Z', '12'), row('Z', '13')]));
  const quote = read([row('.400Z', '12'), row('Z', '12')]);
  assert.equal(quote.precisionMs, 600);
  assert.throws(() => read([row('.400Z', '12'), row('.200Z', '11')], true));
  assert.equal(read([row('.0008Z', '12'), row('.0007Z', '11')]).price, 12);
});

test('a reported second must fit completely within one contract revision', () => {
  const split = at + 500;
  const period = { from: at, to: at + 1000 };
  assert.equal(contractCoversPeriod({ validFrom: 0, validTo: split }, period), false);
  assert.equal(contractCoversPeriod({ validFrom: split, validTo: null }, period), false);
  assert.equal(contractCoversPeriod({ validFrom: at, validTo: at + 1000 }, period), true);
});

test('one deadline covers consecutive catalogue pages without losing a healthy spot result', async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const signals = [];
  const { result } = await snapshot({ '/api/v3/derivatives/exchanges': (rows, url, signal) => {
    signals.push(signal);
    if (url.searchParams.get('page') === '1') return rows;
    // Even a source that ignores cancellation cannot delay delivery of spot.
    deadline.abort(new DOMException('Deadline reached', 'TimeoutError'));
    return new Promise(() => {});
  } });
  assert.deepEqual(result.data.map(row => row.kind), ['spot_price']);
  assert.ok(result.gaps.some(g => g.reason === 'source_timeout'));
  assert.deepEqual(signals, [deadline.signal, deadline.signal]);
  assert.equal(timeout.mock.callCount(), 1);
  assert.ok(timeout.mock.calls[0].arguments[0] < 18_000);
});

test('exchange identity and name uniqueness use every catalogue page', async () => {
  const catalog = '/api/v3/derivatives/exchanges';
  const target = { id: 'pacifica', name: 'Pacifica', url: 'https://pacifica.fi' };
  const unrelated = { id: 'other', name: 'Other', url: 'https://other.example' };
  const pages = async rows => snapshot({ [catalog]: (_, url) => rows[Number(url.searchParams.get('page')) - 1] ?? [] });
  const { result, observed } = await pages([[unrelated], [target]]);
  assert.equal(result.exchangeId, 'pacifica');
  assert.deepEqual(observed.filter(url => url.pathname === catalog).map(url => url.searchParams.get('page')), ['1', '2', '3']);
  for (const [rows, reason] of [
    [[[target], [{ ...unrelated, name: target.name }]], 'ambiguous_contract'],
    [[[target], [target]], 'exchange_catalogue_incomplete'],
    [[[unrelated], {}], 'exchange_catalogue_incomplete'],
    [[[target], new Response(null, { status: 429 })], 'rate_limited'],
  ]) {
    const { result } = await pages(rows);
    assert.deepEqual(result.data.map(row => row.kind), ['spot_price']);
    assert.ok(result.gaps.some(g => g.reason === reason));
  }
});

test('unlisted, ambiguous, wrong quote/index/venue, unknown multiplier, old revision, and source errors stay gaps', async () => {
  const catalog = '/api/v3/derivatives/exchanges', detail = catalog + '/pacifica', global = '/api/v3/derivatives';
  const cases = [
    [catalog, () => [], 'exchange_not_in_catalogue'],
    [catalog, rows => rows.length ? [...rows, { ...rows[0], id: 'other', url: 'https://example.com' }] : [], 'ambiguous_contract'],
    [detail, r => ({ ...r, tickers: [...r.tickers, ...r.tickers] }), 'ambiguous_contract'],
    [detail, r => ({ ...r, tickers: [{ ...r.tickers[0], target: 'USDT' }] }), 'contract_not_listed'],
    [detail, r => ({ ...r, tickers: [{ ...r.tickers[0], coin_id: 'other-sol' }] }), 'contract_not_listed'],
    [detail, r => ({ ...r, url: 'https://pacifica.fi.example.com' }), 'contract_mismatch'],
    [global, rows => rows.map(r => ({ ...r, index_id: 'kSOL' })), 'contract_mismatch'],
    [global, rows => rows.map(r => ({ ...r, exchange_id: 'other' })), 'contract_mismatch'],
    [global, rows => rows.map(r => ({ ...r, coin_id: 'other-sol' })), 'contract_mismatch'],
    [global, rows => Array(250).fill(rows[0]), 'derivative_page_incomplete'],
    [global, rows => rows.map(r => ({ ...r, contract_type: 'futures' })), 'contract_mismatch'],
    [global, rows => rows.map(r => ({ ...r, last_traded_at: (Date.UTC(2026, 11, 10) - 1000) / 1000 })), 'outside_contract_period'],
    [global, rows => rows.map(r => ({ ...r, last_traded_at: at / 1000 + 1 })), 'outside_contract_period'],
    [global, () => new Response(null, { status: 429 }), 'rate_limited'],
  ];
  for (const [path, edit, reason] of cases) {
    const { result } = await snapshot({ [path]: edit });
    assert.deepEqual(result.data.map(row => row.kind), ['spot_price']);
    assert.ok(result.gaps.some(g => g.reason === reason), reason);
  }
  const { result, observed } = await snapshot({}, 'jupiter');
  assert.ok(result.gaps.some(g => g.reason === 'contract_multiplier_unverified'));
  assert.equal(observed.length, 1);
});
