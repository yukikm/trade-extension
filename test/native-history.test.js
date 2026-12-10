import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedNativePositions, mergeNativePositions } from '../extension/native-history.js';
import { reviewHistory, reviewPositions } from '../extension/review-history.js';
import { parseHistory, previousClosedPositions, reconstructPositions } from '../extension/review.js';
import { accountKey, similarTrades } from '../extension/similar-trades.js';
import { analyzeBehavior } from '../extension/behavior.js';
import { candleActivity, clickSummary, keyedClickHistory, resolveClickPosition, writeReviewHistory } from '../extension/click-history.js';

const start = Date.UTC(2026, 11, 1);
const end = start + 300_000;
const account = 'private-account', venue = 'jupiter', symbol = 'SOL';
const ledger = { version: 1, startsFlat: true, events: [] };

function jupiter(positionId, from, to, size = '100', side = 'long') {
  const openedAt = start + from, closedAt = start + to;
  const nativeId = JSON.stringify([positionId, openedAt]);
  const fill = (time, action) => ({ id: 'private-' + positionId + time, time, action, type: 'usdFill',
    sizeUsd: size, price: '50', fee: '0.25', borrow: '0' });
  return { native: true, nativeId, id: JSON.stringify(['native', venue, account, null, nativeId]),
    venue, account, subaccount: null, positionId, symbol, side, openedAt, closedAt,
    net: 2, cost: 0.5, gross: 2.5, netExact: '2', costExact: '0.5', grossExact: '2.5',
    feesExact: '0.5', borrowExact: '0', fundingExact: '0',
    events: [fill(openedAt, '新規'), fill(closedAt, '決済')] };
}
const a = jupiter('private-pda', 1, 4), b = jupiter('private-pda', 5, 8, '100.000000000000000001');
const other = jupiter('private-other', 2, 3, '150', 'short');
const file = { ...ledger, nativePositions: [a, b, other] };

test('direct settlements stay distinct from JSON and demo history', () => {
  assert.deepEqual(reviewPositions(file).closed.map(p => p.closedAt), [8,4,3].map(n => start + n));
  assert.deepEqual(parseHistory(JSON.stringify(file), { allowSettlements: true }), ledger);
  assert.equal(reviewHistory({demo: true, venue, perp: [], spot: []}).nativePositions, undefined);
});

test('matching IDs from a file and the exchange remain separate across a reload', () => {
  const fill = (id, time, side) => ({ type: 'fill', id, time, side, account, venue: 'pacifica', symbol,
    price: side === 'buy' ? '100' : '110', quantity: '1', fee: '1' });
  const events = ['exchange', 'file'].flatMap(importSource =>
    [fill('1', start, 'buy'), fill('2', end, 'sell')].map(row => ({ ...row, importSource })));
  const file = parseHistory({ ...ledger, events }, { stored: true });
  const { closed } = reconstructPositions(file);
  assert.equal(new Set(closed.map(accountKey)).size, 2);
  assert.equal(new Set(closed.map(p => p.id)).size, 2);
  assert.deepEqual(closed.map(p => p.netExact), ['8', '8']);
  assert.equal(parseHistory({ ...ledger, events: [events[0]] }).events[0].importSource, undefined);
});

test('a replay cannot populate the live journal', async () => {
  await assert.rejects(writeReviewHistory({ ...ledger, mode: 'demo' }), /デモ履歴/);
});

test('a cancelled commit leaves the prior journal intact even if cancellation follows verification', async t => {
  let writes = 0;
  globalThis.localStorage = { setItem() { writes++; } };
  t.after(() => { delete globalThis.localStorage; });
  await assert.rejects(writeReviewHistory(file, () => false), /取込対象/);
  assert.equal(writes, 0);
});

test('newer snapshots do not erase prior PDA cycles and ambiguous intervals cannot be counted twice', () => {
  const merged = mergeNativePositions([a], [other, b], venue);
  assert.deepEqual(mergeNativePositions(merged, [a], venue), merged);
  assert.throws(() => mergeNativePositions([a], [jupiter(a.positionId, 3, 9)], venue));
  assert.throws(() => mergeNativePositions([a], [jupiter(a.positionId, 4, 6)], venue));
  const duplicate = structuredClone(b);
  duplicate.events[0].id = a.events[0].id;
  assert.throws(() => mergeNativePositions([a], [duplicate], venue));
  assert.throws(() => checkedNativePositions([a, a]));
  assert.throws(() => checkedNativePositions([{ ...a, netExact: '2.0000000000000000001', grossExact: '2.5000000000000000001' }]));
  assert.throws(() => checkedNativePositions([{ ...a, costExact: '0.1' }]));
  assert.throws(() => mergeNativePositions([], [a], 'phoenix'));
});

test('reimporting a Jupiter PDA cannot change its market or direction, even on a replacement', () => {
  for (const patch of [{ side: 'short' }, { symbol: 'BTC' }]) {
    assert.throws(() => mergeNativePositions([a], [{ ...a, ...patch }], venue));
    assert.throws(() => mergeNativePositions([a], [{ ...b, ...patch }], venue));
    assert.throws(() => checkedNativePositions([a, { ...b, ...patch }]));
  }
});

function gmCycle(order, first, last) {
  const nativeId = JSON.stringify(['store', 'position', order, 10, '1']);
  const events = [first, last].map((offset, i) => ({
    slot: 10, time: start, tradeId: String(i + 1), order, store: 'store', user: account, market: 'market',
    position: 'position', type: 'gmtrade', signature: 'same-tx', instruction: '0.' + offset,
    id: 'same-tx/0.' + offset, action: i ? '最終決済' : '新規',
  }));
  return { native: true, nativeId, id: JSON.stringify(['native', 'gmtrade', account, null, nativeId]),
    venue: 'gmtrade', account, subaccount: null, historySource: 'rpc', position: 'position',
    market: 'market', symbol, side: 'long', openedAt: start, closedAt: start, events,
    gross: 0, grossExact: '0', net: null, cost: null };
}

