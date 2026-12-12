import test from 'node:test';
import assert from 'node:assert/strict';
import { keepBulkHistory, loadBulkHistory } from '../extension/bulk-history.js';
import { createGuardService } from '../extension/guard-evidence.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';

const account = '11111111111111111111111111111111';
const origin = 1796500000000000000n;
const nano = (slot) => String(origin + BigInt(slot) * 1000000000n);
const fills = [
  [1, true, '1.00000000001', '10'],
  [3, false, '2', '12'],
  [4, true, '1', '11'],
].map(([slot, isBuy, amount, price]) => ({
  slot,
  sequence: 1,
  timestamp: nano(slot),
  iso: false,
  symbol: 'SOL-USD',
  maker: null,
  taker: account,
  isBuy,
  amount,
  price,
  fee: '-0.02',
  orderIdTaker: 'order-' + slot,
}));
const closed = [
  [1, 3, '1', '10', '12', '2', '-0.031', '0.1'],
  [3, 4, '-1', '12', '11', '1', '-0.029', '0'],
].map(([start, end, quantity, entry, exit, realizedPnl, fees, funding]) => ({
  owner: account,
  iso: false,
  symbol: 'SOL-USD',
  openTime: nano(start),
  closeTime: nano(end),
  closeSlot: end,
  sequence: 1,
  totalVolume: '2',
  quantity,
  avgOpenPrice: entry,
  avgClosePrice: exit,
  realizedPnl,
  fees,
  funding,
}));
function fixture(positions, trades = fills) {
  return async (url, init) => {
    if (String(url).endsWith('/exchangeInfo'))
      return Response.json(['SOL-USD', 'HYPE-USD'].map(symbol => ({ symbol, sizeDecimals: 3, sizeIncrement: '0.001' })));
    const type = JSON.parse(init.body).type;
    const data = {
      positions,
      fills: trades,
      fundingHistory: [
        {
          owner: account,
          iso: false,
          symbol: 'SOL-USD',
          slot: 2,
          sequence: 1,
          timestamp: nano(2),
          payment: '0.10000000000000000001',
        },
      ],
    }[type];
    return Response.json({
      data,
      page: {
        startSlot: 0,
        endSlot: 10,
        asOfSlot: 10,
        coverage: 'unknown',
        nextCursor: null,
        hasMore: false,
      },
    });
  };
}
test('reversal assigns native fee and funding receipts once per closed position', async () => {
  const result = await loadBulkHistory(account, { fetcher: fixture(closed) });
  assert.equal(result.importedCount, 2);
  const positions = reconstructPositions(result.confirmedHistory).closed;
  assert.deepEqual(positions.map((p) => p.netExact).sort(), ['0.971', '2.069']);
  assert.equal(result.history.events[0].orderId, 'order-1');
  assert.equal(result.history.events[0].quantity, '1');
});
test('BULK nanoseconds survive a reversal at a candle cutoff', async () => {
  const time = String(BigInt(nano(3)) + 1n);
  const positions = [{ ...closed[0], closeTime: time }, { ...closed[1], openTime: time }];
  const trades = [fills[0], { ...fills[1], timestamp: time }, fills[2]];
  const { confirmedHistory } = await loadBulkHistory(account, { fetcher: fixture(positions, trades) });
  const [short, long] = reconstructPositions(confirmedHistory).closed;
  assert.equal(long.closedAfterMs, true);
  assert.equal(short.openedAfterMs, true);
  assert.equal(long.events.at(-1).subMs, '000001');
});

