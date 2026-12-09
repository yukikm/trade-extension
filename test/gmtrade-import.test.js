import test from 'node:test';
import assert from 'node:assert/strict';
import { gmtradeImport, gmtradeOwnerPage, gmtradePositions, gmtradeReviewDetails, renderGmtrade } from '../extension/gmtrade.js';
import { summarizeTrades } from '../extension/similar-trades.js';
import { mergeNativePositions, checkedNativePositions } from '../extension/native-history.js';
import { reviewPositions } from '../extension/review-history.js';

const account = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const store = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';
const market = '6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc';
const position = '11111111111111111111111111111111';
const unit = 10n ** 20n;
function record(slot, id, before, after, price, pnl = 0n) {
  return {
    user: account, store, marketToken: market, position, order: account,
    id: String(slot).padStart(12, '0') + '-Abcde-000001-000000-000001',
    slot: String(slot), ts: new Date(Date.UTC(2026, 11, 1) + slot * 1000).toISOString(),
    flags: after > before ? '5' : '1', tradeId: String(id),
    beforeTradeId: String(id - 1), afterTradeId: String(id),
    beforeSizeInTokens: String(before * 1e9), afterSizeInTokens: String(after * 1e9),
    beforeSizeInUsd: String(BigInt(before) * 100n * unit), afterSizeInUsd: String(BigInt(after) * 100n * unit),
    executionPrice: String(price * 1e11), pnlPnl: String(pnl), pnlUncappedPnl: String(pnl),
    priceImpactValue: '0', priceImpactDiff: '0', pricesLongMin: '10800000000000', pricesShortMin: '100000000000000',
    feesOrderFeeForReceiverAmount: '100', feesOrderFeeForPoolAmount: '250', feesLiquidationFeeAmount: '50',
    feesLiquidationFeeForReceiverAmount: '10', feesTotalBorrowingFeeAmount: '400', feesBorrowingFeeForReceiverAmount: '100',
    feesFundingFeeAmount: '200', feesClaimableFundingFeeLongTokenAmount: '7', feesClaimableFundingFeeShortTokenAmount: '3',
  };
}

const rows = [record(1, 1, 0, 2, 100), record(2, 2, 2, 3, 106), record(3, 3, 3, 3, 0),
  record(4, 4, 3, 1, 105, 6n * unit), record(5, 5, 1, 0, 108, -unit - 1n)];
const payload = records => Response.json({ data: { tradeEvents: [...records].reverse() } });
const events = async records => (await gmtradeOwnerPage(account, { fetcher: async () => payload(records) })).events;

test('GMTrade imports complete closes with exact event P&L, separate estimates and no settled net', async () => {
  const result = gmtradeImport(gmtradePositions(await events(rows)));
  assert.equal(result.excluded, 0);
  const [p] = result.positions;
  assert.equal(p.account, account);
  assert.equal(p.historySource, 'indexer');
  assert.equal(p.symbol, 'SOL');
  assert.equal(p.entryQty, 3);
  assert.equal(p.avgEntry, 102);
  assert.equal(p.avgExit, 106);
  assert.equal(p.grossExact, '4.99999999999999999999');
  assert.equal(p.feeEstimates.order, '0.00175');
  assert.equal(p.afterCosts, '4.99499999999999999999');
  assert.equal(p.feeEstimates.claimShort, '0.000015');
  assert.equal(p.net, null);
  assert.equal(p.netExact, null);
  assert.equal(p.costExact, null);
  assert.equal(summarizeTrades([p]).count, 0);
  assert.deepEqual(p.events.map(e => e.action), ['新規', '増玉', '担保等の変更', '部分決済', '最終決済']);
  assert.ok(p.events.every(e => e.type === 'gmtrade' && e.id === e.recordId));
  assert.equal(JSON.parse(JSON.stringify(p)).events[0].executionUsd, '100');
});

