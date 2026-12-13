import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAutoHistory } from '../extension/auto-history.js';
import { loadBulkPositions, loadJupiterTrades, loadPacificaHistory, loadPhoenixPositions } from '../extension/account.js';
import { jupiterMints } from '../extension/markets.js';
import { indexedEvents } from '../scripts/gmtrade-rpc-fixture.cjs';

const account = '11111111111111111111111111111111';
const t = Date.UTC(2025, 1, 1);
const read = (venue, fetcher, extra) => loadAutoHistory({ venue, account, symbol: 'SOL', fetcher, ...extra });
const ns = ms => String(BigInt(t + ms) * 1000000n);
const bulk = { owner: account, iso: false, symbol: 'SOL-USD', openTime: ns(0), closeTime: ns(1), closeSlot: 1,
  sequence: 1, quantity: '-0.5', avgOpenPrice: 12, avgClosePrice: 10, realizedPnl: 1, fees: '-0.02', funding: '0' };
function bulkResponse(data, init) {
  return Response.json({ page: { coverage: 'partial', startSlot: 0, endSlot: 2, asOfSlot: 2, hasMore: false }, data }, init);
}

test('BULK returns only the active standard market and flags limited coverage', async () => {
  const lookup = await read('bulk', (url, init) => {
    assert.equal(new URL(url).origin, 'https://mainnet-api1.bulk.trade');
    assert.deepEqual(JSON.parse(init.body), { type: 'positions', user: account, limit: 200 });
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    return bulkResponse([bulk, { ...bulk, iso: true, isoPubkey: jupiterMints.SOL }, { ...bulk, symbol: 'BTC-USD' }]);
  });
  assert.deepEqual(lookup, { count: 1, partial: true, rows: [
    { kind: 'close', side: 'short', time: t + 1, quantity: 0.5, entry: 12, price: 10, pnl: 1, fee: 0.02 },
  ] });
  await assert.rejects(read('bulk', () => bulkResponse([{ ...bulk, owner: jupiterMints.SOL }])));
  await assert.rejects(read('bulk', () => bulkResponse([bulk], { status: 206 })));
});

test('BULK automatic lookup stops at the first cursor, full lookup reads the next page', async () => {
  let calls = 0;
  const fetcher = (_, init) => {
    calls++;
    const first = !JSON.parse(init.body).cursor;
    return Response.json({ page: { coverage: 'complete', startSlot: 0, endSlot: 2, asOfSlot: 2,
      hasMore: first, nextCursor: first ? 'older' : null }, data: first ? [bulk] : [{ ...bulk, sequence: 2 }] });
  };
  const lookup = await read('bulk', fetcher);
  assert.equal(calls, 1);
  assert.equal(lookup.partial, true);
  assert.equal(lookup.rows.length, 1);
  assert.equal((await loadBulkPositions(account, { fetcher })).positions.length, 2);
  assert.equal(calls, 3);
});

test('Pacifica uses position direction and preserves the funding sign and reported gross', async () => {
  const fill = { account, symbol: 'SOL', price: '10', amount: '1', fee: '0.01', order_id: '19460' };
  const data = {
    positions: [], info: [{ symbol: 'SOL', instrument_type: 'perpetual' }],
    'trades/history': [
      { ...fill, history_id: 3, created_at: t + 3, side: 'close_long', price: '12', pnl: '2' },
      { ...fill, history_id: 1, created_at: t + 1, side: 'open_long' },
    ],
    'funding/history': [{ account, symbol: 'SOL', history_id: 2, created_at: t + 2, amount: '1', side: 'bid', payout: '0.1' }],
  };
  const lookup = await read('pacifica', url => {
    assert.equal(url.origin, 'https://api.pacifica.fi');
    const path = url.pathname.slice('/api/v1/'.length);
    assert.equal(url.searchParams.get('account'), path === 'info' ? null : account);
    return Response.json({ success: true, data: data[path], has_more: false });
  });
  assert.deepEqual(lookup, { count: 3, partial: false, rows: [
    { kind: 'close', side: 'long', time: t + 3, quantity: 1, price: 12, fee: 0.01, pnl: 2 },
    { kind: 'funding', side: 'long', time: t + 2, fee: -0.1 },
    { kind: 'open', side: 'long', time: t + 1, quantity: 1, price: 10, fee: 0.01 },
  ] });
});

