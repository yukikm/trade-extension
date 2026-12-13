import test from 'node:test';
import assert from 'node:assert/strict';
import { loadOrderLot } from '../extension/order-lots.js';
import { jupiterMints } from '../extension/markets.js';

const base = { symbol: 'SOL', now: 1000 };
const bulk = { ...base, venue: 'bulk', marketId: 'SOL-USD' };
const pacifica = { ...base, venue: 'pacifica', marketId: 'SOL' };
const phoenix = { ...base, venue: 'phoenix', marketId: 'SOL' };
const info = rows => ({ success: true, data: rows });
const pacRow = { symbol: 'SOL', instrument_type: 'perpetual', lot_size: '0.025', min_order_size: '10', tick_size: '0.1' };
const phoenixRow = { symbol: 'SOL', marketStatus: 'active', baseLotsDecimals: 2 };
const load = (params, body) => loadOrderLot({ ...params, fetcher: async () => Response.json(body) });

test('new tickers need matching native increments and cannot borrow other assets’ lots', async () => {
  const pairs = [
    ['bulk', '1000PEPE', '1000PEPE-USD', [{ symbol:'1000PEPE-USD', sizeDecimals:1, sizeIncrement:0.1 }], '0.1'],
    ['pacifica', 'HYPE', 'HYPE', info([{ ...pacRow, symbol:'HYPE' }]), '0.025'],
    ['phoenix', 'TEST-V2', 'TEST-V2', [{ ...phoenixRow, symbol:'TEST-V2' }], '0.01'],
  ];
  for (const [venue,symbol,marketId,body,expected] of pairs) {
    const lot = await load({venue,symbol,marketId},body);
    assert.equal(lot.step, expected);
    assert.equal(lot.unit, symbol);
    assert.equal(await load({venue,symbol:'OTHER',marketId:venue === 'bulk' ? 'OTHER-USD' : 'OTHER'},body),null);
  }
});

test('BULK quantity uses exchangeInfo in both deployed and published SDK schemas', async () => {
  const deployed = [{ symbol: 'SOL-USD', sizeDecimals: 5, sizeIncrement: 0.00001, tickSize: '20' }];
  const published = { symbols: ['SOL-USD'], markets: { 'SOL-USD': { symbol: 'SOL-USD', lotSize: '0.0250',
    sizePrecision: 4, baseAsset: 'SOL', quoteAsset: 'USD', status: 'TRADING' } } };
  assert.deepEqual(await load(bulk, deployed), { step: '0.00001', unit: 'SOL', rounding: 'exact',
    source: 'https://mainnet-api1.bulk.trade/api/v1/exchangeInfo' });
  assert.equal((await load(bulk, published)).step, '0.025');
  const source = '[{"symbol":"SOL-USD","lotSize":0.10000000000000000001}]';
  assert.equal((await loadOrderLot({ ...bulk, fetcher: async () => new Response(source) })).step,
    '0.10000000000000000001');
});

test('BULK holds when precision, market identifiers or trading status disagree', async () => {
  const row = { symbol: 'SOL-USD', sizeDecimals: 2, sizeIncrement: '0.01' };
  for (const b of [[row, { ...row, symbol: 'sol-usd' }], [{ ...row, sizeIncrement: '0.1' }],
    [{ ...row, sizeDecimals: null }], [{ ...row, lotSize: '0.1' }], [{ ...row, baseAsset: 'BTC' }],
    [{ ...row, quoteAsset: 'BTC' }], [{ ...row, status: 'HALTED' }], [{ ...row, sizePrecision: 0 }],
    { symbols: ['BTC-USD'], markets: { 'SOL-USD': row } }, { symbols: ['SOL-USD'], markets: { x: row } }]) {
    assert.equal(await load(bulk, b), null);
  }
});

