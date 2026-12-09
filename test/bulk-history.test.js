import test from 'node:test';
import assert from 'node:assert/strict';
import { keepBulkHistory, loadBulkHistory } from '../extension/bulk-history.js';
import { reconstructPositions } from '../extension/review.js';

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
      return Response.json([{ symbol: 'SOL-USD', sizeDecimals: 3, sizeIncrement: '0.001' }]);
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
