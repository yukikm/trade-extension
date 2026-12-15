import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAutoHistory, loadBulkFillTime } from '../extension/auto-history.js';
import { loadBulkPositions, loadJupiterTrades, loadPacificaHistory, loadPhoenixPositions } from '../extension/account.js';
import { jupiterMints } from '../extension/markets.js';
import { validTrendInput } from '../extension/trend-review.js';
import { validTrendPoints } from '../extension/trend-context.js';
import { indexedEvents, unit } from '../scripts/gmtrade-rpc-fixture.cjs';

const account = '11111111111111111111111111111111';
const t = Date.UTC(2025, 1, 1);
const read = (venue, fetcher, extra) => loadAutoHistory({ venue, account, symbol: 'SOL', fetcher, ...extra });
const ns = ms => String(BigInt(t + ms) * 1000000n);
const bulk = { owner: account, iso: false, symbol: 'SOL-USD', openTime: ns(0), closeTime: ns(1), closeSlot: 1,
  sequence: 1, quantity: '-0.5', avgOpenPrice: 12, avgClosePrice: 10, realizedPnl: 1, fees: '-0.02', funding: '0' };
const { summarize, validStats } = globalThis.PerpAtlasTradeTrends;
const trendTime = Date.UTC(2026, 11, 3);
const gross = index => [1, 1, -1, -1, 0][index % 5];

// Feed the real preview projections to the same validation gates as the panel.
// The only upstream input is the synthetic API response for each exchange.
function checkTrends(rows, side, actions, outcomes) {
  const { stats, points } = summarize(rows, {source:'auto', symbol:'SOL', now:trendTime});
  assert.equal(validStats(stats), true);
  assert.equal(validTrendInput({version:1, locale:'ja', stats}), true);
  assert.equal(validTrendPoints(points, stats, trendTime), true);
  assert.equal(stats.source, 'auto');
  assert.equal(stats.basis, outcomes ? 'gross' : 'none');
  const [wins, losses, flat] = outcomes ?? [0, 0, 0];
  assert.deepEqual(stats.total, {count:50, wins, losses, flat});
  assert.deepEqual(stats[side], stats.total);
  assert.deepEqual([stats.open.count, stats.add.count, stats.reduce.count, stats.close.count], actions);
  assert.equal(points.length, 50);
  assert.ok(points.every(p => p.asset === 'SOL' && p.side === side));
  return points;
}

function bulkResponse(data, init) {
  return Response.json({ page: { coverage: 'partial', startSlot: 0, endSlot: 2, asOfSlot: 2, hasMore: false }, data }, init);
}

const offset = 9 * 3_600_000;
const evidence = {symbol:'ZEC', side:'short', action:'open', price:123.45, quantity:1.2,
  priceDigits:2, quantityDigits:2, times:[t + offset, t]};
const fill = {symbol:'ZEC-USD', iso:false, slot:1, sequence:0, timestamp:ns(999), maker:null, taker:account,
  isBuy:false, price:'123.445', amount:'1.204999999999999999', fee:'-0.01', takerFee:'-0.01', reasonCode:0};

test('BULK resolves unzoned fills locally from one page and exposes only the matching second', async () => {
  for (const side of ['long','short']) for (const action of ['open','close']) {
    let calls = 0;
    const isBuy = (side === 'long') === (action === 'open');
    const result = await loadBulkFillTime({account,evidence:{...evidence,side,action},fetcher(url,init) {
      calls++;
      assert.equal(url,'https://mainnet-api1.bulk.trade/api/v1/account');
      assert.deepEqual(JSON.parse(init.body),{type:'fills',user:account,limit:500});
      assert.equal(init.cache,'no-store');
      assert.equal(init.credentials,'omit');
      assert.equal(init.redirect,'error');
      const data = [{...fill,isBuy},{...fill,isBuy,sequence:1,timestamp:ns(1),maker:account,taker:null,makerFee:'-0.01'},
        {...fill,isBuy:!isBuy,sequence:2,timestamp:ns(offset)}];
      return Response.json({page:{coverage:'complete',startSlot:0,endSlot:2,asOfSlot:2,hasMore:true,nextCursor:'older'},data});
    }});
    assert.equal(calls,1);
    assert.deepEqual(result,{time:t});
  }
});