test('GMTrade distinguishes reused position addresses and resolves matching RPC and indexer identities', async () => {
  const series = await events([...rows, record(6, 1, 0, 3, 100), record(7, 2, 3, 0, 102)]);
  const result = gmtradeImport(gmtradePositions(series));
  assert.equal(new Set(result.positions.map(p => p.id)).size, 2);
  const rpc = series.map(({recordId, ...e}) => ({ ...e, signature: '1'.repeat(64), instruction: '0.' + e.slot }));
  const network = gmtradeImport(gmtradePositions(rpc), 'rpc');
  assert.ok(network.positions.every(p => p.historySource === 'rpc'));
  assert.deepEqual(network.positions.map(p => p.id), result.positions.map(p => p.id));
  const mixed = gmtradePositions(series);
  mixed[1].user = store;
  assert.deepEqual(gmtradeImport(mixed), { positions: [], excluded: 2 });
});

test('GMTrade keeps both lifecycles when a close and counter reset share a slot', async () => {
  const series = await events([
    record(1, 1, 0, 1, 100), record(2, 2, 1, 0, 101, unit),
    { ...record(2, 1, 0, 1, 200), id: '000000000002-Abcde-000002-000000-000001' },
    record(3, 2, 1, 0, 198, -2n * unit),
  ]);
  const summaries = items => gmtradeImport(gmtradePositions(items)).positions.map(
    p => [p.avgEntry, p.avgExit, p.grossExact]);
  const expected = [[200, 198, '-2'], [100, 101, '1']];
  assert.deepEqual(summaries([...series].reverse()), expected);
  const rpc = series.map(({ recordId, ...e }, index) => ({
    ...e, signature: 'sig-' + e.slot, instruction: '1.' + (8 + index),
  }));
  assert.deepEqual(summaries([...rpc].reverse()), expected);
  const saved = gmtradeImport(gmtradePositions(series)).positions;
  const reread = gmtradeImport(gmtradePositions(rpc.slice(2)), 'rpc').positions;
  assert.deepEqual(mergeNativePositions(saved, reread, 'gmtrade'), saved);
  const rpcSaved = gmtradeImport(gmtradePositions(rpc), 'rpc').positions;
  assert.deepEqual(mergeNativePositions(rpcSaved, saved.slice(0, 1), 'gmtrade'), rpcSaved);
  // Two separate signatures do not prove which same-slot event came first.
  rpc[2].signature = 'different-tx';
  assert.deepEqual(summaries(rpc), []);
  assert.deepEqual(summaries([...rpc].reverse()), []);
});

test('GMTrade previews the most recent same-slot close first and rejects contradictory block IDs', async () => {
  const sameSlot = [record(1, 1, 0, 1, 100), record(1, 2, 1, 0, 101, unit),
    record(1, 1, 0, 1, 200), record(1, 2, 1, 0, 198, -2n * unit)].map((row, i) => ({
      ...row, order: i < 2 ? account : store, id: '000000000001-Abcde-00000' + (i + 1) + '-000000-000001',
    }));
  const preview = gmtradePositions(await events(sameSlot));
  assert.deepEqual(preview.map(p => p.gross), ['-2', '1']);
  const nativePositions = gmtradeImport(preview).positions.reverse();
  const file = { events: [], nativePositions };
  assert.deepEqual(reviewPositions(file).closed.map(p => p.grossExact), ['-2', '1']);
  const { keyedClickHistory, candleActivity } = await import('../extension/click-history.js');
  const indexed = (await keyedClickHistory(file)).get('gmtrade/SOL');
  const time = nativePositions[0].openedAt;
  assert.deepEqual(candleActivity(indexed, time, time + 1, time + 1).items.map(i => i.price), [100, 101, 200, 198]);
  assert.doesNotMatch(JSON.stringify(indexed), /Abcde/);
  const separate = (await events(sameSlot.slice(0, 2))).map(({ recordId, ...e }, i) => ({
    ...e, signature: 'rpc-tx', instruction: '0.' + i, position: store, executionUsd: String(300 + i),
  }));
  const [rpc] = gmtradeImport(gmtradePositions(separate), 'rpc').positions;
  const mixed = { events: [], nativePositions: [nativePositions[1], rpc, nativePositions[0]] };
  const combined = (await keyedClickHistory(mixed)).get('gmtrade/SOL');
  const prices = candleActivity(combined, time, time + 1, time + 1).items.map(i => i.price);
  assert.deepEqual(prices.filter(price => price < 300), [100, 101, 200, 198]);
  assert.deepEqual(prices.filter(price => price >= 300), [300, 301]);
  sameSlot[3].id = sameSlot[3].id.replace('Abcde', 'Fghij');
  await assert.rejects(events(sameSlot), /ブロックID/);
});

