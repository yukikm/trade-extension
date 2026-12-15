import test from 'node:test';
import assert from 'node:assert/strict';
import { clickSummary, keyedClickHistory, resolveClickPosition } from '../extension/click-history.js';
import { clickAnalysis } from '../extension/click-service.js';
import { takeClickReview } from '../extension/click-review.js';
import { scopeKey } from '../extension/derived-history.js';
import { SOL_POOLS } from '../extension/gmtrade-pools.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';

const openedAt = Date.UTC(2025, 3, 8);
const closedAt = openedAt + 123_000;
const common = { venue: 'bulk', symbol: 'SOL-USD', account: 'wallet-one', subaccount: 'sub' };
const entry = { ...common, type: 'fill', id: 'enter', orderId: 'order-A', time: openedAt,
  side: 'buy', price: '100', quantity: '2', fee: '0.10' };
const add = { ...entry, id: 'add', time: openedAt + 1 };
const cost = { ...common, type: 'funding', id: 'fund', time: openedAt + 2, amount: '-0.035' };
const exit = { ...entry, id: 'close', orderId: 'order-B', time: closedAt, side: 'sell', price: '105', quantity: '4' };
const events = [entry, add, cost, exit];
const history = (rows = events) => parseHistory({ version: 1, startsFlat: true, events: rows });
const evidence = { id: add.id, idKind: 'fill' };

async function target(file = history()) {
  const index = await keyedClickHistory(file);
  const rows = index.get('bulk/SOL');
  const { matchKey, matched } = clickSummary(rows, evidence);
  assert.match(matchKey, /^[a-f0-9]{64}$/);
  assert.equal(matched.simple, false);
  assert.equal(rows[0].matchKey, matchKey);
  assert.equal(clickSummary(rows, {}).matchKey, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /wallet-one|"sub"/);
  return { venue: 'bulk', symbol: 'SOL', openedAt, closedAt, matchKey };
}

test('a stable match key verifies exact split fills even after an unrelated import or reload', async () => {
  const record = await target();
  const other = events.map(e => ({ ...e, account: 'wallet-two', symbol: 'BTC-USD' }));
  const file = history([...other, ...events]);
  assert.deepEqual(await target(file), record);
  const p = await resolveClickPosition(file, record);
  assert.equal(p.account, 'wallet-one');
  assert.equal(p.subaccount, 'sub');
  assert.equal(p.symbol, 'SOL-USD');
  assert.deepEqual(p.events.map(e => e.id), ['enter', 'add', 'fund', 'close']);
  assert.equal(await resolveClickPosition(file, record, closedAt - 1), null);
  for (const change of [{ venue: 'phoenix' }, { symbol: 'BTC' }, { openedAt: openedAt + 1 }, { closedAt: closedAt - 1 }])
    assert.equal(await resolveClickPosition(file, { ...record, ...change }), null);
});