test('BULK never guesses between plausible seconds, mismatched amounts, markets or unverified receipts', async () => {
  const resolve = (rows,options = {},init) => loadBulkFillTime({account,evidence:{...evidence,...options},
    fetcher:() => bulkResponse(rows,init)});
  assert.equal(await resolve([fill,{...fill,slot:2,timestamp:ns(offset)}]),null);
  assert.equal(await resolve([fill,{...fill,slot:2,symbol:'zec-USD'}]),null);
  assert.equal(await resolve([fill,fill]),null);
  assert.equal(await loadBulkFillTime({account,evidence, fetcher:() => Response.json({
    page:{coverage:'complete',startSlot:0,endSlot:2,asOfSlot:2,hasMore:true,nextCursor:'more'},
    data:[{...fill,timestamp:ns(offset)}],
  })}),null);
  assert.equal(await resolve([fill],{},{status:206}),null);
  assert.equal(await resolve([fill],{priceDigits:undefined,quantityDigits:undefined}),null);
  assert.deepEqual(await resolve([{...fill,price:123.45,amount:1.2}],{priceDigits:undefined,quantityDigits:undefined}),{time:t});
  for (const patch of [{symbol:'ZEC-USDC'},{symbol:'1000ZEC-USD'},{isBuy:true},{isBuy:0},
    {price:'123.455'},{amount:'1.205'},{price:'123.444999999999999999'},{amount:'1.1949'},
    {iso:true,isoPubkey:jupiterMints.SOL},{iso:undefined},{owner:jupiterMints.SOL},{taker:jupiterMints.SOL},
    {maker:account},{reasonCode:1},{reason:'liquidation'},{fee:'0.02'},{takerFee:'bad'},
    {slot:3},{sequence:-1},{timestamp:ns(1000)},{timestamp:ns(-1)},{timestamp:'18446744073709551616'}])
    assert.equal(await resolve([{...fill,...patch}]),null,JSON.stringify(patch));
});

test('BULK rejects invalid evidence and cancellation before or during the single optional lookup', async () => {
  let calls = 0;
  const read = (patch,options) => loadBulkFillTime({account,evidence:{...evidence,...patch},
    fetcher:() => { calls++; return bulkResponse([fill]); }, ...options});
  for (const patch of [{symbol:'ZEC-USD'},{side:'buy'},{action:'reduce'},{account},{price:0},{price:'123.45'},
    {priceDigits:1},{quantityDigits:-1},{quantityDigits:19},{quantity:Infinity},{times:[]},{times:[t,t]},
    {times:[t,t+1]},{times:[t,t+27*3_600_000]},{times:[t,t+1000,t+2000,t+3000]}])
    assert.equal(await read(patch),null);
  assert.equal(await read({},{signal:AbortSignal.abort()}),null);
  assert.equal(calls,0);
  const controller = new AbortController();
  assert.equal(await read({},{signal:controller.signal,fetcher:() => {
    controller.abort();
    return bulkResponse([fill]);
  }}),null);
});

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