test('BULK matches openTime at each increase using remaining size and integer nanoseconds', async () => {
  // The first two entries average to 1s + 2⅔ns. After a reduction only
  // one of the three lots participates in the next weighted average.
  const trade = (slot, offset, isBuy, amount) => ({
    ...fills[0], slot, timestamp: String(BigInt(nano(1)) + BigInt(offset)), isBuy, amount,
  });
  const trades = [
    trade(1, 0, true, '1'), trade(2, 4, true, '2'), trade(3, 6, false, '2'),
    trade(4, 9, true, '1'), trade(5, 12, false, '2'),
  ];
  const position = {
    ...closed[0], openTime: String(BigInt(nano(1)) + 5n), closeTime: trades[4].timestamp,
    closeSlot: 5, quantity: '2', totalVolume: '8', avgClosePrice: '10',
    realizedPnl: '0', fees: '-0.1', funding: '0',
  };
  const empty = { state: { positions: [] } };
  const options = { trades, positions: [position], omitFunding: true, snapshots: [empty, empty] };
  const result = await reviewBulk(options);
  assert.equal(result.importedCount, 1);
  assert.equal(result.confirmedHistory.events[0].time, Number(BigInt(nano(1)) / 1000000n));
  assert.equal(result.confirmedHistory.events.at(-1).settlement.coverageLimited, undefined);
  assert.ok(result.checkpoint);
  for (const offset of [4n, 6n, 9n]) {
    const wrong = { ...position, openTime: String(BigInt(nano(1)) + offset) };
    assert.equal((await reviewBulk({ ...options, positions: [wrong] })).importedCount, 0);
  }
  const legacy = { ...position, openTime: trades[0].timestamp };
  assert.equal((await reviewBulk({ ...options, positions: [legacy] })).importedCount, 1);
});

test('unknown coverage permits verified weighted closes without certifying a complete history', async () => {
  const trades = [
    { ...fills[0], amount: '0.25' },
    { ...fills[0], slot: 2, timestamp: nano(2), amount: '0.75' },
    ...fills.slice(1),
  ];
  const positions = [
    { ...closed[0], openTime: String(BigInt(nano(1)) + 750000000n), funding: '0', fees: '-0.051' },
    closed[1],
  ];
  const empty = { state: { positions: [] } };
  const options = { trades, positions, omitFunding: true, snapshots: [empty, empty] };
  for (const stream of ['positions', 'fills', 'fundingHistory']) {
    const page = type => type === stream ? { coverage: 'unknown' } : {};
    const result = await reviewBulk({ ...options, page });
    assert.equal(result.importedCount, 2);
    assert.equal(result.checkpoint, undefined);
    assert.equal(result.checkedRange, undefined);
    const saved = parseHistory(result.confirmedHistory, { allowSettlements: true, stored: true });
    const replay = reconstructPositions(saved).closed;
    assert.deepEqual(replay.map(p => p.netExact), ['0.971', '1.949']);
    assert.ok(replay.every(p => p.events.at(-1).settlement.coverageLimited));
    assert.equal(replay[1].openedAt, Number(BigInt(nano(1)) / 1000000n));
    assert.equal(replay[0].openedAt, replay[1].closedAt);
    const changed = [{ ...positions[0], totalVolume: '2.1' }, closed[1]];
    assert.equal((await reviewBulk({ ...options, positions: changed, page })).importedCount, 0);
  }
});
test('unreconciled scopes cannot partially overwrite their previously imported fills', async () => {
  const mismatch = [{ ...closed[0], avgClosePrice: 9 }, closed[1]];
  const result = await loadBulkHistory(account, { fetcher: fixture(mismatch) });
  assert.equal(result.matched.length, 1);
  assert.equal(result.importedCount, 0);
  assert.deepEqual(result.confirmedHistory.events, []);
  await assert.rejects(
    loadBulkHistory(account, { fetcher: fixture(closed, [{ ...fills[0], taker: 'other' }]) }),
    /所有者/
  );
});

test('a matching exit cannot verify a different opening, and a bounded refresh preserves older round trips', async () => {
  const mismatch = await loadBulkHistory(account, { fetcher: fixture([{ ...closed[0], openTime: nano(0) }, closed[1]]) });
  assert.equal(mismatch.importedCount, 0);
  const { confirmedHistory } = await loadBulkHistory(account, { fetcher: fixture(closed) });
  const older = confirmedHistory.events.map((e) => ({ ...e, id: 'older-' + e.id, time: e.time - 86400000 }));
  const later = { ...older[0], id: 'later-open', time: older[0].time + 2 * 86400000 };
  const saved = { ...confirmedHistory, events: [...older, ...confirmedHistory.events, later] };
  assert.deepEqual(keepBulkHistory(saved, confirmedHistory), [...older, later]);
  const incomplete = { ...confirmedHistory, events: confirmedHistory.events.slice(2) };
  assert.throws(() => keepBulkHistory(saved, incomplete), /既存の建玉/);
});