test('a partial indexer refresh preserves a chain of same-slot RPC closes across page boundaries', async () => {
  const nextOpen = slot => ({ ...record(slot, 1, 0, 1, 100), id: String(slot).padStart(12, '0') + '-Abcde-000002-000000-000001' });
  const series = await events([record(1, 1, 0, 1, 100), record(2, 2, 1, 0, 101), nextOpen(2),
    record(3, 2, 1, 0, 102), nextOpen(3), record(4, 2, 1, 0, 103)]);
  const rpc = series.map(({ recordId, ...e }, i) => ({ ...e, signature: 'tx-' + e.slot, instruction: '1.' + i }));
  const saved = gmtradeImport(gmtradePositions(rpc), 'rpc').positions;
  const indexed = gmtradeImport(gmtradePositions(series)).positions;
  assert.equal(saved.length, 3);
  assert.deepEqual(mergeNativePositions(saved, indexed.slice(0, 2), 'gmtrade'), saved);
  assert.deepEqual(mergeNativePositions(saved, indexed, 'gmtrade'), indexed);
});

test('separate GMTrade imports cannot claim the same event or disagree on a block', async () => {
  const positions = async items => gmtradeImport(gmtradePositions(await events(items))).positions;
  const saved = await positions(rows);
  for (const block of ['Abcde', 'Fghij']) {
    const next = await positions(rows.map(row => ({ ...row, position: store, id: row.id.replace('Abcde', block) })));
    assert.throws(() => mergeNativePositions(saved, next, 'gmtrade'));
    assert.throws(() => checkedNativePositions([...saved, ...next]));
  }
});

test('GMTrade refuses conflicting copies of an event and partial HTTP responses', async () => {
  const series = await events(rows);
  const first = { ...series[0], continuous: false };
  assert.equal(gmtradePositions([...series, first]).length, 1);
  assert.throws(() => gmtradePositions([...series, { ...first, pnl: '123' }]), /同じID/);
  await assert.rejects(gmtradeOwnerPage(account, { fetcher: async () =>
    Response.json({ data: { tradeEvents: [] } }, { status: 206 }) }), /206/);
});

test('GMTrade rejects indexer values that would overflow the corresponding Store fields', async () => {
  for (const invalid of [
    { pnlPnl: String(2n ** 127n) }, { pnlPnl: String(-(2n ** 127n) - 1n) },
    { executionPrice: String(2n ** 128n) },
    { tradeId: String(2n ** 64n), afterTradeId: String(2n ** 64n) },
  ]) {
    await assert.rejects(events([{ ...rows[0], ...invalid }]), /記録範囲/);
  }
  await assert.doesNotReject(events([{ ...rows[0], pnlPnl: String(-(2n ** 127n)) }]));
});

test('GMTrade excludes partial history, gaps, open positions and chronological conflicts', async () => {
  for (const records of [rows.slice(1), rows.slice(0, -1), rows.filter(r => r.tradeId !== '3'),
    rows.map((r,i) => i === 3 ? { ...r, ts: rows[0].ts } : r)]) {
    assert.deepEqual(gmtradeImport(gmtradePositions(await events(records))), { positions: [], excluded: 1 });
  }
});

test('GMTrade retains unknown pools in atom units and never turns unavailable USD amounts into zero', async () => {
  const records = rows.map(r => ({ ...r, marketToken: position, pricesShortMin: '0' }));
  const [p] = gmtradeImport(gmtradePositions(await events(records))).positions;
  assert.equal(p.symbol, position);
  assert.equal(p.entryQty, null);
  assert.equal(p.avgExit, null);
  assert.equal(p.feeEstimates.order, null);
  assert.equal(p.afterCosts, null);
  assert.equal(p.events[0].deltaAtoms, '2000000000');
});

