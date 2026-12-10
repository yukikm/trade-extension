import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBulkHistory } from '../extension/bulk-history.js';
import { loadPacificaHistory } from '../extension/account.js';
import { checkFullHistory, createSyncPoint, prepareSync, nextSyncPoints, syncPoint } from '../extension/history-sync.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';

const owner = '11111111111111111111111111111111';
const other = 'So11111111111111111111111111111111111111112';
const base = Date.UTC(2026, 11, 1);
const nano = slot => String(BigInt(base + slot * 1000) * 1000000n + 1n);
const symbol = 'SOL-USD';
const fills = [1, 3, 5, 7].map((slot, i) => ({
  symbol, slot, sequence: 2, iso: false, timestamp: nano(slot), taker: owner,
  reasonCode: i ? 0 : 1, amount: '1', price: i % 2 ? '16' : '11', fee: '-0.02',
  isBuy: i % 2 === 0, orderIdTaker: 'order-' + slot,
}));
const trades = [3, 7].map(closeSlot => ({
  owner, symbol, closeSlot, iso: false, sequence: 2, openTime: nano(closeSlot - 2), closeTime: nano(closeSlot),
  totalVolume: '2', quantity: '1', avgOpenPrice: '11', avgClosePrice: '16',
  realizedPnl: '5', fees: '-0.04', funding: '-0.1',
}));
const payments = [2, 6].map(slot => ({
  owner, iso: false, symbol, slot, sequence: 1, timestamp: nano(slot), payment: '-0.1',
}));

function bulk({ end = 8, change = () => {}, calls = [], partial = false } = {}) {
  return async (url, init) => {
    if (!init.body) return Response.json([{ symbol, sizeDecimals: 3, sizeIncrement: '0.001' }]);
    const body = JSON.parse(init.body);
    calls.push(body);
    assert.equal(body.user, owner);
    const { type, cursor, startSlot } = body;
    if (type === 'fullAccount') return Response.json([{ fullAccount: { kind: 'MasterEOA', owner, positions: [] } }]);
    const start = cursor ? Number(cursor) : startSlot ?? 0;
    const records = { fills, fundingHistory: payments, positions: trades }[type];
    const data = records.filter(row => {
      const slot = row.closeSlot ?? row.slot;
      return slot >= start && slot <= end;
    });
    const split = startSlot != null && type === 'fills' && data.length > 1;
    const result = structuredClone({
      data: split ? data.slice(0, 1) : cursor ? data.slice(1) : data,
      page: { startSlot: start, endSlot: end, asOfSlot: end, coverage: 'complete',
        hasMore: split, nextCursor: split ? String(start) : null },
    });
    change(result, body);
    return Response.json(result, {status: partial && type === 'fills' ? 206 : 200});
  };
}
const readBulk = (options, refresh) => loadBulkHistory(owner, { fetcher: bulk(options), includeOpen: true, refresh });
const source = (events, point) => ({ events, revision: 'v1', syncPoints: [point] });
async function bulkRefresh() {
  const r = await readBulk({ end: 4 });
  const events = r.confirmedHistory.events;
  assert.equal(r.checkpoint.count, 3);
  const refresh = await prepareSync(source(events, r.checkpoint), 'bulk', owner);
  assert.equal(refresh.boundary, 3);
  return refresh;
}

test('BULK verifies overlapping slot pages, preserves nanoseconds, funding and order exclusions', async () => {
  const refresh = await bulkRefresh(), calls = [];
  const result = await readBulk({ calls }, refresh);
  assert.equal(calls.find(c => c.type === 'fills').startSlot, 3);
  assert.equal(calls.find(c => c.type === 'fundingHistory').startSlot, 3);
  assert.equal(calls.find(c => c.type === 'positions').startSlot, undefined);
  assert.equal(calls.find(c => c.cursor).startSlot, undefined);
  assert.equal(result.checkpoint.from, 3);
  assert.equal(result.checkpoint.through, 8);
  assert.equal(result.orderFills.get('order-1'), false);
  assert.equal(result.orderFills.get('order-5'), true);
  const corrupt = source(result.confirmedHistory.events, { ...result.checkpoint, blocked: [] });
  await assert.rejects(prepareSync(corrupt, 'bulk', owner));
  assert.equal(result.confirmedHistory.events[0].subMs, '000001');
  const full = await readBulk();
  assert.deepEqual(result.confirmedHistory, full.confirmedHistory);
  const file = source(result.confirmedHistory.events, result.checkpoint);
  const again = await readBulk({}, await prepareSync(file, 'bulk', owner));
  assert.deepEqual(again.confirmedHistory, full.confirmedHistory);
  assert.deepEqual(reconstructPositions(again.confirmedHistory).closed.map(p => p.netExact), ['4.86','4.86']);
});