const openFills = [
  ...fills,
  { ...fills[0], slot: 6, timestamp: nano(6), amount: '0.25', price: '12', orderIdTaker: 'split' },
  { ...fills[0], slot: 7, timestamp: nano(7), amount: '0.75', price: '14', orderIdTaker: 'split' },
];
const current = { symbol: 'SOL-USD', iso: false, size: '1', price: '13.5' };
const moment = Number(BigInt(nano(10)) / 1000000n);

async function reviewBulk({ trades = openFills, positions = closed, snapshots = [current, current],
  extraFunding = [], omitFunding = false, refresh, page = () => ({}), elapsed = 1000, includeOpen = true, now = moment, scan } = {}) {
  let reads = 0, start = true;
  const defaultFetch = fixture(positions, trades);
  const result = await loadBulkHistory(account, {
    includeOpen, scan, refresh,
    clock: () => {
      if (start) { start = false; return now; }
      return now + elapsed;
    },
    fetcher: async (url, init) => {
      if (!init.body) return defaultFetch(url, init);
      const { type, user, startSlot } = JSON.parse(init.body);
      assert.equal(user, account);
      if (type === 'fullAccount') {
        const snapshot = snapshots[reads++];
        if (snapshot instanceof Error) throw snapshot;
        return Response.json([{ fullAccount: { kind: 'MasterEOA', owner: account,
          positions: [snapshot], ...snapshot?.state } }]);
      }
      const result = await (await defaultFetch(url, init)).json();
      if (type === 'fundingHistory') result.data = [...omitFunding ? [] : result.data, ...extraFunding];
      if (startSlot != null) { result.data = result.data.filter(row => row.slot >= startSlot); result.page.startSlot = startSlot; }
      Object.assign(result.page, { coverage: 'complete' }, page(type));
      return Response.json(result);
    },
  });
  return { ...result, reads };
}

test('a resumed BULK scan measures the freshness of its new pair of account snapshots', async () => {
  const scan = {
    started: moment - 31000, resumed: true,
    async read(_stream, _cursor, fetchPage, inspect) {
      const page = await fetchPage();
      inspect(page);
      return page;
    },
  };
  const full = await reviewBulk(), resumed = await reviewBulk({ scan });
  assert.equal(resumed.importedOpenCount, 1);
  assert.deepEqual(resumed.confirmedHistory, full.confirmedHistory);
  assert.equal((await reviewBulk({ scan, elapsed: 31000 })).importedOpenCount, 0);
});

test('review imports split entries only after an independent flat boundary and stable master snapshots', async () => {
  const result = await reviewBulk();
  assert.equal(result.reads, 2);
  assert.equal(result.importedCount, 2);
  assert.equal(result.importedOpenCount, 1);
  assert.deepEqual(result.openReview, { snapshotsComplete: true, candidateCount: 1, heldSymbols: [] });
  const { open, closed } = reconstructPositions(result.confirmedHistory);
  assert.equal(closed.length, 2);
  assert.equal(open.length, 1);
  assert.equal(open[0].avgEntry, 13.5);
  assert.equal(open[0].quantity, 1);
  assert.deepEqual(open[0].events.map(e => e.orderId), ['split', 'split']);
  const short = await reviewBulk({
    trades: openFills.map((e) => e.slot < 6 ? e : { ...e, isBuy: false }),
    snapshots: Array(2).fill({ ...current, size: '-1' }),
  });
  assert.equal(reconstructPositions(short.confirmedHistory).open[0].side, 'short');
  const guard = await reviewBulk({ includeOpen: false });
  assert.equal(guard.reads, 0);
  assert.equal(guard.openReview, null);
  assert.equal(guard.confirmedHistory.events.length, 0);
});

