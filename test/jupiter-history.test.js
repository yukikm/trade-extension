import test from 'node:test';
import assert from 'node:assert/strict';
import { loadJupiterPositionReview } from '../extension/account.js';
import { jupiterDailyEvidence } from '../extension/jupiter-history.js';
import { createGuardService } from '../extension/guard-evidence.js';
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

test('Jupiter posted daily rules exhaust offset pages and separate the local day from a prior partial close', async () => {
  const midnight = Date.UTC(2026, 11, 1) / 1000;
  const rows = [[-2,'Increase','100',null], [-1,'Decrease','50','-3'], [1,'Decrease','50','10']]
    .map(([delta,action,size,pnl]) => trade(delta, action, size, pnl, { createdTime:midnight+delta,
      fee:delta === 1 ? '2' : '0', borrowFee:delta === 1 ? '1' : '0' }));
  const starts = [];
  const lookup = createGuardService({ clock:() => (midnight+10)*1000, fetcher:async u => {
    const url = new URL(u);
    if (url.pathname === '/v2/positions')
      return Response.json({ count:1, dataList:[{ ...snapshot, createdTime:midnight-2, updatedTime:midnight+1 }] });
    const offset = Number(url.searchParams.get('start')); starts.push(offset);
    return Response.json({ count:3, dataList:rows.toReversed().slice(offset,offset+2) });
  }});
  const result = await lookup('jupiter', { account, dailyBasis:'posted-cashflows', dailyLimit:'3', timeZone:'UTC' });
  const tracked = await lookup('jupiter', {account,timeZone:'UTC',dailyOnly:true});
  assert.deepEqual([tracked.daily.net,tracked.rules],['8',[]]);
  assert.deepEqual(starts, [0,2]);
  assert.deepEqual([result.daily.net, result.rules[0].status], ['8','inactive']);
});

test('Jupiter daily guard requires the reconstructed final USD balance for each native PDA', async () => {
  const rows = [trade(3,'Increase','100',null),trade(7,'Decrease','50','-5')];
  const native = amount => ({...snapshot,sizeUsd:amount});
  async function daily(size) {
    const fetcher = async raw => {
      const dataList = new URL(raw).pathname.endsWith('/positions') ? [native(size)] : rows.toReversed();
      return Response.json({count:dataList.length,dataList});
    };
    return createGuardService({fetcher,clock:() => now})('jupiter',{
      account,timeZone:'UTC',dailyLimit:'1',dailyBasis:'posted-cashflows',
    });
  }
  const mismatch = await daily('80000000');
  assert.deepEqual([mismatch.daily.status,mismatch.daily.net,mismatch.rules[0].status],['unknown',null,'unknown']);
  assert.equal(mismatch.freshness.state.verified,false);
  assert.equal(mismatch.freshness.history,null);
  assert.equal((await daily('50000000')).rules[0].status,'active');
});

function dailyLookup(rows, latest, at) {
  const fetcher = async raw => {
    const dataList = new URL(raw).pathname.endsWith('/positions') ? [latest] : rows;
    return Response.json({count:dataList.length,dataList});
  };
  return createGuardService({fetcher,clock:() => at})('jupiter',{
    account,timeZone:'UTC',dailyLimit:'4',dailyBasis:'posted-cashflows',
  });
}
test('a reused Jupiter PDA must settle the earlier USD interval before the confirmed reopening', async () => {
  const rows = [trade(1,'Increase','100',null),trade(2,'Decrease','50','-10'),
    trade(3,'Increase','100',null),trade(7,'Decrease','100','-5')];
  let daily = await dailyLookup(rows,snapshot,now);
  assert.deepEqual([daily.daily.net,daily.rules[0].status],[null,'unknown']);
  rows[1] = {...rows[1],size:'100'};
  daily = await dailyLookup(rows,snapshot,now);
  assert.deepEqual([daily.daily.net,daily.rules[0].status],['-16.6','active']);
  // The same count and latest native snapshot can conceal a changed older
  // receipt. A later local day starts after the verified reopening.
  rows[1] = {...rows[1],size:'50',createdTime:epoch-86_400};
  rows[0] = {...rows[0],createdTime:epoch-86_401};
  rows[2] = {...rows[2],createdTime:epoch-13_600};
  daily = await dailyLookup(rows,{...snapshot,createdTime:rows[2].createdTime},now);
  assert.equal(daily.daily.net,null); // Earlier interval may extend into this local day.
  rows[2] = {...rows[2],createdTime:Math.floor(epoch/86_400)*86_400};
  daily = await dailyLookup(rows,{...snapshot,createdTime:rows[2].createdTime},now);
  assert.equal(daily.daily.net,null);
  rows[2] = {...rows[2],createdTime:epoch-86_300};
  daily = await dailyLookup(rows,{...snapshot,createdTime:rows[2].createdTime},now);
  assert.deepEqual([daily.daily.net,daily.rules[0].status],['-5.4','active']);
  assert.equal(daily.freshness.state.verified,true);
  assert.equal(daily.freshness.state.sourceAt,(epoch+7)*1000);
  assert.equal(daily.freshness.history.sourceAt,(epoch+7)*1000);
});

