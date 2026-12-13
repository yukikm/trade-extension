import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeEntry, nativeScope, nativeSpotSource, nativeSummaryGroups, phoenixReplayPosition } from '../extension/native-position-review.js';
import { loadJupiterPositionReview, loadPhoenixPositions } from '../extension/account.js';
import { jupiterMints } from '../extension/markets.js';
import { loadExitDay } from '../extension/market.js';
import { replayExit } from '../extension/exit-replay.js';

const bar = 300_000, t = Date.UTC(2026, 10, 11);
const key = (slot) => ({slot,slotIndex:0,eventIndex:1});
const p = {symbol:'SOL', complete:true, openedAt:t, closedAt:t+240000, side:'short',
  entrySize:'3', exitSize:'3', openKey:key(1), closeKey:key(4), net:'-2', totalFees:'0.14',
  subaccount:0, gross:'-2', funding:'0.14'};
const trades = [
  ['open','2','100','-2','0.10'], ['increase','1','99','-3','-0.01'],
  ['reduce','2','100.5','-1','0.03'], ['close','1','100','0','0.02'],
].map(([action,quantity,price,sizeAfter,fee],i) =>
  ({action,quantity,price,sizeAfter,fee,...key(i+1),time:i === 3 ? p.closedAt : t+i*1000}));

test('native spot review requires Jupiter opening time and the matching mint, or a complete Phoenix position', () => {
  const jup = {...p,mint:'So11111111111111111111111111111111111111112',verifiedOpening:true};
  assert.equal(nativeEntry('jupiter',jup),true);
  assert.equal(nativeEntry('jupiter',{...jup,mint:'SOL'}),false);
  assert.equal(nativeEntry('jupiter',{...jup,verifiedOpening:false}),false);
  assert.equal(nativeEntry('phoenix',{...p,complete:false}),false);
  assert.equal(nativeEntry('phoenix',{...p,symbol:'JitoSOL'}),false);
  assert.equal(nativeEntry('jupiter',{...jup,symbol:'ETH',mint:jupiterMints.ETH}),true);
  assert.equal(nativeEntry('jupiter',{...jup,symbol:'ETH'}),false);
  assert.equal(nativeEntry('jupiter',{...jup,symbol:'UNKNOWN',mint:undefined}),false);
});

test('selected market scopes direct lookup, spot backfill and exit replay without a SOL substitution', () => {
  const symbol = '1000PEPE', other = { ...p, symbol };
  const reference = { move: 1, volumeRatio: 1 };
  const selection = { symbol, cutoff: p.closedAt, side: p.side, reference };
  const scope = nativeScope('phoenix',[p, other],true,selection,() => reference);
  assert.deepEqual(scope.shown,[other]);
  const source = nativeSpotSource([],selection);
  assert.deepEqual(source.windows(scope.eligible).map(([, , asset]) => asset),[symbol]);
  assert.equal(phoenixReplayPosition(other,trades).position.symbol,symbol);
  assert.ok(phoenixReplayPosition(other,trades.map(t => ({ ...t, marketSymbol: 'PEPE' }))).reason);
});

test('Phoenix exit replay reconciles exact base sizes, short residuals, signed fees and both action keys', async () => {
  const {position} = phoenixReplayPosition(p,[...trades].reverse());
  assert.equal(position.events.length,2);
  const exitTime = t+3*bar, now = t+5*86400000;
  const perp = await loadExitDay('phoenix','SOL',exitTime,{now,fetcher:async(href, options)=>{
    const u = new URL(href), from = Number(u.searchParams.get('from')), to = Number(u.searchParams.get('to'));
    assert.equal(u.pathname,'/v1/candles_v2/SOL');
    assert.equal(from,t);
    assert.equal(to,t+86400000);
    assert.equal(options.credentials,'omit');
    return Response.json({symbol:'SOL',timeframe:'5m',from,to,bars:[
      {time:exitTime,isFinal:true,open:90,high:91,low:88,close:89,volume:2,tradeCount:2},
    ]});
  }});
  const result = replayExit({position,perp,venue:'phoenix',holdMinutes:15,asOf:now});
  assert.equal(result.status,'reference');
  assert.equal(result.quantity,3);
  assert.equal(result.entryFees,0.09);
  for (const changed of [{closedAt:t},{openKey:key(3)},{symbol:'ETH/USD'},{entrySize:'4'},{totalFees:'0.15'},{side:'long'}])
    assert.ok(phoenixReplayPosition({...p,...changed},trades).reason);
  for (const bad of [[...trades,trades[1]],trades.slice(1),trades.map((r,i)=>i===2?{...r,sizeAfter:'-2'}:r)])
    assert.ok(phoenixReplayPosition(p,bad).reason);
});