test('funding without an opening fill holds only the affected market in a review', async () => {
  const hype = { ...current, symbol: 'HYPE-USD' };
  const snapshots = Array(2).fill({ state: { positions: [current, hype] } });
  const extraFunding = [{ owner: account, iso: false, symbol: hype.symbol, slot: 5, sequence: 1,
    timestamp: nano(5), payment: '-0.02' }];
  const result = await reviewBulk({ snapshots, extraFunding });
  assert.equal(result.importedCount, 2);
  assert.equal(result.importedOpenCount, 1);
  assert.deepEqual(result.openReview, { snapshotsComplete: true, candidateCount: 2, heldSymbols: ['HYPE-USD'] });
  assert.deepEqual(result.unassignedFundingSymbols, ['HYPE-USD']);
  const receipts = result.confirmedHistory.events.filter(e => e.allocation === 'account');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].symbol, hype.symbol);
  assert.equal(receipts[0].amount, '0.02');
  assert.ok(result.confirmedHistory.events.filter(e => !e.allocation).every(e => e.symbol === current.symbol));
  const gap = await reviewBulk({ extraFunding: [{ ...extraFunding[0], symbol: current.symbol }] });
  assert.equal(gap.importedCount, 0);
  assert.equal(gap.importedOpenCount, 0);
  assert.deepEqual(gap.openReview.heldSymbols, ['SOL-USD']);
  assert.deepEqual(gap.confirmedHistory.events.map(e => [e.type, e.allocation, e.amount]), [['funding', 'account', '0.02']]);
  await assert.rejects(reviewBulk({ extraFunding, includeOpen: false }), /費用を建玉に対応付けられません/);
});

test('open review counts each market from either snapshot or the ledger once, including missing fills', async () => {
  const hype = { ...current, symbol: 'HYPE-USD' };
  const both = { state: { positions: [current, hype] } };
  for (const snapshots of [[both, current], [current, both], [both, both]]) {
    const result = await reviewBulk({ snapshots });
    assert.equal(result.importedOpenCount, 1);
    assert.deepEqual(result.openReview, { snapshotsComplete: true, candidateCount: 2, heldSymbols: ['HYPE-USD'] });
    assert.deepEqual(reconstructPositions(result.confirmedHistory).open.map((p) => p.symbol), ['SOL-USD']);
  }
  const empty = { state: { positions: [] } };
  const unseen = await reviewBulk({ trades: fills, snapshots: [empty, hype] });
  assert.equal(unseen.reads, 2);
  assert.equal(unseen.importedCount, 2);
  assert.equal(unseen.importedOpenCount, 0);
  assert.deepEqual(unseen.openReview, { snapshotsComplete: true, candidateCount: 1, heldSymbols: ['HYPE-USD'] });
  const onlyHistory = await reviewBulk({ snapshots: [empty, empty] });
  assert.equal(onlyHistory.importedOpenCount, 0);
  assert.deepEqual(onlyHistory.openReview, { snapshotsComplete: true, candidateCount: 1, heldSymbols: ['SOL-USD'] });
});

function liquidationFixture(short = false) {
  const sign = short ? -1 : 1;
  const fill = (slot, isBuy, amount) => ({
    ...fills[0], slot, timestamp: nano(slot), isBuy, amount, orderIdTaker: 'id-' + slot,
    reasonCode: 0, takerFee: '-0.02',
  });
  const payment = (slot, size) => ({
    owner: account, iso: false, symbol: 'SOL-USD', slot, sequence: 1, timestamp: nano(slot),
    size: String(size * sign), payment: '-0.01',
  });
  const empty = { state: { positions: [] } };
  return {
    trades: [fill(1, !short, '3'),
      { ...fill(3, short, '1.0004'), reasonCode: 1, reason: 'liquidation' }, fill(5, short, '2')],
    positions: [{ ...closed[0], closeTime: nano(5), closeSlot: 5, quantity: String(2 * sign), totalVolume: '6',
      avgClosePrice: '10', realizedPnl: '0', fees: '-0.06', funding: '-0.02' }],
    extraFunding: [payment(2, 3), payment(4, 2)], omitFunding: true, snapshots: [empty, empty],
  };
}