test('Pacifica never promotes paged fill previews to a flat-start history', async () => {
  const fill = { account, symbol: 'SOL', price: '10', amount: '1', fee: '0.01', history_id: 2, created_at: t, side: 'close_short' };
  let requests = 0;
  const fetcher = url => {
    requests++;
    const path = url.pathname.slice('/api/v1/'.length);
    const more = path === 'trades/history' && !url.searchParams.has('cursor');
    const data = {
      positions: [], info: [{ symbol: 'SOL', instrument_type: 'perpetual' }],
      'trades/history': more ? [fill] : [{ ...fill, side: 'open_short', history_id: 1, created_at: t - 1 }],
      'funding/history': [],
    };
    return Response.json({ success: true, data: data[path], has_more: more, next_cursor: more ? 'older' : null });
  };
  assert.deepEqual(await read('pacifica', fetcher), { count: 1, partial: true, rows: [
    { time: t, side: 'short', kind: 'decrease', price: 10, quantity: 1, fee: 0.01 },
  ] });
  assert.equal(requests, 5);
  assert.equal((await loadPacificaHistory(account, { fetcher })).events.length, 2);
  assert.equal(requests, 11);
  fill.price = 'invalid';
  await assert.rejects(read('pacifica', fetcher));
  fill.account = jupiterMints.SOL;
  fill.price = '10';
  await assert.rejects(read('pacifica', fetcher));
});

test('Phoenix stays on PDA 0 / subaccount 0 and excludes incomplete closes', async () => {
  const position = { userPubkey: account, traderPdaIndex: 0, subaccountIndex: 0, complete: true, positionId: 'first',
    status: 'closed', side: 'long', marketSymbol: 'SOL', openedAt: new Date(t).toISOString(),
    closedAt: new Date(t + 1).toISOString(), avgEntryPrice: 10, avgExitPrice: 12, exitSize: 1, fees: 0.1,
    realizedPnl: 2, netPnl: 1.9, fundingPayment: 0 };
  const lookup = await read('phoenix', url => {
    assert.equal(url.origin, 'https://perp-api.phoenix.trade');
    assert.equal(url.searchParams.get('traderPdaIndex'), '0');
    return Response.json({ data: [position, { ...position, positionId: 'second', subaccountIndex: 1 },
      { ...position, positionId: 'third', complete: false }], hasMore: false });
  });
  assert.deepEqual(lookup, { count: 1, partial: true, rows: [
    { kind: 'close', side: 'long', time: t + 1, quantity: 1, entry: 10, price: 12, pnl: 2, fee: 0.1 },
  ] });
  let calls = 0;
  const fetcher = url => {
    calls++;
    const first = !url.searchParams.has('cursor');
    return Response.json({ data: [first ? position : { ...position, positionId: 'second' }],
      hasMore: first, nextCursor: first ? 'older' : null });
  };
  assert.equal((await read('phoenix', fetcher)).partial, true);
  assert.equal(calls, 1);
  assert.equal((await loadPhoenixPositions(account, 0, { fetcher })).length, 2);
  assert.equal(calls, 3);
});

const jupiter = { owner: account, positionPubkey: 'pos', mint: jupiterMints.SOL, side: 'short',
  action: 'Decrease', createdTime: t / 1000, size: '100', price: '20', fee: '0.1', borrowFee: '0.01', pnl: null };
test('Jupiter projects the latest 20 fills, excludes collateral and checks the exact mint', async () => {
  const dataList = Array.from({ length: 23 }, (_, i) => ({ ...jupiter, txHash: 'tx' + i, createdTime: t / 1000 + i }));
  dataList[22].size = '0';
  dataList[22].collateralUsdDelta = '-100';
  dataList[21].mint = 'SOL';
  const lookup = await read('jupiter', url => {
    assert.equal(url.origin, 'https://perps-api.jup.ag');
    assert.equal(url.searchParams.get('walletAddress'), account);
    return Response.json({ count: dataList.length, dataList });
  });
  assert.equal(lookup.count, 21);
  assert.equal(lookup.rows.length, 20);
  assert.deepEqual(lookup.rows[0], { kind: 'decrease', side: 'short', time: t + 20_000, notional: 100, price: 20, fee: 0.1 });
  assert.equal(lookup.rows.at(-1).time, t + 1000);
});

