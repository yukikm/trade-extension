import test from 'node:test';
import assert from 'node:assert/strict';
import { loadJupiterPositionReview } from '../extension/account.js';
import { jupiterDailyEvidence } from '../extension/jupiter-history.js';
import { evaluateRules } from '../extension/order-control.js';

const account = '11111111111111111111111111111111';
const mint = 'So11111111111111111111111111111111111111112';
const epoch = 1700000000;
const now = (epoch + 60) * 1000;
function trade(n, action, size, pnl, extra = {}) {
  return {
    owner: account,
    positionPubkey: 'reused',
    txHash: 'tx' + n,
    mint,
    side: 'long',
    action,
    size,
    pnl,
    fee: '0.4',
    borrowFee: '0.25',
    price: '60',
    createdTime: epoch + n,
    ...extra,
  };
}
const snapshot = {
  positionPubkey: 'reused',
  assetMint: mint,
  asset: 'SOL',
  side: 'long',
  sizeUsd: '0',
  createdTime: epoch + 3,
  updatedTime: epoch + 7,
};
function load(trades, snapshots = [snapshot], after = snapshots) {
  let count = 0;
  return loadJupiterPositionReview(account, {
    now,
    fetcher(url) {
      assert.equal(url.searchParams.get('walletAddress'), account);
      if (url.pathname === '/v2/positions') {
        assert.equal(url.searchParams.get('includeClosedPositions'), 'true');
        const dataList = count++ ? after : snapshots;
        return Response.json({ count: dataList.length, dataList });
      }
      return Response.json({ count: trades.length, dataList: [...trades].reverse() });
    },
  });
}

test('Jupiter separates reused position cycles, USD changes and funding collateral costs', async () => {
  const result = await load([
    trade(1, 'Increase', '100', null),
    trade(2, 'Decrease', '100', '-3'),
    trade(3, 'Increase', '100', null),
    trade(4, 'Increase', '15.02', null),
    trade(5, 'Increase', '0', null, { collateralUsdDelta: '-10' }),
    trade(6, 'Decrease', '60.02', '3'),
    trade(7, 'Decrease', '55', '5'),
  ]);
  assert.equal(result.positions.length, 2);
  assert.equal(result.unmatched, 0);
  const [recent, previous] = result.positions;
  assert.deepEqual(
    [recent.net, recent.gross, recent.fees, recent.borrow, recent.verified],
    ['6', '8', '2', '1.25', true]
  );
  assert.deepEqual(
    recent.events.map((e) => [e.kind, e.remaining]),
    [
      ['新規', '100'],
      ['増玉', '115.02'],
      ['担保移動', '115.02'],
      ['部分決済', '55'],
      ['決済', '0'],
    ]
  );
  assert.deepEqual([previous.net, previous.verified], ['-3.8', false]);
});

test('unknown PnL, concurrent state, timestamp ties and rounding conflicts stay explicit', async () => {
  const trades = [trade(3, 'Increase', '200', null), trade(7, 'Decrease', '200', null)];
  const missing = await load(trades);
  assert.equal(missing.positions[0].net, null);
  const changed = await load(trades, [snapshot], [{ ...snapshot, updatedTime: epoch + 8 }]);
  assert.match(changed.warning, /更新/);
  assert.equal(changed.positions[0].verified, false);
  const tied = await load([...trades, trade(7, 'Increase', '11', null, { txHash: 'tied' })]);
  assert.equal(tied.positions.length, 0);
  assert.equal(tied.unmatched, 3);
  const truncated = await load([trade(3, 'Increase', '200', null), trade(7, 'Decrease', '199.99', '1')]);
  assert.equal(truncated.positions.length, 0);
  assert.equal(truncated.unmatched, 2);
});

test('open Jupiter positions reconcile against native micro-USD instead of dividing by a close price', async () => {
  const result = await load(
    [trade(3, 'Increase', '100', null), trade(7, 'Decrease', '25.12', '2')],
    [{ ...snapshot, sizeUsd: '74880000' }]
  );
  assert.equal(result.positions.length, 0);
  assert.equal(result.unmatched, 0);
  assert.equal(result.open[0].remaining, '74.88');
});

test('missing native opening or update prevents confirmation of the latest cycle and daily coverage', async () => {
  const trades = [trade(4, 'Increase', '100', null), trade(7, 'Decrease', '100', '-5')];
  const closed = await load(trades);
  assert.equal(closed.positions.length, 0);
  assert.equal(closed.unmatched, 2);
  assert.equal(jupiterDailyEvidence(closed).dailyComplete, false);
  const open = await load([trade(3, 'Increase', '100', null)], [{ ...snapshot, sizeUsd: '100000000' }]);
  assert.equal(open.open.length, 0);
  assert.equal(open.unmatched, 1);
  assert.equal(jupiterDailyEvidence(open).dailyComplete, false);
});

test('Jupiter daily cashflows book exchange-reported fees once at their event even for still-open positions', async () => {
  const rows = [
    trade(3, 'Increase', '100', null),
    trade(4, 'Increase', '0', null, { collateralUsdDelta: '-10' }),
    trade(7, 'Decrease', '20', '-2'),
  ];
  const review = await load(rows, [{ ...snapshot, sizeUsd: '80000000' }]);
  const evidence = jupiterDailyEvidence(review);
  assert.equal(evidence.dailyComplete, true);
  assert.deepEqual(
    evidence.cashflows.map((row) => row.amount),
    ['-2.4', '-0.4', '-0.4']
  );
  assert.equal(evaluateRules({ ...evidence, dailyLimit: '3', now, timeZone: 'UTC' })[0].status, 'active');
  const unknown = await load([trade(3, 'Increase', '100', null), trade(7, 'Decrease', '100', null)]);
  const ambiguous = jupiterDailyEvidence(unknown);
  assert.equal(evaluateRules({ ...ambiguous, dailyLimit: '3', now, timeZone: 'UTC' })[0].status, 'unknown');
  assert.equal(jupiterDailyEvidence(await load(rows, [])).dailyComplete, false);
  assert.equal(jupiterDailyEvidence(await load([], [snapshot])).dailyComplete, false);
  assert.equal(jupiterDailyEvidence(await load([], [])).dailyComplete, true);
});