test('a single partial liquidation can use independently verified funding balances in a closed journal only', async () => {
  for (const short of [false, true]) {
    const options = liquidationFixture(short);
    const r = await reviewBulk(options);
    assert.equal(r.importedCount, 1);
    assert.deepEqual(r.offGridSymbols, []);
    assert.equal(r.checkpoint, undefined);
    assert.equal(r.checkedRange, undefined);
    assert.deepEqual([...r.orderFills.values()], [false, false, false]);
    const saved = parseHistory(r.confirmedHistory, { allowSettlements: true, stored: true });
    const reduction = saved.events[2];
    assert.equal(reduction.quantity, '1');
    assert.deepEqual(reduction.liquidation, { reported: '1.0004', before: short ? '-3' : '3', after: short ? '-2' : '2' });
    assert.equal(reconstructPositions(saved).closed[0].netExact, '-0.08');
    assert.equal(parseHistory(r.confirmedHistory).events[2].liquidation, undefined);
    assert.equal((await reviewBulk({ ...options, includeOpen: false })).importedCount, 0);
    const unknown = await reviewBulk({ ...options, page: () => ({ coverage: 'unknown' }) });
    assert.equal(unknown.importedCount, 1);
    assert.equal(unknown.confirmedHistory.events.at(-1).settlement.coverageLimited, true);
  }
});

test('incomplete or conflicting evidence keeps an off-grid liquidation and its raw quantity unresolved', async () => {
  const options = liquidationFixture();
  const { trades: [entry, reduction, close], positions: [settlement], extraFunding: [before, after] } = options;
  const cases = [
    { extraFunding: [before] }, { extraFunding: [after] },
    { extraFunding: [{ ...before, size: '2.999' }, after] },
    { extraFunding: [before, { ...after, size: '2.0000000000000000000000000000001' }] },
    { extraFunding: [before, { ...after, size: '-2' }] },
    { extraFunding: [before, { ...after, slot: reduction.slot }] },
    { extraFunding: [before, { ...after, timestamp: reduction.timestamp }] },
    { trades: [entry, reduction, { ...close, slot: 3, sequence: 2, timestamp: nano(3) }] },
    { trades: [entry, reduction], positions: [] },
    ...[{ reasonCode: 0 }, { reason: 'normal' }, { maker: account }, { isBuy: true },
      { takerFee: '-0.03' }, { amount: '1.0005' }, { amount: '0.9999' }, { amount: '1.0004000000000000001' }].map(change =>
      ({ trades: [entry, { ...reduction, ...change }, close] })),
    ...[{ totalVolume: '6.0000000001' }, { avgClosePrice: '10.01' }, { fees: '-0.07' },
      { funding: '0' }, { realizedPnl: '1' }].map(change => ({ positions: [{ ...settlement, ...change }] })),
  ];
  for (const changes of cases) {
    const r = await reviewBulk({ ...options, ...changes });
    assert.equal(r.importedCount, 0, JSON.stringify(changes));
    assert.deepEqual(r.confirmedHistory.events, []);
    assert.deepEqual(r.offGridSymbols, ['SOL-USD']);
    assert.equal(r.gaps[0].fragments.find(e => e.id === '3:1').quantity, changes.trades?.[1].amount ?? reduction.amount);
  }
});

test('rounding materially off-grid fills must not manufacture a matching open balance', async () => {
  const trades = openFills.map(e => e.slot === 6 ? { ...e, amount: '0.2504' } : e);
  const mismatch = await reviewBulk({ trades });
  assert.equal(mismatch.importedOpenCount, 0);
  assert.deepEqual(mismatch.openReview.heldSymbols, ['SOL-USD']);
  assert.deepEqual(mismatch.confirmedHistory.events, []);
  const noise = await reviewBulk({
    trades: openFills.map(e => e.slot === 6 ? { ...e, amount: '0.25000000001' } : e),
  });
  assert.equal(noise.importedOpenCount, 1);
});