test('BULK refuses missing or revised rows, partial ranges, stale slots, ownership changes and bad cursors', async () => {
  const refresh = await bulkRefresh();
  for (const change of [
    ({page}) => { page.coverage = 'partial'; },
    ({page}) => { page.asOfSlot++; },
    ({page}) => { page.startSlot = 0; },
    ({page}) => { page.startSlot++; },
    ({data}, b) => { if (b.type === 'positions') data[0].fees = '-0.09'; },
    ({data}, b) => { if (b.type === 'fills' && !b.cursor) data[0].fee = '-0.1'; },
    ({data}, b) => { if (b.type === 'fills' && !b.cursor) data.splice(0); },
    ({data}, b) => { if (b.type === 'fills' && b.cursor) data.at(-1).taker = other; },
    ({page}, b) => { if (b.cursor) { page.hasMore = true; page.nextCursor = b.cursor; } },
  ]) await assert.rejects(readBulk({ change }, refresh));
  await assert.rejects(readBulk({ end: 3 }, refresh));
  await assert.rejects(readBulk({ partial: true }, refresh));
  const partial = await readBulk({ partial: true });
  assert.equal(partial.checkpoint, undefined);
  assert.equal(partial.importedCount, 0);
  assert.equal(partial.importedOpenCount, 0);
  assert.deepEqual(partial.confirmedHistory.events, []);
  assert.equal(partial.orderFills.size, 0);
  await assert.rejects(loadBulkHistory(owner, { fetcher: bulk({ partial: true }), dailyStart: base }));
  await assert.rejects(loadBulkHistory(other, { refresh, includeOpen: true, fetcher: bulk() }));
  await assert.rejects(loadBulkHistory(owner, { refresh, dailyStart: base, fetcher: bulk() }));
});

function pacifica({ end = 6, calls = [], change = () => {} } = {}) {
  return async url => {
    calls.push(url);
    const path = url.pathname;
    let data = [];
    if (path.endsWith('/info')) data = [{ symbol: 'SOL', instrument_type: 'perpetual' }];
    if (path.endsWith('/trades/history')) {
      const start = Number(url.searchParams.get('start_time'));
      data = [1, 3, 4, 6].map((id, i) => ({
        symbol: 'SOL', history_id: id, order_id: id, side: i % 2 ? 'close_long' : 'open_long',
        created_at: base + id, price: i % 2 ? '12' : '10', amount: '1', fee: '0.01',
      })).filter(e => e.created_at >= start && e.history_id <= end);
    }
    if (path.endsWith('/funding/history')) data = [2, 5].filter(id => id <= end).map(id => ({
      symbol: 'SOL', history_id: id, side: 'bid', amount: '1', payout: '-0.50', created_at: base + id,
    }));
    change(data, path);
    return Response.json({ data, success: true, has_more: false });
  };
}
async function pacificaFile() {
  const result = await loadPacificaHistory(owner, { fetcher: pacifica({ end: 3 }) });
  const { events } = parseHistory(result);
  return source(events, await createSyncPoint('pacifica', owner, events));
}
test('Pacifica requests a trade overlap and all funding, then checks current balances again', async () => {
  const file = await pacificaFile();
  const refresh = await prepareSync(file, 'pacifica', owner), calls = [];
  const updated = await loadPacificaHistory(owner, { fetcher: pacifica({ calls }), refresh });
  const full = await loadPacificaHistory(owner, { fetcher: pacifica() });
  assert.deepEqual(parseHistory(updated), parseHistory(full));
  assert.equal(calls.find(u => u.pathname.endsWith('/trades/history')).searchParams.get('start_time'), String(base + 3));
  assert.equal(calls.find(u => u.pathname.endsWith('/funding/history')).searchParams.has('start_time'), false);
  assert.equal(calls.filter(u => u.pathname.endsWith('/positions')).length, 2);
  for (const change of [
    (rows, path) => { if (path.endsWith('/trades/history')) rows[0].fee = '0.11'; },
    (rows, path) => { if (path.endsWith('/funding/history')) rows.shift(); },
    (rows, path) => { if (path.endsWith('/trades/history')) rows[0].history_id = 1000; },
  ]) await assert.rejects(loadPacificaHistory(owner, { fetcher: pacifica({ change }), refresh }));
  await assert.rejects(loadPacificaHistory(owner, { fetcher: pacifica(), withRiskEvidence: true, refresh }));
});