function mockClickStore(t, snapshot) {
  const db = { close() {}, transaction() {
    const { index, scopes = [], positions = [], published = 'current' } = snapshot();
    let walk;
    const tx = { objectStore: name => ({
      get: key => ({ result: name === 'journalMeta' ?
        (key === 'revision' ? 'current' : published) : index.get(key[1]) }),
      getAll([lower, upper]) {
        const scope = lower[1];
        assert.deepEqual(lower, ['scope', scope, 'position']);
        assert.deepEqual(upper, [...lower, []]);
        return { result:positions.filter(row => JSON.stringify(scopeKey(row)) === JSON.stringify(scope)) };
      },
      openKeyCursor([lower, upper]) {
        const venue = lower[1][0];
        assert.deepEqual([lower, upper], [['scope', [venue]], ['scope', [venue, []]]]);
        const request = {}, keys = scopes.filter(key => key[0] === venue);
        walk = () => {
          const scope = keys.shift();
          request.result = scope && { key:['scope', scope, 'day', '2025-04-08'], continue(target) {
            assert.deepEqual(target, ['scope', scope, []]);
            walk();
          } };
          request.onsuccess();
        };
        return request;
      },
    }) };
    queueMicrotask(() => { walk?.(); tx.oncomplete(); });
    return tx;
  } };
  const globals = {
    location: { protocol:'chrome-extension:' }, chrome: { runtime:{ id:'fixture' } },
    navigator: { locks:{ request: (key, options, read) => read() } },
    IDBKeyRange: { bound: (lower, upper) => [lower, upper] },
    indexedDB: { open() {
      const request = { result:db };
      queueMicrotask(() => request.onsuccess());
      return request;
    } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable:true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  t.after(() => db.onversionchange?.());
}

test('history availability returns just a flag for a reviewable import in a unique market scope', async t => {
  let index = await keyedClickHistory(history());
  mockClickStore(t, () => ({ index }));
  const read = (symbol = 'SOL', availabilityOnly = true) => clickAnalysis({venue:'bulk'}, null,
    {type:'live-click-history', symbol, availabilityOnly, recent:true, evidence});
  const yes = {ok:true, available:true}, no = {ok:true, available:false};
  assert.deepEqual(await read(), yes);
  assert.deepEqual(await read('BTC'), no);
  assert.equal((await read('SOL', 'true')).summary.matched.closedAt, closedAt);
  const row = {...index.get('bulk/SOL')[0], net:null};
  index.set('bulk/SOL', [row, {...row, closedAt:Date.now() + 60_000}]);
  assert.deepEqual(await read(), no);
  index.set('bulk/SOL', [row, {...row, closedAt:closedAt - 1}]);
  assert.deepEqual(await read(), yes);
  index = await keyedClickHistory(history([entry]));
  assert.deepEqual(await read(), no);
  index = await keyedClickHistory(history([...events, {...entry, account:'another'}]));
  assert.deepEqual(await read(), no);
});

test('venue review orders imported closes by time across markets without selecting or exposing an account', async t => {
  const btc = events.map(e => ({ ...e, symbol:'BTC-USD', time:e.time + 60_000 }));
  const eth = events.map(e => ({ ...e, symbol:'ETH-USD', time:e.time - 60_000 }));
  const other = events.map(e => ({ ...e, venue:'pacifica', account:'second', symbol:'SOL' }));
  const file = history([...events, ...eth, ...btc, ...other]);
  const index = await keyedClickHistory(file);
  const scopes = [entry, btc[0], eth[0], other[0]].map(scopeKey);
  let published = 'current';
  mockClickStore(t, () => ({ index, scopes, published }));
  const read = fields => clickAnalysis({venue:'bulk'}, null,
    {type:'live-click-history', allMarkets:true, recent:true, ...fields});
  const { summary } = await read({symbol:null});
  assert.equal(summary.count, 3);
  assert.equal(summary.wins, 3);
  assert.equal(summary.netLabel, '+$59.21');
  assert.deepEqual(summary.recent.map(item => item.symbol), ['BTC', 'SOL', 'ETH']);
  assert.deepEqual(summary.trends.points.map(point => point.asset), ['BTC', 'SOL', 'ETH']);
  assert.equal(summary.trends.stats.within5m.count, 0);
  assert.doesNotMatch(JSON.stringify(summary), /wallet-one|"sub"|order-A|"fills"/);
  assert.deepEqual(await read({symbol:'DOGE', evidence, selected:summary.recent[0].matchKey}), {ok:true, summary});
  assert.deepEqual(await read({availabilityOnly:true, recent:false}), {ok:true, available:true});
  const selected = await read({allMarkets:false, recent:false, symbol:'BTC', selected:summary.recent[0].matchKey});
  assert.equal(selected.summary.matched.closedAt, btc.at(-1).time);
  for (const change of [{account:'second'}, {subaccount:'different'}, {importSource:'file'}, {native:true}]) {
    scopes.push(scopeKey({...entry, ...change, symbol:'XRP-USD'}));
    assert.deepEqual(await read(), {ok:true, multiple:true});
    assert.deepEqual(await read({availabilityOnly:true}), {ok:true, available:false, multiple:true});
    scopes.pop();
  }
  published = 'stale';
  assert.deepEqual(await read(), {ok:true, summary:null});
  assert.deepEqual(await read({availabilityOnly:true}), {ok:true, available:false});
});

test('unmatched ticker spellings and distinct GMTrade pools contribute only to group reviews', async t => {
  const base = { account:'unique', side:'long', native:true, openedAt, closedAt };
  const bonk = { ...base, venue:'phoenix', subaccount:'PDA 0 / 0', symbol:'kBONK', netExact:'0.01' };
  const sol = { ...base, venue:'gmtrade', symbol:'SOL', netExact:null };
  const [first, second] = SOL_POOLS.keys();
  const positions = [bonk, {...bonk, closedAt:closedAt + 1},
    {...sol, market:first, tradeNetExact:'0.05'}, {...sol, market:second, closedAt:closedAt + 1, tradeNetExact:'-0.01'}];
  const scopes = [bonk, ...positions.slice(2)].map(scopeKey);
  mockClickStore(t, () => ({index:new Map(), scopes, positions}));
  const read = venue => clickAnalysis({venue}, null, {type:'live-click-history', allMarkets:true, recent:true});
  const {summary} = await read('phoenix');
  assert.deepEqual(summary.recent, []);
  assert.equal(summary.netLabel, '+$0.02');
  assert.deepEqual(summary.trends.points.map(p => p.asset), ['KBONK', 'KBONK']);
  assert.equal(summary.trends.stats.sameSide.count, 1);
  const pools = (await read('gmtrade')).summary;
  assert.deepEqual(pools.recent, []);
  assert.equal(pools.trends.stats.basis, 'tradeNet');
  assert.deepEqual(pools.trends.stats.total, { count:2, wins:1, losses:1, flat:0 });
  assert.equal(pools.trends.stats.sameSide.count, 0);
  assert.equal(pools.trends.stats.within5m.count, 0);
  assert.ok(!JSON.stringify(pools).includes(first));
  scopes.push(scopeKey({...bonk, symbol:'KBONK'}));
  assert.deepEqual(await read('phoenix'), {ok:true, summary:null});
  scopes.push(scopeKey({...bonk, symbol:'@ACCOUNT', account:'other'}));
  assert.deepEqual(await read('phoenix'), {ok:true, multiple:true});
});

test('a used key never selects a matching-looking position on a different account or revised ledger', async () => {
  const record = await target();
  const other = events.map(e => ({ ...e, account: 'wallet-two' }));
  for (const rows of [
    [], other, [...events, ...other], events.map(e => ({ ...e, subaccount: 'different' })),
    [entry, add, { ...cost, amount: '-0.035000000000000001' }, exit],
    [entry, { ...add, price: '100.000000000000000001' }, cost, exit],
    [entry, add, cost, { ...exit, subMs: '123' }],
    [{ ...entry, id: 'other' }, add, cost, exit],
    [entry, add, cost],
  ]) assert.equal(await resolveClickPosition(history(rows), record), null);
  assert.equal(await resolveClickPosition({ ...history(), mode: 'demo' }, record), null);
});

test('receipt consumption is exclusive, bound to venue and symbol, and fails closed on expiry or a missing history', async () => {
  const token = crypto.randomUUID();
  const key = 'perp-atlas/review-view/' + token;
  const record = { ...await target(), until: Date.now() + 60_000 };
  const session = new Map([[key, record]]);
  // Node 22 lacks navigator.locks. Serialize calls per key like Web Locks.
  const queues = new Map();
  const locks = { request(name, ...args) {
    const next = (queues.get(name) ?? Promise.resolve()).then(args.at(-1));
    queues.set(name, next.catch(() => {}));
    return next;
  } };
  const storage = {
    get: async key => ({ [key]: session.get(key) }),
    remove: async key => session.delete(key),
  };
  const take = (venue = 'bulk', symbol = 'SOL', readHistory = history) =>
    takeClickReview(token, venue, symbol, { locks, storage, readHistory });
  const results = (await Promise.all([take(), take()])).filter(Boolean);
  assert.equal(results.length, 1);
  assert.equal(results[0].group, JSON.stringify(['bulk', 'wallet-one', 'sub']));
  assert.equal(results[0].positionId, reconstructPositions(history()).closed[0].id);
  assert.equal(results[0].asset, 'SOL-USD');
  assert.equal(session.size, 0);
  for (const [venue, symbol, read] of [['pacifica', 'SOL'], ['bulk', 'BTC'], ['bulk', 'SOL', () => history([])]]) {
    session.set(key, record);
    assert.equal(await take(venue, symbol, read), null);
    assert.equal(session.size, 0);
  }
  session.set(key, { ...record, until: Date.now() });
  assert.equal(await take(), null);
  assert.equal(session.size, 0);
});