test('a rounded prior close cannot certify a flat boundary or replace saved history', async () => {
  const saved = (await reviewBulk()).confirmedHistory;
  for (const slot of [1, 3, 4]) {
    const trades = openFills.map(e => e.slot === slot ? { ...e, amount: slot === 3 ? '2.0004' : '1.0004' } : e);
    const result = await reviewBulk({ trades });
    assert.equal(result.importedCount, 0);
    assert.equal(result.importedOpenCount, 0);
    assert.deepEqual(result.openReview.heldSymbols, ['SOL-USD']);
    assert.deepEqual(keepBulkHistory(saved, result.confirmedHistory), saved.events);
  }
});

test('off-grid and sub-lot fills quarantine only their own market, even below ledger precision', async () => {
  const hype = { ...current, symbol: 'HYPE-USD' };
  const snapshots = Array(2).fill({ state: { positions: [current, hype] } });
  for (const amount of ['1.0004', '0.0004', '0.0000000000000000001', '1e-31']) {
    const trades = [...openFills, { ...fills[0], symbol: hype.symbol, amount }];
    const result = await reviewBulk({ trades, snapshots });
    assert.equal(result.importedCount, 2);
    assert.equal(result.importedOpenCount, 1);
    assert.deepEqual(result.openReview.heldSymbols, ['HYPE-USD']);
    assert.ok(result.confirmedHistory.events.every(e => e.symbol === current.symbol));
    assert.deepEqual(result.offGridSymbols, ['HYPE-USD']);
    assert.equal(result.sourceEventCount, result.confirmedHistory.events.length + 1);
    assert.ok(result.history.events.every(e => e.symbol === current.symbol));
  }
});

test('a sub-lot fill in an isolated account does not exclude the same master market', async () => {
  const trades = [...openFills, { ...fills[0], iso: true,
    isoPubkey: 'So11111111111111111111111111111111111111112', amount: '0.0004' }];
  const result = await reviewBulk({ trades });
  assert.deepEqual(result.offGridSymbols, ['SOL-USD']);
  assert.equal(result.importedCount, 2);
  assert.equal(result.importedOpenCount, 1);
  assert.ok(result.confirmedHistory.events.every(e => e.subaccount == null));
});

test('the cooldown ignores an off-grid loss, stays uncertain on gaps and still sees other verified losses', async () => {
  const loss = { ...closed[1], realizedPnl: '-5' };
  const other = row => ({ ...row, symbol: 'HYPE-USD' });
  async function status(positions, trades) {
    const source = fixture(positions, trades);
    const guard = createGuardService({
      clock: () => moment, readPosition: async () => '0',
      fetcher: async (url, init) => {
        const body = await (await source(url, init)).json();
        if (body.page) body.page.coverage = 'complete';
        return Response.json(body);
      },
    });
    const result = await guard('bulk', { account, timeZone: 'UTC', lossThreshold: '1', cooldownMs: 60000 });
    return result.rules[0].status;
  }
  const losses = [closed[0], loss];
  const adjusted = amount => fills.map(e => e.slot === 4 ? { ...e, amount } : e);
  assert.equal(await status(losses, adjusted('1.00000000001')), 'active');
  assert.equal(await status(losses, adjusted('1.0004')), 'unknown');
  assert.equal(await status(losses, adjusted('0.0004')), 'unknown');
  assert.equal(await status([...losses, ...losses.map(other)], [...adjusted('1.0004'), ...fills.map(other)]), 'active');
  assert.equal(await status(closed, fills), 'inactive');
  assert.equal(await status(closed, [...fills, { ...other(fills[0]), amount: '0.0004' }]), 'unknown');
});

test('a failed snapshot leaves the open total unknown even when fills show no open position', async () => {
  const failure = new Error('unavailable');
  const empty = { state: { positions: [] } };
  for (const snapshots of [[empty, failure], [failure, empty], [failure, failure]]) {
    const result = await reviewBulk({ trades: fills, snapshots });
    assert.equal(result.importedCount, 2);
    assert.deepEqual(result.openReview, { snapshotsComplete: false, candidateCount: 0, heldSymbols: [] });
  }
  const partial = await reviewBulk({ snapshots: [failure, current] });
  assert.equal(partial.importedOpenCount, 0);
  assert.deepEqual(partial.openReview, { snapshotsComplete: false, candidateCount: 1, heldSymbols: ['SOL-USD'] });
});