test('GMTrade reads one owner page without RPC, filters pools and retains only verified units', async () => {
  const events = indexedEvents(100);
  events[99].marketToken = 'xiLDzynfr7JEoYinAEunZtdz9ubjVAqa5Ap7gJ9y43L'; // SOL [WSOL-WSOL]
  events[98].marketToken = 'Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8'; // BTC [USDC-USDC]
  const owner = events[0].user;
  let calls = 0;
  const fetcher = (url, init) => {
    calls++;
    assert.equal(new URL(url).origin, 'https://gmx-solana-sqd.squids.live');
    assert.equal(JSON.parse(init.body).variables.owner, owner);
    return Response.json({ data: { tradeEvents: events.toReversed() } });
  };
  const sol = await read('gmtrade', fetcher, { account: owner });
  assert.equal(calls, 1);
  assert.equal(sol.count, 98);
  assert.equal(sol.partial, true);
  assert.deepEqual(sol.rows[0], { time: Date.parse(events[97].ts), kind: 'close', side: 'long', quantity: 1,
    price: 100, notional: 100, pnl: 0 });
  const btc = await read('gmtrade', fetcher, { account: owner, symbol: 'BTC' });
  assert.deepEqual(btc.rows, [{ time: Date.parse(events[98].ts), side: 'long', kind: 'open', notional: 100 }]);
});

test('automatic previews reject invalid scope and cancellation', async () => {
  let calls = 0;
  const fetcher = () => Response.json({ count: 1000, dataList: [{ ...jupiter, txHash: 'tx' + ++calls }] });
  await assert.rejects(read('jupiter', fetcher, { symbol: 'SOL/USD' }));
  await assert.rejects(read('jupiter', fetcher, { account: 'abc…xyz' }));
  await assert.rejects(read('unknown', fetcher));
  await assert.rejects(read('jupiter', fetcher, { signal: AbortSignal.abort() }));
  assert.equal(calls, 0);
  const controller = new AbortController();
  await assert.rejects(read('bulk', (_, init) => {
    controller.abort();
    assert.ok(init.signal.aborted);
    return bulkResponse([bulk]);
  }, { signal: controller.signal }));
});

test('Jupiter automatic preview can display the first page of an account over the import limit', async () => {
  let calls = 0;
  const fetcher = () => Response.json({ count: 100000, dataList: [{ ...jupiter, txHash: 'tx' + ++calls }] });
  const lookup = await read('jupiter', fetcher);
  assert.equal(lookup.partial, true);
  assert.equal(lookup.rows.length, 1);
  assert.equal(calls, 1);
  await assert.rejects(loadJupiterTrades(account, { fetcher }));
  assert.equal(calls, 2);
  await assert.rejects(read('jupiter', () => Response.json({ count: 500, dataList:
    Array.from({ length: 101 }, (_, i) => ({ ...jupiter, txHash: 'tx' + i })) })));
});

test('ticker-based history accepts new markets without collapsing contract multipliers or quote currencies', async () => {
  const rows = ['1000PEPE-USD', 'PEPE-USD', '1000PEPE-USDC', 'kBONK-USD', 'BONK-USD', 'm.NEW-v2-usd']
    .map((symbol, i) => ({ ...bulk, symbol, realizedPnl: String(i + 1) }));
  const fetcher = () => bulkResponse(rows);
  for (const [symbol, pnl] of [['1000pepe', 1], ['PePe', 2], ['KBONK', 4], ['bonk', 5], ['M.NEW-v2', 6]]) {
    const result = await read('bulk', fetcher, { symbol });
    assert.deepEqual(result.rows.map(r => r.pnl), [pnl]);
  }
  rows.push({ ...bulk, symbol: 'KBONK-USD' });
  assert.deepEqual(await read('bulk', fetcher, { symbol: 'kBONK' }), { unmapped: true });
});

