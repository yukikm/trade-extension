import test from 'node:test';
import { nativeCashPostings } from '../extension/native-cash-postings.js';
import { decimal as cashDecimal, textAmount as cashText } from '../extension/decimal.js';
import assert from 'node:assert/strict';
import { loadJupiterPositionReview } from '../extension/account.js';
import { jupiterImport } from '../extension/jupiter-import.js';
import { mergeNativePositions } from '../extension/native-history.js';
import { jupiterDailyEvidence } from '../extension/jupiter-history.js';
import { summarizePositions } from '../extension/review.js';
import { accountKey, similarTrades } from '../extension/similar-trades.js';

const account = '11111111111111111111111111111111';
const mints = {
  SOL: 'So11111111111111111111111111111111111111112',
  BTC: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
  ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
};
const start = Date.UTC(2026, 10, 14) / 1000;
function snapshot(asset = 'SOL', opened = 3, closed = 7) {
  return {
    asset, assetMint: mints[asset], positionPubkey: 'pda-' + asset, side: 'short',
    createdTime: start + opened, updatedTime: start + closed, sizeUsd: '0',
  };
}
function trade(n, action, size, pnl, extra = {}) {
  return {
    txHash: 'tx-' + n, positionPubkey: 'pda-SOL', owner: account, mint: mints.SOL,
    side: 'short', action, size, price: '60', createdTime: start + n,
    fee: '0.45', borrowFee: '0.3', pnl, ...extra,
  };
}
function load(rows, snapshots = [snapshot()], after = snapshots, partial) {
  let reads = 0;
  return loadJupiterPositionReview(account, {
    now: (start + 100) * 1000,
    fetcher(url) {
      const dataList = url.pathname === '/v2/positions' ? (reads++ ? after : snapshots) : rows.toReversed();
      return Response.json({ count: dataList.length, dataList }, { status: partial === url.pathname ? 206 : 200 });
    },
  });
}

const cycle = [
  trade(3, 'Increase', '100', null),
  trade(4, 'Increase', '15.02', null, { price: '62.01' }),
  trade(5, 'Increase', '0', null, { collateralUsdDelta: '-10', price: null }),
  trade(6, 'Decrease', '60.02', '3'),
  trade(7, 'Decrease', '55', '5.000000000000000001'),
];

test('Jupiter reimports can fill gaps but cannot drop a previously recorded collateral fee', async () => {
  const complete = jupiterImport(account, await load(cycle)).positions;
  const missing = jupiterImport(account, await load(cycle.filter(t => t.txHash !== 'tx-5'))).positions;
  assert.equal(missing[0].costExact, '1.8');
  assert.equal(complete[0].costExact, '2.25');
  assert.throws(() => mergeNativePositions(complete, missing, 'jupiter'));
  assert.deepEqual(mergeNativePositions(missing, complete, 'jupiter'), complete);
  const other = jupiterImport(account, await load(cycle.with(2, { ...cycle[2], txHash: 'replacement' }))).positions;
  assert.throws(() => mergeNativePositions(complete, other, 'jupiter'));
});