test('BULK trend review counts gross outcomes on the latest 50 standard closes', async () => {
  const data = Array.from({length:52}, (_, i) => ({ ...bulk, sequence:i+1,
    openTime:ns(2*i), closeTime:ns(2*i+1), avgClosePrice:12 - 2*gross(i), realizedPnl:gross(i) }));
  const { rows } = await read('bulk', () => bulkResponse(data));
  const points = checkTrends(rows, 'short', [0, 0, 0, 50], [20, 20, 10]);
  assert.equal(points.at(-1).time, t + 5);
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

test('Pacifica trend review keeps 50 fills and counts only exit outcomes, excluding funding', async () => {
  const data = { positions:[], info:[{symbol:'SOL', instrument_type:'perpetual'}], 'trades/history':[], 'funding/history':[] };
  for (let i = 0; i < 26; i++) {
    const n = i * 3;
    const base = { account, symbol:'SOL', amount:'1', price:'10', fee:'0' };
    data['trades/history'].push({ ...base, side:'open_long', history_id:n+1, created_at:t+n+1, pnl:'0' },
      { ...base, side:'close_long', history_id:n+3, created_at:t+n+3, price:String(10+gross(i)), pnl:String(gross(i)) });
    data['funding/history'].push({ ...base, side:'bid', history_id:n+2, created_at:t+n+2, payout:'0.1' });
  }
  const { count, rows } = await read('pacifica', url =>
    Response.json({success:true, data:data[url.pathname.slice('/api/v1/'.length)], has_more:false}));
  assert.equal(count, 78);
  assert.equal(rows.filter(row => row.kind !== 'funding').length, 50);
  assert.equal(rows.filter(row => row.kind === 'funding').length, 25);
  assert.equal(rows.at(-1).time, t + 4);
  checkTrends(rows, 'long', [25, 0, 0, 25], [10, 10, 5]);

  // A partial first page can establish increases and reductions, but
  // cannot distinguish an initial entry or final exit from a partial fill.
  const partial = await read('pacifica', url => {
    const path = url.pathname.slice('/api/v1/'.length);
    const more = path === 'trades/history';
    return Response.json({success:true, data:data[path], has_more:more, next_cursor:more ? 'older' : null});
  });
  assert.equal(partial.partial, true);
  checkTrends(partial.rows, 'long', [0, 25, 25, 0], [10, 10, 5]);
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

const position = { userPubkey: account, traderPdaIndex: 0, subaccountIndex: 0, complete: true, positionId: 'first',
  status: 'closed', side: 'long', marketSymbol: 'SOL', openedAt: new Date(t).toISOString(),
  closedAt: new Date(t + 1).toISOString(), avgEntryPrice: 10, avgExitPrice: 12, exitSize: 1, fees: 0.1,
  realizedPnl: 2, netPnl: 1.9, fundingPayment: 0 };
test('Phoenix stays on PDA 0 / subaccount 0 and excludes incomplete closes', async () => {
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

test('Phoenix trend review uses reported gross outcomes, including flat closes with negative net', async () => {
  const data = Array.from({length:52}, (_, i) => ({ ...position, positionId:String(i),
    openedAt:new Date(t + i*2).toISOString(), closedAt:new Date(t + i*2 + 1).toISOString(),
    avgExitPrice:10+gross(i), realizedPnl:gross(i), netPnl:gross(i)-position.fees }));
  const { rows } = await read('phoenix', () => Response.json({data, hasMore:false}));
  const points = checkTrends(rows, 'long', [0, 0, 0, 50], [20, 20, 10]);
  assert.equal(points.at(-1).time, t + 5);
});

const jupiter = { owner: account, positionPubkey: 'pos', mint: jupiterMints.SOL, side: 'short',
  action: 'Decrease', createdTime: t / 1000, size: '100', price: '20', fee: '0.1', borrowFee: '0.01', pnl: null };
test('Jupiter projects the latest 50 fills, excludes collateral and checks the exact mint', async () => {
  const dataList = Array.from({ length: 53 }, (_, i) => ({ ...jupiter, txHash: 'tx' + i, createdTime: t / 1000 + i }));
  dataList[52].size = '0';
  dataList[52].collateralUsdDelta = '-100';
  dataList[51].mint = 'SOL';
  const lookup = await read('jupiter', url => {
    assert.equal(url.origin, 'https://perps-api.jup.ag');
    assert.equal(url.searchParams.get('walletAddress'), account);
    return Response.json({ count: dataList.length, dataList });
  });
  assert.equal(lookup.count, 51);
  assert.equal(lookup.rows.length, 50);
  assert.deepEqual(lookup.rows[0], { kind: 'decrease', side: 'short', time: t + 50_000, notional: 100, price: 20, fee: 0.1 });
  assert.equal(lookup.rows.at(-1).time, t + 1000);
  checkTrends(lookup.rows, 'short', [0, 0, 50, 0], null);
});

test('Jupiter trend review counts only reductions with reported outcomes', async () => {
  const dataList = Array.from({length:52}, (_, i) => ({ ...jupiter, txHash:'tx'+i, createdTime:t/1000+i,
    action:i%2 ? 'Decrease' : 'Increase', pnl:i%2 ? String(gross((i-1)/2)) : '0' }));
  const { rows } = await read('jupiter', () => Response.json({count:dataList.length, dataList}));
  const points = checkTrends(rows, 'short', [0, 25, 25, 0], [10, 10, 5]);
  assert.equal(points.at(-1).time, t + 2_000);
});

test('GMTrade trend review uses gross results on exits from the owner indexer without RPC', async () => {
  const events = indexedEvents(52);
  for (let i = 1; i < events.length; i += 2) {
    const pnl = String(BigInt(gross((i-1)/2)) * unit);
    events[i].pnlPnl = events[i].pnlUncappedPnl = pnl;
  }
  const { rows } = await read('gmtrade', () => Response.json({data:{tradeEvents:events.toReversed()}}),
    {account:events[0].user});
  const points = checkTrends(rows, 'long', [25, 0, 0, 25], [10, 10, 5]);
  assert.equal(points.at(-1).time, Date.parse(events[2].ts));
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

function checkAccountPreview(result, symbols) {
  const { rows } = result;
  assert.deepEqual(rows.map(r => r.symbol), symbols);
  const fills = rows.filter(r => r.kind !== 'funding');
  const { stats, points } = summarize(rows, { source:'auto', now:trendTime });
  assert.ok(validStats(stats));
  assert.ok(validTrendPoints(points, stats, trendTime));
  assert.deepEqual(points.map(p => p.asset), fills.map(r => r.symbol));
  assert.doesNotMatch(JSON.stringify(result), /"account"|"owner"|"id"|"positionId"|"mint"|"txHash"|[a-zA-Z0-9]{32}/);
  return stats;
}

test('BULK account review takes the latest 50 across tickers absent from the chart, excluding ambiguous symbols and isolated accounts', async () => {
  const data = Array.from({length:52}, (_,i) => ({ ...bulk, symbol:i % 2 ? 'BTC-USD' : 'ETH-USD',
    sequence:i + 1, openTime:ns(i * 2), closeTime:ns(i * 2 + 1) }));
  data.push(...['kBONK-USD', 'KBONK-USD', 'BTC-USDC'].map(symbol => ({ ...bulk, symbol, closeTime:ns(150) })),
    { ...bulk, symbol:'ETH-USD', iso:true, isoPubkey:jupiterMints.SOL, closeTime:ns(160) });
  const result = await read('bulk', () => bulkResponse(data), { allMarkets:true });
  assert.equal(result.count, 52);
  assert.deepEqual(result.reminderRows, []);
  assert.equal(result.rows[0].time, t + 103);
  assert.equal(result.rows.at(-1).time, t + 5);
  const stats = checkAccountPreview(result, Array.from({length:50}, (_,i) => i % 2 ? 'ETH' : 'BTC'));
  assert.equal(stats.within5m.count, 0);
  assert.equal(stats.sameSide.count, 0);
});

test('50 newer off-chart closes cannot displace the selected market’s reminder sample', async () => {
  const data = Array.from({length:102}, (_,i) => ({ ...bulk, symbol:i < 52 ? 'SOL-USD' : 'BTC-USD',
    sequence:i + 1, openTime:ns(i * 2), closeTime:ns(i * 2 + 1), realizedPnl:i < 52 ? -1 : 1 }));
  let calls = 0;
  const result = await read('bulk', () => { calls++; return bulkResponse(data); }, { allMarkets:true });
  assert.equal(calls, 1);
  checkAccountPreview(result, Array(50).fill('BTC'));
  assert.deepEqual(result.reminderRows, Array.from({length:50}, (_,i) =>
    ({symbol:'SOL', time:t + 103 - 2*i, kind:'close', pnl:-1})));
  const notice = globalThis.PerpAtlasTradeTrends.recentActivity(result.reminderRows,
    {source:'auto', symbol:'SOL', now:t + 204});
  assert.equal(notice.kind, 'losses');
  assert.equal(notice.count, 50);
});

test('Pacifica account preview keeps interleaved positions in receipt order and excludes funding from trends', async () => {
  const fill = { account, amount:'1', price:'10', fee:'0' };
  const data = {
    positions:[], info:['ETH','kBONK'].map(symbol => ({symbol, instrument_type:'perpetual'})),
    'trades/history':[
      { ...fill, history_id:1, created_at:t+1, symbol:'ETH', side:'open_long' },
      { ...fill, history_id:2, created_at:t+2, symbol:'kBONK', side:'open_short' },
      { ...fill, history_id:3, created_at:t+4, symbol:'ETH', side:'close_long' },
      { ...fill, history_id:4, created_at:t+5, symbol:'kBONK', side:'close_short' },
    ],
    'funding/history':[{ account, history_id:3, created_at:t+3, symbol:'ETH', side:'bid', amount:'1', payout:'0.1' }],
  };
  for (const partial of [false,true]) {
    const result = await read('pacifica', url => {
      const path = url.pathname.slice('/api/v1/'.length);
      const more = partial && path === 'trades/history';
      return Response.json({ success:true, data:data[path], has_more:more, next_cursor:more ? 'next' : null });
    }, { allMarkets:true, symbol:'ETH' });
    assert.equal(result.partial, partial);
    assert.deepEqual(result.reminderRows, [
      { symbol:'ETH', time:t+4, kind:partial ? 'decrease' : 'close' },
      { symbol:'ETH', time:t+1, kind:partial ? 'increase' : 'open' },
    ]);
    checkAccountPreview(result, partial ? ['KBONK','ETH','KBONK','ETH'] : ['KBONK','ETH','ETH','KBONK','ETH']);
    assert.deepEqual(result.rows.map(r => r.kind),
      partial ? ['decrease','decrease','increase','increase'] : ['close','close','funding','open','open']);
    assert.ok(result.rows.every(r => r.side === (r.symbol === 'ETH' ? 'long' : 'short')));
  }
});

test('Phoenix account preview keeps only complete closes on the standard subaccount', async () => {
  const data = [
    { ...position, marketSymbol:'BTC' },
    { ...position, positionId:'second', marketSymbol:'kBONK', closedAt:new Date(t + 2).toISOString() },
    { ...position, positionId:'third', subaccountIndex:1 },
    { ...position, positionId:'fourth', complete:false },
  ];
  const result = await read('phoenix', () => Response.json({data, hasMore:false}), { allMarkets:true });
  assert.equal(result.partial, true);
  checkAccountPreview(result, ['KBONK','BTC']);
});

test('Jupiter account preview needs at most one market lookup and skips unverifiable mints', async () => {
  const mint = '1'.repeat(31) + '2';
  const trades = [jupiterMints.BTC, jupiterMints.ETH, mint, 'BTC'].map((mint, i) => ({
    ...jupiter, txHash:'tx'+i, positionPubkey:'pos'+i, mint, createdTime:t/1000+i,
  }));
  const custom = { owner:account, positionPubkey:'pos2', asset:'kNEW', assetMint:mint, updatedTime:t/1000+2, side:'short' };
  const requests = [];
  const lookup = (fills, positions) => read('jupiter', url => {
    requests.push(url.pathname);
    const dataList = url.pathname === '/v2/positions' ? positions : fills;
    return Response.json({count:dataList.length, dataList});
  }, { allMarkets:true });
  checkAccountPreview(await lookup(trades.slice(0,2)), ['ETH','BTC']);
  assert.deepEqual(requests, ['/v2/trades']);
  requests.length = 0;
  checkAccountPreview(await lookup(trades, [custom]), ['KNEW','ETH','BTC']);
  assert.deepEqual(requests, ['/v2/trades','/v2/positions']);
  assert.deepEqual(await lookup(trades.slice(2), []), { unmapped:true });
  for (const positions of [[{ ...custom, asset:'SOL' }], [{ ...custom, updatedTime:t/1000 }], [{ ...custom, owner:jupiterMints.BTC }],
    [custom, { ...custom, asset:'OTHER', positionPubkey:'pos3' }]]) {
    const result = await lookup(trades, positions);
    checkAccountPreview(result, ['ETH','BTC']);
    assert.equal(result.partial, true);
  }
});

test('GMTrade account review identifies registered pools separately and never exposes the market token', async () => {
  const events = indexedEvents(4);
  events[1].marketToken = 'xiLDzynfr7JEoYinAEunZtdz9ubjVAqa5Ap7gJ9y43L';
  events[2].marketToken = 'Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8';
  events[3].marketToken = jupiterMints.SOL;
  const result = await read('gmtrade', () => Response.json({data:{tradeEvents:events.toReversed()}}),
    {account:events[0].user, symbol:'SOL', allMarkets:true});
  assert.deepEqual(result.rows.map(r => r.market), ['BTC/USD [USDC-USDC]', 'SOL/USD [WSOL-WSOL]', 'SOL/USD [USDC-USDC]']);
  assert.deepEqual(result.reminderRows, [{symbol:'SOL', time:Date.parse(events[0].ts), kind:'open'}]);
  assert.equal(result.rows[0].quantity, undefined);
  const stats = checkAccountPreview(result, ['BTC','SOL','SOL']);
  assert.equal(stats.within5m.count, 0);
});