test('GMTrade same-slot reimports require disjoint, verifiable instruction ranges', () => {
  const first = gmCycle('one', 1, 3), second = gmCycle('two', 4, 10);
  const saved = mergeNativePositions([second], [first], 'gmtrade');
  assert.equal(saved.length, 2);
  assert.throws(() => mergeNativePositions([first], [gmCycle('two', 2, 4)], 'gmtrade'));
  assert.throws(() => mergeNativePositions([first], [gmCycle('two', 3, 4)], 'gmtrade'));
  const uncertain = gmCycle('two', 4, 10);
  for (const e of uncertain.events) e.signature = 'different-tx';
  assert.throws(() => checkedNativePositions([first, uncertain]));
});

test('the same public account in JSON and exchange records is never silently combined', async () => {
  const normalized = parseHistory({ ...ledger, events: ['buy', 'sell'].map((side, i) => ({
    type: 'fill', id: 'json-' + i, venue, account, symbol, side, time: start + i, quantity: 1, price: 20 + i, fee: 0,
  })) });
  const mixed = { ...normalized, nativePositions: [b] };
  const closed = reviewPositions(mixed).closed;
  assert.notEqual(accountKey(closed[0]), accountKey(closed[1]));
  assert.equal(previousClosedPositions(closed).get(b.id), null);
  assert.equal((await keyedClickHistory(mixed)).has('jupiter/SOL'), false);
  const reference = { move: 1, volumeRatio: 1 };
  const result = similarTrades({ closed, group: accountKey(b), selection: { cutoff: end, reference }, context: () => reference });
  assert.equal(result.stats.count, 1);
  assert.equal(result.stats.exact.total, '2');
});

test('Jupiter sizes use first USD changes at exact precision and never appear as base units or order matches', async () => {
  assert.equal(analyzeBehavior({positions: [a,b]}).raised.count, 1);
  const rows = (await keyedClickHistory(file)).get('jupiter/SOL');
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  const summary = clickSummary(rows, {time: a.openedAt, side: 'long', price: 50, quantity: 100}, end);
  assert.deepEqual(summary, {count:3, wins:3, net:6, netLabel:'+$6.00'});
  const activity = candleActivity(rows, start, end, end);
  assert.deepEqual(activity.items.map(i => i.time - start), [1,2,3,4,5,8]);
  assert.equal(activity.items[0].sizeUsd, 100);
  assert.equal(activity.items[0].quantity, undefined);
  const target = { venue, symbol, openedAt: a.openedAt, closedAt: a.closedAt, matchKey: activity.items[3].matchKey };
  assert.equal((await resolveClickPosition(file, target, end)).id, a.id);
  const revised = { ...a, costExact: '1', netExact: '1.5' };
  assert.equal(await resolveClickPosition({ ...ledger, nativePositions: [revised] }, target, end), null);
});

test('overlapping fills are sorted before the 12-leg candle cap and all settled closes count', async () => {
  const positions = Array.from({length: 10}, (_, i) => jupiter('pda-' + i, i, 30 - i));
  const rows = (await keyedClickHistory({ ...ledger, nativePositions: positions })).get('jupiter/SOL');
  const activity = candleActivity(rows, start, end, end);
  assert.deepEqual(activity.items.map(i => i.time - start), [0,1,2,3,4,5,6,7,8,9,21,22]);
  assert.equal(activity.count, 20);
  assert.equal(activity.net, 20);
  assert.equal(activity.closes, 10);
});

test('native history row checks exact source denominations and agrees with the candle position key', async () => {
  const { reviewRowEvidence } = await import('../extension/click-history.js');
  const rows = (await keyedClickHistory(file)).get('jupiter/SOL');
  const entry = b.events[0];
  const match = async evidence => clickSummary(rows, await reviewRowEvidence(evidence), end)?.matchKey;
  const amounts = {size:[entry.sizeUsd,'USD'],price:[entry.price,null]};
  const evidence = {id:entry.id,idKind:'fill',time:entry.time,side:'long',price:50,nativeAmounts:amounts};
  const candle = candleActivity(rows,start,end,end).items.find(row=>row.time===b.closedAt);
  assert.equal(await match(evidence),candle.matchKey);
  assert.equal(await match({...evidence,id:undefined,idKind:undefined}),candle.matchKey);
  for (const patch of [{id:'unrelated'}, {idKind:'order'}, {side:'short'}, {time:entry.time+1},
    {nativeAmounts:{...amounts,size:['100','USD']}}, {nativeAmounts:{...amounts,size:[entry.sizeUsd,'SOL']}},
    {nativeAmounts:{...amounts,size:[entry.sizeUsd,'USDC']}}, {nativeAmounts:{...amounts,price:['49.999999999999999999','USD']}},
    {nativeAmounts:{...amounts,fee:null}}, {nativeAmounts:{...amounts,pnl:['1','USD']}},
    {nativeAmounts:null}, {id:undefined,idKind:undefined,nativeAmounts:{size:[entry.sizeUsd,'USD']}}])
    assert.equal(await match({...evidence,...patch}),undefined);
  assert.equal(await match({...evidence,id:'unknown',idHash:(await reviewRowEvidence(evidence)).idHash}),undefined);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
});