test('Pacifica checks product, quantity increments, uniqueness and envelope completeness', async () => {
  assert.deepEqual(await load(pacifica, info([pacRow])), { step: '0.025', unit: 'SOL', rounding: 'exact',
    notionalLimitsUsd: {min:'10'}, source: 'https://api.pacifica.fi/api/v1/info' });
  for (const b of [info([{ ...pacRow, instrument_type: 'spot' }]), info([pacRow, { ...pacRow, symbol: 'sol' }]),
    info([{ ...pacRow, lot_size: null }]), info([{ ...pacRow, lot_size: '-1' }]), info([{ ...pacRow, lot_size: '1e-31' }]),
    { ...info([pacRow]), has_more: true }, { ...info([pacRow]), error: 'unavailable' }, { ...info([pacRow]), success: false }]) {
    assert.equal(await load(pacifica, b), null);
  }
  assert.equal((await load(pacifica, info([{ symbol: 'SOL', lot_size: '1e-5' }]))).step, '0.00001');
  const source = '{"success":true,"data":[{"symbol":"SOL","lot_size":"1","min_order_size":0,"max_order_size":99.99999999999999999999}]}';
  const precise = await loadOrderLot({...pacifica,fetcher:async()=>new Response(source)});
  assert.deepEqual(precise.notionalLimitsUsd,{min:'0',max:'99.99999999999999999999'});
  for (const max of ['9','-1','bad']) assert.equal(await load(pacifica,info([{...pacRow,max_order_size:max}])),null);
});

test('Phoenix order packets round down to whole base lots for active markets', async () => {
  assert.deepEqual(await load(phoenix, [phoenixRow]), { step: '0.01', unit: 'SOL', rounding: 'floor',
    source: 'https://perp-api.phoenix.trade/v1/view/exchange/markets' });
  assert.equal((await load(phoenix, [{ ...phoenixRow, baseLotsDecimals: -2 }])).step, '100');
  for (const rows of [[], [phoenixRow, phoenixRow], [{ ...phoenixRow, baseLotsDecimals: 1.5 }],
    [{ ...phoenixRow, marketStatus: 'halted' }], [{ ...phoenixRow, baseLotsDecimals: null }]]) {
    assert.equal(await load(phoenix, rows), null);
  }
});

test('Jupiter and GMTrade orders use native USD increments for the selected custody or pool', async () => {
  const fetcher = () => assert.fail('public constant should not issue any request');
  const jup = { ...base, venue: 'jupiter', marketId: jupiterMints.SOL, fetcher };
  const gm = { ...base, venue: 'gmtrade', marketId: '6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc', fetcher };
  assert.deepEqual(await loadOrderLot(jup), { step: '0.000001', unit: 'USD', rounding: 'floor',
    source: 'Jupiter Perps sizeUsdDelta (micro-USD)' });
  assert.deepEqual(await loadOrderLot(gm), { step: '0.00000000000000000001', unit: 'USD', rounding: 'exact',
    source: 'GMTrade size_delta_usd (20 USD decimals)' });
  for (const venue of ['jupiter','gmtrade'])
    assert.equal(await loadOrderLot({ venue, symbol:'HYPE', fetcher }), null);
  for (const spec of [jup, gm, bulk, pacifica, phoenix]) {
    assert.equal(await loadOrderLot({ ...spec, symbol: 'ETH', fetcher }), null);
    assert.equal(await loadOrderLot({ ...spec, symbol: 'DOGE', fetcher }), null);
  }
});

test('metadata is anonymous, fresh, scoped to the transport, and shared for concurrent reads', async () => {
  let calls = 0;
  const fetcher = async (url, init) => {
    assert.equal(url, 'https://api.pacifica.fi/api/v1/info');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    return Response.json(info([{ ...pacRow, lot_size: String(++calls) }]));
  };
  const query = now => loadOrderLot({ ...pacifica, now, fetcher });
  const [a, b] = await Promise.all([query(1000), query(1000)]);
  assert.equal(a.step, '1');
  assert.equal(b, a);
  assert.equal((await query(5999)).step, '1');
  assert.equal((await query(6000)).step, '2');
  assert.equal((await query(2000)).step, '3');
  assert.equal((await load(pacifica, info([pacRow]))).step, '0.025');
});

test('expired pending reads cannot replace a newer observation; partial or failed reads can retry', async () => {
  let finish, count = 0;
  const fetcher = async () => {
    count++;
    if (count === 1) return new Promise(resolve => { finish = resolve; });
    if (count === 2) return Response.json(info([pacRow]), { status: 206 });
    if (count === 3) throw Error('offline');
    return Response.json(info([pacRow]));
  };
  const read = now => loadOrderLot({ ...pacifica, now, fetcher });
  const old = read(1000);
  assert.equal(await read(6100), null);
  assert.equal(await read(6101), null);
  assert.equal((await read(6102)).step, '0.025');
  finish(Response.json(info([{ ...pacRow, lot_size: '0.5' }])));
  assert.equal(await old, null);
  assert.equal((await read(6103)).step, '0.025');
  assert.equal(count, 4);
});