test('Pacifica reconstructs kBONK with original units and separates BONK even on partial pages', async () => {
  const fill = { account, symbol: 'kBONK', price: '0.01', amount: '200', fee: '0.001' };
  const data = {
    positions: [], info: ['kBONK', 'BONK'].map(symbol => ({ symbol, instrument_type: 'perpetual' })),
    'trades/history': [
      { ...fill, history_id: 4, created_at: t + 4, side: 'close_short', symbol: 'BONK' },
      { ...fill, history_id: 3, created_at: t + 3, side: 'open_short', symbol: 'BONK' },
      { ...fill, history_id: 2, created_at: t + 2, side: 'close_long' },
      { ...fill, history_id: 1, created_at: t + 1, side: 'open_long' },
    ],
    'funding/history': [],
  };
  for (const partial of [false, true]) {
    const result = await read('pacifica', url => {
      const path = url.pathname.slice('/api/v1/'.length);
      const more = partial && path === 'trades/history';
      return Response.json({ success: true, data: data[path], has_more: more, next_cursor: more ? 'next' : null });
    }, { symbol: 'KBONK' });
    assert.equal(result.partial, partial);
    assert.deepEqual(result.rows.map(r => r.kind), partial ? ['decrease', 'increase'] : ['close', 'open']);
    assert.ok(result.rows.every(r => r.quantity === 200 && r.price === 0.01 && r.side === 'long'));
  }
});

test('Phoenix previews newly listed mixed-case market names', async () => {
  const position = { userPubkey: account, traderPdaIndex: 0, subaccountIndex: 0, complete: true, positionId: 'a',
    status: 'closed', side: 'long', marketSymbol: 'kTEST', openedAt: new Date(t).toISOString(),
    closedAt: new Date(t + 1).toISOString(), avgEntryPrice: 10, avgExitPrice: 12, exitSize: 1, fees: 0.1,
    realizedPnl: 2, netPnl: 1.9, fundingPayment: 0 };
  const result = await read('phoenix', () => Response.json({ data: [position,
    { ...position, positionId: 'b', marketSymbol: 'TEST' }], hasMore: false }), { symbol: 'KTEST' });
  assert.equal(result.count, 1);
  assert.equal(result.rows[0].pnl, 2);
});

test('Jupiter resolves new mints from unique exchange positions and rejects aliases and stale data', async () => {
  const mint = '1'.repeat(31) + '2';
  const position = { owner: account, positionPubkey: 'pos', asset: 'kNEW', assetMint: mint,
    createdTime: t / 1000, updatedTime: t / 1000, sizeUsd: '0', side: 'short' };
  const trade = { ...jupiter, txHash: 'tx', mint };
  const requests = [];
  const lookup = positions => read('jupiter', url => {
    assert.equal(url.origin, 'https://perps-api.jup.ag');
    assert.equal(url.searchParams.get('walletAddress'), account);
    requests.push(url.pathname);
    const dataList = url.pathname === '/v2/positions' ? positions : [trade];
    return Response.json({ count: dataList.length, dataList });
  }, { symbol: 'KNEW' });
  const good = await lookup([position]);
  assert.deepEqual(requests, ['/v2/positions', '/v2/trades']);
  assert.equal(good.rows[0].notional, 100);
  assert.equal(JSON.stringify(good).includes(mint), false);
  assert.ok(!Object.hasOwn(jupiterMints, 'KNEW'));
  const other = { ...position, positionPubkey: 'pos2' };
  for (const rows of [[], [{ ...position, assetMint: jupiterMints.SOL }],
    [position, { ...other, asset: 'OTHER' }],
    [position, { ...other, assetMint: '1'.repeat(31) + '3' }],
    [{ ...position, side: 'long' }], [{ ...position, updatedTime: t / 1000 - 1 }]]) {
    assert.deepEqual(await lookup(rows), { unmapped: true });
  }
  await assert.rejects(lookup([{ ...position, owner: jupiterMints.SOL }]));
  await assert.rejects(lookup([{ ...position, assetMint: 'KNEW' }]));
});

test('unresolved GMTrade markets fall back to the screen without sending a wallet to the indexer', async () => {
  const result = await read('gmtrade', () => assert.fail('unexpected owner lookup'), { symbol: '1000PEPE' });
  assert.deepEqual(result, { unmapped: true });
});