test('separate same-second Jupiter reductions reconcile USD for cash without ordering individual fills', async () => {
  const entry = trade(3,'Increase','100',null,{fee:'0',borrowFee:'0'});
  const first = trade(7,'Decrease','50','-3',{fee:'0',borrowFee:'0'});
  const second = {...first,txHash:'other'};
  for (const pair of [[first,second],[second,first]]) {
    const rows = [...pair,entry], daily = await dailyLookup(rows,snapshot,now);
    assert.deepEqual([daily.daily.net,daily.rules[0].status,daily.rules[0].time],['-6','active',(epoch+7)*1000]);
    assert.equal((await load(rows)).positions.length,0);
  }
  const uncertain = await dailyLookup([entry,{...first,pnl:'-5'},{...second,pnl:'5'}],snapshot,now);
  assert.deepEqual([uncertain.daily.net,uncertain.rules[0].status],['0','unknown']);
  const missing = await dailyLookup([entry,first,{...second,size:'49'}],snapshot,now);
  assert.deepEqual([missing.daily.net,missing.rules[0].status],[null,'unknown']);
});

test('cash-only Jupiter reconciliation permits same-second funding of a decrease and retains every feasible order', async () => {
  const row = (id,when,action,size,pnl,fee='0',extra={}) => trade(when,action,size,pnl,{txHash:id,fee,borrowFee:'0',...extra});
  const entry = row('open',3,'Increase','100',null);
  const add = row('add',5,'Increase','100',null);
  const reduce = row('reduce',5,'Decrease','150','-6');
  const close = row('close',7,'Decrease','50','0');

  for (const [rows,status,net,time] of [
    [[entry,add,reduce,close],'active','-6',5],
    [[entry,reduce,add,close],'active','-6',5],
    [[entry,{...add,fee:'4'},{...reduce,pnl:'10'},close],'active','6',5],
    [[entry,{...add,fee:'4'},{...reduce,pnl:'10',size:'50'},{...close,size:'150'}],'unknown','6'],
    [[entry,add,{...reduce,size:'250'},close],'unknown',null],
    [[entry,{...reduce,size:'100'},row('reopen',6,'Increase','50',null),close],'unknown',null],
  ]) {
    const result = await dailyLookup(rows,snapshot,now);
    assert.deepEqual([result.rules[0].status,result.daily.net],[status,net]);
    if (time) assert.equal(result.rules[0].time,(epoch+time)*1000);
  }
  assert.equal((await load([entry,reduce,add,close])).positions.length,0);
  for (const delta of ['10','-10']) {
    const collateral = row('cash',7,'Decrease','0',null,'5',{collateralUsdDelta:delta});
    const gain = row('gain',7,'Decrease','100','10');
    for (const rows of [[entry,gain,collateral],[entry,collateral,gain]]) {
      const result = await dailyLookup(rows,snapshot,now);
      assert.deepEqual([result.daily.net,result.rules[0].status,result.rules[0].time],['5','active',(epoch+7)*1000]);
    }
  }
});

test('independent Jupiter PDAs can interleave but receipts sharing a transaction are atomic', async () => {
  const make = (id,sec,action,size,pnl,fee='0')=>trade(sec,action,size,pnl,{txHash:id,fee,borrowFee:'0'});
  const a = [make('a-open',3,'Increase','100',null),make('add',5,'Increase','100',null,'4'),
    make('reduce',5,'Decrease','150','10'),make('a-end',7,'Decrease','50','0')];
  const b = [make('b-open',3,'Increase','10',null),make('b-gain',5,'Decrease','10','10')]
    .map(r=>({...r,positionPubkey:'second',side:'short'}));
  async function lookup(peer) {
    const positions = [snapshot,{...snapshot,positionPubkey:'second',side:'short',updatedTime:epoch+5}];
    const fetcher = async raw => {
      const dataList = new URL(raw).pathname.endsWith('/positions') ? positions : [...a,...peer];
      return Response.json({count:dataList.length,dataList});
    };
    return createGuardService({fetcher,clock:()=>now})('jupiter',{
      account,timeZone:'UTC',dailyLimit:'4',dailyBasis:'posted-cashflows'});
  }
  const independent = await lookup(b);
  assert.deepEqual([independent.daily.net,independent.rules[0].status],['16','unknown']);
  const shared = await lookup([b[0],{...b[1],txHash:'add'}]);
  assert.deepEqual([shared.daily.net,shared.rules[0].status],['16','inactive']);
});