function mount(t, onNativeImport) {
  const node = tag => ({
    tag, children: [], style: {}, isConnected: true,
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    setAttribute(key, value) { this[key] = value; },
  });
  globalThis.document = { createElement: node };
  t.after(() => { delete globalThis.document; });
  t.mock.method(globalThis, 'fetch', async () => payload(rows));
  const container = node('div');
  renderGmtrade(container, { onNativeImport });
  const controls = container.children[2].children;
  const save = controls.find(el => el['data-native-import'] === 'gmtrade');
  const address = controls[1].children[1];
  address.value = account;
  return { address, load: controls[2], save, status: controls.at(-1) };
}

test('GMTrade saves only on request, reuses event details offline and cancels a stale save', async t => {
  let finish, pending, attempts = 0;
  const { address, load, save, status } = mount(t, (result, current) => {
    attempts++;
    pending = current;
    const [p] = JSON.parse(JSON.stringify(result.positions));
    assert.equal(gmtradeReviewDetails(p).children.filter(n => n.tag === 'details').length, 5);
    return new Promise(resolve => { finish = resolve; });
  });
  await load.onclick();
  assert.equal(save.hidden, false);
  assert.equal(attempts, 0);
  const saving = save.onclick();
  await save.onclick();
  assert.equal(attempts, 1);
  assert.equal(pending(), true);
  address.value = store;
  address.oninput();
  assert.equal(pending(), false);
  finish();
  await saving;
  assert.equal(save.hidden, true);
  assert.equal(status.textContent, '');
});

test('GMTrade permits a retry after a failed save and shows the number imported', async t => {
  let attempts = 0;
  const { load, save, status } = mount(t, async () => {
    if (++attempts === 1) throw Error('quota');
  });
  await load.onclick();
  await save.onclick();
  assert.equal(status.textContent, 'quota');
  assert.equal(save.disabled, false);
  await save.onclick();
  assert.match(status.textContent, /1件取り込み/);
});

test('GMTrade source changes cannot replace network evidence with a conflicting local close', async () => {
  const positions = gmtradePositions(await events(rows));
  const [network] = gmtradeImport(positions).positions;
  const local = { ...network, historySource: 'file', events: network.events.map(
    ({recordId, ...e}) => ({ ...e, id: 'tx/' + e.slot, signature: 'private', instruction: String(e.slot) })) };
  assert.deepEqual(mergeNativePositions([network], [local], 'gmtrade'), [network]);
  assert.deepEqual(mergeNativePositions([local], [network], 'gmtrade'), [network]);
  const changed = structuredClone(local);
  changed.events[0].pnl = '10';
  assert.throws(() => mergeNativePositions([network], [changed], 'gmtrade'), /矛盾/);
});

test('GMTrade SOL candle legs preserve details without inventing net P&L or disclosing identifiers', async () => {
  const { candleActivity, clickSummary, keyedClickHistory, resolveClickPosition } = await import('../extension/click-history.js');
  const nativePositions = gmtradeImport(gmtradePositions(await events(rows))).positions;
  const file = { events: [], nativePositions };
  const index = (await keyedClickHistory(file)).get('gmtrade/SOL');
  assert.equal(clickSummary(index), null);
  const {openedAt, closedAt} = nativePositions[0];
  const activity = candleActivity(index, openedAt, closedAt + 1, closedAt + 1);
  assert.deepEqual(activity.items.map(e => e.action), ['新規', '増玉', '部分決済', '決済']);
  const last = activity.items.at(-1);
  assert.equal(last.quantity, 1);
  assert.equal(last.unverifiedNet, true);
  assert.equal(activity.net, null);
  assert.equal(last.net, undefined);
  assert.ok(!JSON.stringify(activity).includes(account));
  const match = await resolveClickPosition(file, {venue:'gmtrade', symbol:'SOL', openedAt, closedAt, matchKey:last.matchKey}, closedAt + 1);
  assert.equal(match.id, nativePositions[0].id);
});