test('Phoenix single replay and the summary require the same reconciled settlement', () => {
  for (const changed of [{net:'-2.000000000000000001'}, {gross:'-1.99'}, {funding:'-0.14'}, {funding:null}]) {
    const row = {...p, ...changed};
    assert.equal(nativeSummaryGroups('phoenix', [row])[0].stats.count, 0);
    assert.match(phoenixReplayPosition(row, trades).reason, /純損益/);
  }
  assert.equal(phoenixReplayPosition(p, trades).position.netExact, '-2');
});

test('Phoenix preview rejects conflicting fill prices both with and without reported quote amounts', () => {
  const quoted = trades.map((t, i) => ({ ...t, value: ['200', '99', '201', '100'][i] }));
  assert.ok(phoenixReplayPosition(p, quoted).position);
  for (const source of [trades, quoted]) {
    const inconsistent = source.with(0, { ...source[0], price: '150' });
    assert.match(phoenixReplayPosition(p, inconsistent).reason, /約定価格/);
  }
});

test('native selected-candle scope excludes later closes, wrong side and unverified or unobserved spot regimes', () => {
  const ref = {move:1,volumeRatio:1};
  const selected = {cutoff:p.closedAt,side:'short',reference:ref};
  const closed = [
    {...p,closedAt:p.closedAt+1},
    {...p,complete:false},
    {...p,side:'long'},
    {...p,move:-1},
    {...p,missing:true},
    {...p,volumeRatio:0.99},
    p,
  ];
  const getContext = (row) => row.missing ? null : {move:row.move??1,volumeRatio:row.volumeRatio??2};
  const scope = nativeScope('phoenix',closed,true,selected,getContext);
  assert.equal(scope.scoped.length,6);
  assert.equal(scope.eligible.length,4);
  assert.deepEqual(scope.shown,[p]);
  const gm = [{...p,closed:false,lastAt:t},{...p,closed:true,lastAt:p.closedAt}];
  assert.deepEqual(nativeScope('gmtrade',gm,true,selected,getContext).shown,[gm[1]]);
  assert.equal(nativeScope('phoenix',closed,true,{...selected,reference:null},getContext).shown.length,0);
});

test('Phoenix sums signed funding as a payment or credit per subaccount and excludes inconsistent totals', async () => {
  const wallet = '11111111111111111111111111111111';
  const position = {
    userPubkey: wallet, traderPdaIndex: 0, status: 'closed', marketSymbol: 'SOL', complete: true, side: 'long',
    openedAt: new Date(t).toISOString(), closedAt: new Date(t + bar).toISOString(),
    avgEntryPrice: '100', avgExitPrice: '105', realizedPnl: '5', fees: '0.4',
  };
  const data = [
    { ...position, positionId: 'a', subaccountIndex: 0, fundingPayment: '-0.5', netPnl: '4.1' },
    { ...position, positionId: 'b', subaccountIndex: 1, fundingPayment: '0.7', netPnl: '5.3' },
    { ...position, positionId: 'c', subaccountIndex: 1, fundingPayment: '0.7', netPnl: '5.299999999999999999' },
    { ...position, positionId: 'd', subaccountIndex: 0, fundingPayment: '0', netPnl: '4.6', complete: false },
  ];
  const positions = await loadPhoenixPositions(wallet, 0, {
    fetcher: async () => Response.json({ data, hasMore: false, nextCursor: null }),
  });
  const reference = { move: 1, volumeRatio: 1 };
  const selection = { cutoff: t + bar, side: 'long', reference };
  const { shown } = nativeScope('phoenix', positions, true, selection, () => reference);
  const groups = nativeSummaryGroups('phoenix', shown);
  assert.deepEqual(groups.map(({ key, matched, stats }) => [key, matched, stats.count, stats.cost, stats.mean]),
    [[0, 1, 1, 0.9, 4.1], [1, 2, 1, -0.3, 5.3]]);
});

test('Jupiter only includes reconciled closes and counts borrow once within aggregate fees', () => {
  const row = { ...p, verifiedOpening: true, verified: true, mint: 'So11111111111111111111111111111111111111112',
    gross: '10', net: '8', fees: '2', borrow: '1.5' };
  const [group] = nativeSummaryGroups('jupiter', [
    row, { ...row, gross: '-1', net: '-3' }, { ...row, verified: false },
    { ...row, net: null }, { ...row, fees: null }, { ...row, net: '6.5' }, { ...row, verifiedOpening: false },
  ]);
  assert.equal(group.matched, 7);
  assert.equal(group.stats.count, 2);
  assert.equal(group.stats.mean, 2.5);
  assert.equal(group.stats.cost, 4);
  assert.equal(group.stats.winMean, 8);
  assert.equal(group.stats.lossMean, -3);
  assert.equal(group.stats.tailMean, -3);
});