test('Checkpoints cannot be reused after JSON replacement, on a different account, or after a modified prefix', async () => {
  const file = await pacificaFile();
  const point = syncPoint(file, 'pacifica', owner);
  assert.ok(point);
  assert.equal(syncPoint(file, 'pacifica', other), null);
  assert.equal(syncPoint(file, 'bulk', owner), null);
  assert.deepEqual(nextSyncPoints(file, file, file), []);
  const truncated = { events: file.events.filter(e => e.type === 'fill') };
  assert.throws(() => nextSyncPoints(file, truncated, truncated, { ...point, count: 2 }));
  assert.deepEqual(nextSyncPoints(file, file, { events: [{ venue: 'bulk', account: owner }] }), [point]);
  assert.deepEqual(nextSyncPoints(file, { events: [...file.events, file.events[0]] }, file, point), []);
  file.events[0].fee = '3';
  await assert.rejects(prepareSync(file, 'pacifica', owner));
  await assert.rejects(prepareSync({ ...file, syncPoints: [] }, 'pacifica', owner));
});

test('a fresh Pacifica scan records corrections against the exact range previously checked by a delta', async () => {
  const file = await pacificaFile();
  const previous = { ...syncPoint(file, 'pacifica', owner), mode: 'update' };
  const events = file.events.map(e => e.type === 'fill' ? { ...e, fee: '0.123' } : e);
  events.push({ ...events.find(e => e.type === 'funding'), id: '3827', time: previous.from });
  const point = await createSyncPoint('pacifica', owner, events);
  const [next] = nextSyncPoints({ ...file, syncPoints: [previous] }, {events}, {events}, point, 'full');
  assert.equal(next.reconciliation.previousMode, 'update');
  assert.equal(next.reconciliation.previousCheckedAt, previous.checkedAt);
  assert.equal(next.reconciliation.corrected, events.filter(e => e.type === 'fill').length);
  assert.equal(next.reconciliation.late, 1);
});

test('full verification detects empty and partial Pacifica responses with a durable mismatch range', async () => {
  const file = await pacificaFile(), source = { venue: 'pacifica', account: owner };
  for (const incoming of [[], file.events.slice(1)]) {
    const missing = file.events.slice(0, file.events.length - incoming.length);
    assert.throws(() => checkFullHistory(file.events, incoming, source), error => {
      assert.deepEqual(error.reconciliation, { count: missing.length, oldest: missing[0].time, newest: missing.at(-1).time });
      return true;
    });
  }
  checkFullHistory(file.events.map(e => ({ ...e, importSource: 'file' })), [], source);
  const previous = { ...syncPoint(file, 'pacifica', owner), from: file.events.at(-1).time, mode: 'update' };
  const events = [...file.events, { ...file.events.find(e => e.type === 'funding'), id: '1234', time: previous.from - 100 }];
  const point = await createSyncPoint('pacifica', owner, events);
  const [updated] = nextSyncPoints({ ...file, syncPoints: [previous] }, { events }, { events }, point, 'full');
  assert.equal(updated.reconciliation.late, 1);
});

test('BULK distinguishes a newly covered prefix from late records in cumulative verified slots', async () => {
  const fee = slot => ({ venue: 'bulk', account: owner, symbol: 'SOL', id: slot + ':1', type: 'funding',
    amount: '0.1', time: base + slot });
  const originalEvents = [fee(110), fee(190)];
  const first = await createSyncPoint('bulk', owner, originalEvents, { from: 100, through: 200 });
  const delta = await createSyncPoint('bulk', owner, originalEvents, { from: 180, through: 220, previous: first });
  assert.equal(delta.verifiedFrom, 100);
  const events = [fee(50), ...originalEvents, fee(130), fee(221)];
  const full = await createSyncPoint('bulk', owner, events, { from: 0, through: 250, previous: delta });
  const [result] = nextSyncPoints(source(originalEvents, delta), { events }, { events }, full, 'full');
  assert.equal(result.reconciliation.late, 1);
  const [withoutLegacyPrefix] = nextSyncPoints(source(originalEvents, { ...delta, verifiedFrom: undefined }),
    { events }, { events }, full, 'full');
  assert.equal(withoutLegacyPrefix.reconciliation.late, 0);
  const separate = await createSyncPoint('bulk', owner, originalEvents, { from: 300, through: 310, previous: delta });
  assert.equal(separate.verifiedFrom, undefined);
});