test('Jupiter imports the confirmed PDA lifecycle with exact USD amounts and no synthetic base fills', async () => {
  const review = await load([trade(1, 'Increase', '33', null), trade(2, 'Decrease', '33', '-4'), ...cycle]);
  const { positions, excluded } = jupiterImport(account, review);
  assert.deepEqual([positions.length, excluded], [1, 1]);
  const [p] = positions;
  assert.equal(p.native, true);
  assert.equal(p.id, JSON.stringify(['native', 'jupiter', account, null, p.nativeId]));
  assert.deepEqual([p.account, p.symbol, p.side, p.positionId], [account, 'SOL', 'short', 'pda-SOL']);
  assert.deepEqual([p.openedAt, p.closedAt], [(start + 3) * 1000, (start + 7) * 1000]);
  assert.deepEqual([p.avgEntry, p.avgExit, p.entryQty, p.exitQty], [null, null, null, null]);
  assert.deepEqual([p.entryValue, p.exitValue], [115.02, 115.02]);
  assert.deepEqual([p.grossExact, p.costExact, p.feesExact, p.borrowExact, p.netExact],
    ['8.000000000000000001', '2.25', '0.75', '1.5', '5.750000000000000001']);
  assert.deepEqual(p.events.map(e => [e.type, e.action, e.remainingUsd]), [
    ['usdFill', '新規', '100'], ['usdFill', '増玉', '115.02'], ['collateral', '担保移動', '115.02'],
    ['usdFill', '部分決済', '55'], ['usdFill', '決済', '0'],
  ]);
  assert.deepEqual([p.events[1].price, p.events[1].sizeUsd, p.events[1].fee, p.events[1].borrow],
    ['62.01', '15.02', '0.15', '0.3']);
  assert.deepEqual([p.events[2].price, p.events[2].collateralUsdDelta], [null, '-10']);
  assert.equal(p.events[4].gross, '5.000000000000000001');
  assert.equal(p.events[4].id, 'tx-7');
  assert.ok(p.events.every(e => !('quantity' in e || 'lines' in e || 'title' in e || 'orderId' in e)));
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p);
  assert.equal(summarizePositions(positions, { exact: true }).total, p.netExact);
  const reference = { move: 1, volumeRatio: 1 };
  const sample = cutoff => similarTrades({
    closed: positions, group: accountKey(p), selection: { cutoff, reference }, context: () => reference,
  });
  assert.equal(sample(p.closedAt - 1).stats.count, 0);
  assert.equal(sample(p.closedAt).stats.exact.total, p.netExact);
});

test('Jupiter supports BTC and ETH without aliasing positions, even across PDA reuse', async () => {
  const snapshots = [snapshot('BTC'), snapshot('ETH')];
  const trades = snapshots.flatMap(({ assetMint, positionPubkey }) =>
    cycle.map(t => ({ ...t, mint: assetMint, positionPubkey })));
  const { positions } = jupiterImport(account, await load(trades, snapshots));
  assert.deepEqual(positions.map(p => p.symbol).sort(), ['BTC', 'ETH']);
  assert.notEqual(positions[0].id, positions[1].id);
  const later = await load(cycle.map(t => ({ ...t, createdTime: t.createdTime + 10 })), [snapshot('SOL', 13, 17)]);
  const current = jupiterImport(account, await load(cycle)).positions[0];
  assert.notEqual(jupiterImport(account, later).positions[0].id, current.id);
  assert.equal(jupiterImport(account, await load(cycle)).positions[0].id, current.id);
});

test('Jupiter ignores stale accounts, changed snapshots, open and ambiguous cycles, missing P&L and partial responses', async () => {
  const none = review => assert.deepEqual(jupiterImport(account, review).positions, []);
  const review = await load(cycle);
  assert.deepEqual(jupiterImport(mints.SOL, review), { positions: [], excluded: 1 });
  none(await load(cycle, [snapshot()], [snapshot('SOL', 3, 8)]));
  none(await load(cycle, []));
  none(await load(cycle.slice(0, 4), [{ ...snapshot('SOL', 3, 6), sizeUsd: '55000000' }]));
  none(await load([...cycle, trade(6, 'Increase', '10', null, { txHash: 'tie' })]));
  none(await load(cycle.with(-1, { ...cycle.at(-1), pnl: null })));
  none(await load(cycle.with(2, { ...cycle[2], collateralUsdDelta: '0' })));
  none(await load(cycle.with(-1, { ...cycle.at(-1), size: '54.999999999999999999' })));
  none(await load(cycle, [snapshot()], [snapshot()], '/v2/positions'));
  await assert.rejects(load(cycle, [snapshot()], [snapshot()], '/v2/trades'));
});