test('changed or missing current position, history gaps and unverified openings hold the entire lane', async () => {
  const different = [
    null, new Error('unavailable'), { size: '2' }, { size: '-1' }, { price: '13.45' }, { iso: true },
    { state: { owner: 'other' } }, { state: { kind: 'SubAccount' } }, { state: { positions: [current, current] } },
  ];
  for (const options of [
    ...different.map((p) => ({ snapshots: [current, p instanceof Error || !p ? p : { ...current, ...p }] })),
    { snapshots: [{ ...current, price: '13.5000001' }, current] },
    { snapshots: [null, current] },
    { trades: fills },
    { positions: [], trades: [fills[0]], snapshots: Array(2).fill({ ...current, price: '10' }) },
    { elapsed: 30001 },
    { now: Number(BigInt(nano(6)) / 1000000n) },
    { positions: [{ ...closed[0], avgOpenPrice: '999' }, closed[1]] },
    { page: (type) => type === 'fundingHistory' ? { coverage: 'unknown' } : {} },
    { page: (type) => type === 'fills' ? { startSlot: 1 } : {} },
    { page: () => ({ endSlot: 9 }) },
    { trades: openFills.map(e => e.slot === 6 ? { ...e, timestamp: nano(4) } : e) },
    { trades: [...openFills, { ...fills[1], slot: 8, timestamp: nano(8), amount: '0.5' }],
      snapshots: Array(2).fill({ ...current, size: '0.5', price: '12' }) },
  ]) {
    const result = await reviewBulk(options);
    assert.equal(result.importedOpenCount, 0, JSON.stringify(options));
    assert.deepEqual(result.confirmedHistory.events, [], JSON.stringify(options));
  }
});

test('an older open snapshot cannot absorb a newer saved round trip or erase a later close', async () => {
  const { confirmedHistory } = await reviewBulk();
  const tail = confirmedHistory.events.at(-1);
  for (const later of [
    [{ ...tail, id: '8:0', side: 'sell', quantity: '1', time: tail.time + 1 }],
    [{ ...tail, id: '9:0', side: 'buy', quantity: '1', time: tail.time + 2 },
      { ...tail, id: '10:0', side: 'sell', quantity: '1', time: tail.time + 3 }],
  ]) {
    const saved = { ...confirmedHistory, events: later.length === 1 ? [...confirmedHistory.events, ...later] : later };
    assert.throws(() => keepBulkHistory(saved, confirmedHistory), /既存の建玉/);
  }
  assert.deepEqual(keepBulkHistory(confirmedHistory, confirmedHistory), []);
});