test('Phoenix keeps numeric JSON precision and tests a microsecond close against the exact cutoff', async () => {
  const userPubkey = '1'.repeat(32), cutoff = t + bar, reference = { move: 1, volumeRatio: 1 };
  const base = {
    userPubkey, traderPdaIndex: 0, subaccountIndex: 0, status: 'closed', marketSymbol: 'SOL',
    complete: true, side: 'long', openedAt: new Date(t).toISOString(), closedAt: new Date(cutoff).toISOString(),
    avgEntryPrice: 100, avgExitPrice: 105, realizedPnl: 5, fees: 0.4, fundingPayment: 0.7, netPnl: 5.3,
  };
  const load = (rows) => loadPhoenixPositions(userPubkey, 0, {
    fetcher: async () => new Response(JSON.stringify({
      data: rows.map((row, i) => ({ ...base, positionId: String(i), ...row })), hasMore: false, nextCursor: null,
    }).replace('"rounded"', '5.299999999999999999')),
  });
  const positions = await load([{}, { netPnl: 'rounded' }, { closedAt: base.closedAt.replace('.000Z', '.000001Z') }]);
  assert.equal(positions[0].id, '2');
  const { shown } = nativeScope('phoenix', positions, true, { cutoff, reference }, () => reference);
  assert.deepEqual(shown.map(p => p.id), ['0', '1']);
  assert.equal(shown[1].net, '5.299999999999999999');
  assert.equal(nativeSummaryGroups('phoenix', shown)[0].stats.count, 1);
  await assert.rejects(load([{ openedAt: '2026-02-30T12:00:00Z' }]), /日時/);
  await assert.rejects(load([{ openedAt: base.closedAt.replace('.000Z', '.000002Z') }]), /順序/);
});

test('Jupiter numeric USD deltas cannot round an incomplete exit to a verified close', async () => {
  const owner = '1'.repeat(32), mint = 'So11111111111111111111111111111111111111112';
  const trade = { owner, mint, positionPubkey: 'a', side: 'long', price: 123, fee: 1e-7, borrowFee: 0 };
  const result = await loadJupiterPositionReview(owner, {
    now: t + 2 * bar,
    fetcher: async url => {
      const dataList = url.pathname === '/v2/positions'
        ? [{ ...trade, assetMint: mint, asset: 'SOL', sizeUsd: '0', createdTime: t/1000, updatedTime: (t+bar)/1000 }]
        : [{ ...trade, txHash: 'x', action: 'Increase', size: 1, createdTime: t/1000 },
          { ...trade, txHash: 'y', action: 'Decrease', size: 'rounded', pnl: 2, createdTime: (t+bar)/1000 }];
      return new Response(JSON.stringify({ dataList, count: dataList.length }).replace('"rounded"', '0.999999999999999999'));
    },
  });
  assert.equal(result.rows[0].fee, '0.0000001');
  assert.equal(result.positions.length, 0);
  assert.equal(result.unmatched, 2);
});

test('GMTrade oracle conversions and claimable funding never substitute for verified net settlement', () => {
  const fees = { order: '0.2', funding: '0.05', borrowing: '0.1', liquidation: '0', claimLong: '9', claimShort: null };
  const row = { ...p, user: 'a', lastAt: t + bar, closed: true, gross: '3', afterCosts: '2.65', fees };
  assert.deepEqual(nativeSummaryGroups('gmtrade', [row]), []);
});

test('Phoenix exit replay retains fractional opening and closing times and verifies them against fills', () => {
  const precise = { ...p, openedSubMs: '001', closedSubMs: '009' };
  const fills = trades.map((trade, i) => ({ ...trade, subMs: ['001', '', '', '009'][i] }));
  assert.ok(phoenixReplayPosition(precise, trades).reason);
  const { position } = phoenixReplayPosition(precise, fills);
  assert.equal(position.events[0].subMs, '001');
  assert.equal(position.closedAfterMs, true);
  const result = replayExit({ position, venue: 'phoenix', holdMinutes: 15, asOf: t + 6 * bar, perp: [] });
  assert.equal(result.missingExitBarAt, t + 4 * bar);
  const outOfOrder = fills.map((trade, i) => i === 1 ? { ...trade, time: t, subMs: '0001' } : trade);
  assert.ok(phoenixReplayPosition(precise, outOfOrder).reason);
});