test('Jupiter withholds inconsistent cost components, repeated transactions and altered settlement totals', async () => {
  for (const bad of [{ borrowFee: '-0.01' }, { borrowFee: '0.450000000000000001' }, { txHash: 'tx-3' }]) {
    const review = await load(cycle.with(3, { ...cycle[3], ...bad }));
    assert.deepEqual(jupiterImport(account, review), { positions: [], excluded: 1 });
    assert.equal(review.positions[0].net, null);
    assert.equal(jupiterDailyEvidence(review).cashflows.find(e => e.time === (start + 6) * 1000).amount, null);
  }
  for (const bad of [{ net: '5.75' }, { fees: '2.249999999999999999' }, { borrow: '1' }, { verifiedOpening: false }]) {
    const review = await load(cycle);
    Object.assign(review.positions[0], bad);
    assert.deepEqual(jupiterImport(account, review), { positions: [], excluded: 1 });
  }
});

test('Jupiter checks transaction identity across reused PDA cycles, including unmatched earlier rows', async () => {
  const before = trade(2, 'Decrease', '33', '-4', { txHash: cycle[0].txHash });
  for (const earlier of [[trade(1, 'Increase', '33', null), before], [before]]) {
    const review = await load([...earlier, ...cycle]);
    assert.deepEqual(jupiterImport(account, review).positions, []);
    assert.equal(review.positions[0].net, null);
    assert.equal(jupiterDailyEvidence(review).cashflows.filter(e => e.amount === null).length, 2);
  }
});

test('Jupiter excludes a PDA with contradictory market or side history without losing other positions', async () => {
  const btc = cycle.map(t => ({ ...t, positionPubkey: 'pda-BTC', mint: mints.BTC }));
  for (const mismatch of [{ side: 'long' }, { mint: mints.ETH }]) {
    const earlier = trade(1, 'Increase', '10', null, mismatch);
    const review = await load([earlier, ...cycle, ...btc], [snapshot(), snapshot('BTC')]);
    assert.deepEqual(jupiterImport(account, review).positions.map(p => p.symbol), ['BTC']);
  }
});

test('Jupiter updates re-read the prior cycle, preserve its collateral and import only the latest verified close', async () => {
  const saved = jupiterImport(account, await load(cycle)).positions;
  const next = cycle.map(row => ({ ...row, txHash: 'new-' + row.txHash, createdTime: row.createdTime + 10 }));
  const latest = snapshot('SOL', 13, 17);
  const fetchUpdate = (rows, after = latest) => {
    let reads = 0;
    return loadJupiterPositionReview(account, { saved, now: (start + 100) * 1000,
      fetcher(url) {
        if (url.pathname === '/v2/positions') return Response.json({ count: 1, dataList: [reads++ ? after : latest] });
        assert.equal(url.searchParams.get('createdAtAfter'), String(start + 3));
        assert.equal(url.searchParams.get('createdAtBefore'), String(start + 100));
        return Response.json({ count: rows.length, dataList: rows.toReversed() });
      },
    });
  };
  const update = await fetchUpdate([...cycle, ...next]);
  assert.equal(update.from, saved[0].openedAt);
  assert.equal(update.updates.positions.length, 1);
  assert.equal(update.updates.positions[0].openedAt, (start + 13) * 1000);
  assert.equal(mergeNativePositions(saved, update.updates.positions, 'jupiter').length, 2);
  assert.equal(jupiterDailyEvidence(update).dailyComplete, false);
  for (const invalid of [cycle.filter(t => t.txHash !== 'tx-5'),
    cycle.with(2, { ...cycle[2], fee: '0.46' }), cycle.with(1, { ...cycle[1], price: '61' }),
    [...cycle, trade(2, 'Increase', '10', null)]]) {
    await assert.rejects(fetchUpdate([...invalid, ...next]));
  }
  await assert.rejects(fetchUpdate([...cycle, ...next], { ...latest, updatedTime: start + 18 }));
  await assert.rejects(fetchUpdate([...cycle, ...next.slice(0, -1)]));
});