test('a verified first opening can partially close, increase and settle on an idempotent delta', async () => {
  const trades = [[1,true,'2','10'], [3,false,'1','12'], [4,true,'1','16']].map(([slot,isBuy,amount,price]) =>
    ({ ...fills[0], slot, timestamp:nano(slot), isBuy, amount, price, orderIdTaker:slot === 1 ? 'partially-filled-then-cancelled' : 'ord' + slot }));
  const openFunding = [{ owner:account, symbol:current.symbol, iso:false, slot:5, sequence:1, timestamp:nano(5), size:'2', payment:'-0.1' }];
  const balance = { ...current, size:'2', price:'13', funding:'-0.1', fees:'-0.06', realizedPnl:'2' };
  const options = { trades, positions:[], omitFunding:true, extraFunding:openFunding, snapshots:[balance,balance] };
  const initial = await reviewBulk(options);
  assert.equal(initial.importedOpenCount, 1);
  const pos = reconstructPositions(initial.confirmedHistory).open[0];
  assert.deepEqual(pos.events.map(row => row.action), ['新規','部分決済','増玉','資金調達']);
  assert.equal(pos.quantityExact, '2');
  assert.equal(initial.checkpoint.count, 4);
  const bad = await reviewBulk({ ...options, snapshots:[{...balance,price:'12'}, {...balance,price:'12'}] });
  assert.equal(bad.importedOpenCount, 0);
  assert.equal(bad.gaps[0].reason, 'balance');
  assert.equal(bad.gaps[0].fragments.length, 4);
  for (const wrong of [{ ...openFunding[0], size:'1' },{ ...openFunding[0], payment:'0.1' }]) {
    assert.equal((await reviewBulk({ ...options, extraFunding:[wrong] })).gaps[0].reason, 'funding');
  }
  const bounded = await reviewBulk({ ...options, page:() => ({startSlot:1}) });
  assert.equal(bounded.importedOpenCount, 0);
  assert.equal(bounded.gaps[0].reason, 'start');
  const nextTrades = [...trades,{...trades[1],slot:11,timestamp:nano(11),amount:'2',price:'15'}];
  const native = [{ ...closed[0], openTime:nano(1), closeTime:nano(11), closeSlot:11,
    totalVolume:'6', quantity:'2', avgOpenPrice:'12', avgClosePrice:'14', realizedPnl:'6', fees:'-0.08', funding:'-0.1' }];
  const { prepareSync } = await import('../extension/history-sync.js');
  const next = await reviewBulk({ ...options, trades:nextTrades, positions:native, now:moment+5000, snapshots:Array(2).fill({state:{positions:[]}}),
    refresh:await prepareSync({ ...initial.confirmedHistory, syncPoints:[initial.checkpoint] },'bulk',account),
    page:() => ({endSlot:12,asOfSlot:12}) });
  assert.equal(next.importedCount, 1);
  assert.equal(next.importedOpenCount, 0);
  assert.equal(next.confirmedHistory.events.length, 5);
  assert.equal(reconstructPositions(next.confirmedHistory).closed[0].netExact, '5.82');
  assert.deepEqual(keepBulkHistory(initial.confirmedHistory,next.confirmedHistory), []);
});

test('unscoped BULK fragments hold their market while other verified records import', async () => {
  const ambiguous = { ...fills[0], symbol:'HYPE-USD', iso:undefined };
  const result = await reviewBulk({ trades:[...openFills,ambiguous] });
  assert.equal(result.importedCount, 2);
  assert.equal(result.importedOpenCount, 1);
  assert.deepEqual(result.gaps.map(g => [g.symbol,g.subaccount,g.reason,g.fragments.length]), [['HYPE-USD','?','scope',1]]);
  assert.ok(result.confirmedHistory.events.every(e => e.symbol === current.symbol));
});

test('a malformed BTC receipt holds only its market, and conflicting side fees hold the affected fill', async () => {
  const trade={...fills[0],amount:'1',price:'10'};
  const sol={...current,size:'1',price:'10'};
  const btc={...sol,symbol:'BTC-USD',fees:'unverified'};
  const options={trades:[trade],positions:[],omitFunding:true,snapshots:Array(2).fill({state:{positions:[sol,btc]}})};
  const complete = await reviewBulk(options);
  assert.equal(complete.importedOpenCount,1);
  assert.ok(complete.gaps.some(g=>g.symbol==='BTC-USD' && g.reason==='receipts'));
  const unknown = await reviewBulk({...options,trades:[{...trade,takerFee:'-1.75'}]});
  assert.equal(unknown.importedOpenCount,0);
  assert.ok(unknown.gaps.some(g=>g.symbol==='SOL-USD' && g.reason==='receipts'));
});

test('an unknown subaccount fragment resolves only with a unique matching receipt',async()=>{
  const {updateBulkGaps}=await import('../extension/bulk-gaps.js');
  const trade={...fills[0],amount:'1.00000',price:'10.00'}, sol={...current,size:'1',price:'10'};
  const options={positions:[],omitFunding:true,snapshots:[sol,sol]};
  const first=await reviewBulk({...options,trades:[{...trade,iso:undefined}]});
  const second=await reviewBulk({...options,trades:[trade]});
  const verified=second.confirmedHistory.events;
  assert.ok(first.gaps.some(g=>g.subaccount==='?'));
  assert.deepEqual(updateBulkGaps(first.gaps,account,[],verified).filter(g=>g.subaccount==='?'),[]);
  for (const records of [[{...verified[0],quantity:'3'}],[...verified,{...verified[0],subaccount:'another'}]])
    assert.ok(updateBulkGaps(first.gaps,account,[],records).some(g=>g.subaccount==='?'));
});