test('Jupiter update starts early enough for a different PDA, ignores other sources and rejects stale identity', async () => {
  const { jupiterBoundary, savedJupiter } = await import('../extension/jupiter-sync.js');
  const [prior] = jupiterImport(account, await load(cycle)).positions;
  const file = { nativePositions: [prior, { ...prior, account: 'different' }, { ...prior, venue: 'phoenix' }] };
  assert.deepEqual(savedJupiter(file, account), [prior]);
  const latest = { id: prior.positionId, mint: mints.SOL, openedAt: prior.openedAt, updatedAt: prior.closedAt, side: prior.side };
  const earlier = { ...latest, id: 'pda-ETH', mint: mints.ETH, openedAt: prior.openedAt - 100000 };
  assert.equal(jupiterBoundary(account, [prior], [earlier, latest]), earlier.openedAt);
  const tied = { ...prior, positionId: 'pda-ETH', symbol: 'ETH', openedAt: prior.openedAt - 1000 };
  const reopened = [latest, earlier].map(p => ({ ...p, openedAt: prior.closedAt + 1000, updatedAt: prior.closedAt + 2000 }));
  for (const saved of [[prior, tied], [tied, prior]])
    assert.equal(jupiterBoundary(account, saved, reopened), tied.openedAt);
  const previous = { ...prior, openedAt: prior.openedAt - 6000, closedAt: prior.openedAt - 2000 };
  assert.throws(() => jupiterBoundary(account, [previous, tied],
    [{ ...reopened[0], mint: mints.BTC, sizeMicros: '1' }, reopened[1]]), /差分/);
  for (const invalid of [[], [earlier], [{ ...latest, updatedAt: prior.closedAt - 1000 }], [{ ...latest, side: 'long' }]])
    assert.throws(() => jupiterBoundary(account, [prior], invalid));
});

test('Jupiter updates reject late collateral and extra fills inside a saved lifecycle on a reused PDA', async () => {
  // The missing transfer did not change size. A fresh latest-PDA lookup cannot
  // reverify the earlier close or silently keep the old, lower fee total.
  const saved = jupiterImport(account, await load(cycle.filter(t => t.txHash !== 'tx-5'))).positions;
  const latest = snapshot('SOL', 13, 17);
  const next = cycle.map(row => ({ ...row, txHash: 'new-' + row.txHash, createdTime: row.createdTime + 10 }));
  const check = rows => loadJupiterPositionReview(account, { saved, now: (start + 100) * 1000,
    fetcher(url) {
      const dataList = url.pathname === '/v2/positions' ? [latest] : [...rows, ...next].toReversed();
      return Response.json({ count: dataList.length, dataList });
    },
  });
  const earlier = cycle.filter(t => t.txHash !== 'tx-5');
  await assert.rejects(check(cycle), /差分/);
  for (const n of [3, 5, 7])
    await assert.rejects(check([...earlier, trade(n, 'Increase', '1', null, { txHash: 'late' })]), /差分/);
  // Other, non-overlapping historical cycles must not be attributed to this one.
  const update = await check([...earlier, trade(8, 'Increase', '5', null), trade(9, 'Decrease', '5', '1')]);
  assert.deepEqual(update.updates.positions.map(p => p.openedAt), [(start + 13) * 1000]);
  assert.equal(saved[0].costExact, '1.8');
});

test('Jupiter native cash leaves collateral transfers out of P&L and charges each fee component once', async () => {
  const {positions:[p]} = jupiterImport(account,await load(cycle));
  const postings = nativeCashPostings(p);
  const collateral = postings.filter(r=>r.sourceId === 'tx-5');
  assert.deepEqual(collateral.map(r=>[r.kind,r.originalAmount,r.conversion.kind,r.postedAt]),
    [['tradeFee','-0.15','reported',p.events[2].time],['borrow','-0.3','reported',p.events[2].time]]);
  assert.equal(collateral[0].sourceAmount,'0.45');
  assert.deepEqual(postings.filter(r=>r.kind === 'realized').map(r=>[r.sourceId,r.usdAmount]),[
    ['tx-6','3'],['tx-7','5.000000000000000001']]);
  assert.equal(cashText(postings.reduce((sum,r)=>sum+cashDecimal(r.usdAmount),0n)),p.netExact);
  const original = structuredClone(p);
  original.events[2].reportedFee = '1';
  assert.ok(nativeCashPostings(original).filter(r=>r.sourceId === 'tx-5').every(r=>r.usdAmount === null));
});
