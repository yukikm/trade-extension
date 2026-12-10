import test from 'node:test';
import assert from 'node:assert/strict';
import {
  changeBulkLink, orderSummary, reconcileBulkPlans, trackedPlan, updateBulkOrders,
} from '../extension/bulk-plan-match.js';
import { applyOrderLinks, confirmPlanOrder, indexPlanFills, orderIndex } from '../extension/plan-link.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';

const t = Date.UTC(2026, 11, 9);
const account = 'master';
const plan = {
  id: 'native-open', venue: 'bulk', account, subaccount: null, symbol: 'SOL', mode: 'live',
  dataMode: 'live-order', time: t, side: 'long', inputUnit: 'SOL', inputValue: 1,
  capture: { purpose: 'open', rawQuantity: '1.00', orderType: 'limit' },
};
const order = {
  orderId: 'entry', type: 'limit', side: 'buy', time: t + 300, quantity: '1',
  filled: '1', price: '104', vwap: '103', status: 'filled', slot: '1', sequence: '3',
};
const first = {
  venue: 'bulk', account, symbol: 'SOL-USD', type: 'fill', side: 'buy', time: t + 100,
  orderId: order.orderId, id: '1:1', price: '100', quantity: '0.25', fee: '0.01',
};
const second = { ...first, id: '1:2', time: t + 200, price: '104', quantity: '0.75' };
const close = { ...first, orderId: 'exit', id: '2:1', time: t + 500, side: 'sell', quantity: '1' };
const snapshot = { account, asOf: t + 1000, coveredFrom: t - 1, orders: [order] };
const link = { planId: plan.id, orderId: order.orderId };
const verified = new Map([[order.orderId, true]]);
const history = events => parseHistory({ version: 1, startsFlat: true, events });

function fileFor(events = [first, second], orders = [order], links = [link], plans = [plan]) {
  const file = history(events);
  file.bulkOrders = updateBulkOrders([{ account, links }], account, { ...snapshot, orders }, plans, file,
    events.some(e => e.orderId === order.orderId) ? verified : new Map());
  return file;
}

function review(file, plans = [plan]) {
  const positions = reconstructPositions(file);
  const index = orderIndex(positions);
  applyOrderLinks(file.orderLinks ?? [], index);
  const results = reconcileBulkPlans(file, plans, index);
  const claims = indexPlanFills(positions, plans, 'live', index);
  return { ...positions, results, match: results.get(plan.id), claims };
}

test('only native clicks for supported master entries are eligible, including unestimated adds', () => {
  assert.ok(trackedPlan(plan));
  assert.ok(trackedPlan({ ...plan, status: 'no-estimate', side: 'short',
    capture: { purpose: 'increase', rawQuantity: '1' } }));
  for (const patch of [
    { mode: 'demo' }, { venue: 'pacifica' }, { symbol: 'BTC' }, { account: '' }, { subaccount: 'iso' },
    { inputUnit: 'USD' }, { inputValue: 2 }, { side: 'buy' }, { time: NaN }, { dataMode: 'live' },
    { capture: undefined }, { capture: { ...plan.capture, purpose: 'reverse' } },
    { capture: { ...plan.capture, rawQuantity: null } },
  ]) assert.ok(!trackedPlan({ ...plan, ...patch }));
});

test('even one exact candidate requires confirmation, and repeated clicks never get a default order', () => {
  const file = fileFor(undefined, undefined, []);
  const one = review(file);
  assert.equal(one.match.suggestion, order.orderId);
  assert.equal(one.claims.size, 0);
  assert.ok(one.open[0].events.every(e => !e.planId));
  assert.throws(() => changeBulkLink(file, plan, 'unknown', false, one.match));
  const two = review(file, [plan, { ...plan, id: 'second' }]);
  for (const result of two.results.values()) {
    assert.equal(result.candidates.length, 1);
    assert.equal(result.suggestion, undefined);
  }
  assert.equal(two.claims.size, 0);
  const many = review(fileFor([], [{ ...order, orderId: 'later', time: t + 900 }, order], []));
  assert.deepEqual(many.match.candidates.map(o => o.orderId), ['entry', 'later']);
  assert.equal(many.match.suggestion, undefined);
});

test('candidate filters use exact quantities and never mistake a late limit completion for placement', () => {
  const later = { ...order, time: t + 300_000, orderId: 'later' };
  const orders = [later, ...[
    { time: t - 1 }, { quantity: '1.000000000000000001' }, { side: 'sell' }, { type: 'market' },
  ].map((change, i) => ({ ...order, orderId: String(i), ...change }))];
  const file = history([]);
  file.bulkOrders = updateBulkOrders([], account, { ...snapshot, asOf: t + 305_000, orders }, [plan], file);
  assert.deepEqual(review(file).match.candidates.map(o => o.orderId), ['later']);
  const market = { ...plan, capture: { ...plan.capture, orderType: 'market' } };
  file.bulkOrders = updateBulkOrders([], account, { ...snapshot, asOf: t + 305_000,
    orders: [{ ...later, type: 'market' }] }, [market], file);
  assert.deepEqual(review(file, [market]).match.candidates, []);
});

test('one confirmed order follows unfilled, partial, canceled and closed states without touching source events', () => {
  const resting = { ...order, time: t + 10, status: 'open', filled: '0', vwap: '0' };
  const file = fileFor([], [resting], []);
  changeBulkLink(file, plan, order.orderId, false, review(file).match);
  assert.equal(review(file).match.order.status, 'open');
  assert.equal(review(file).claims.size, 0);
  function refresh(events, row) {
    file.events = history(events).events;
    file.bulkOrders = updateBulkOrders(file.bulkOrders, account, { ...snapshot, orders: [row] }, [plan], file, verified);
    return review(file);
  }
  const partial = { ...resting, filled: '0.25', vwap: '100' };
  const working = refresh([first], partial);
  assert.ok(working.match.matched);
  assert.equal(working.claims.get(working.open[0]).get(plan.id).fills.length, 1);
  const canceled = refresh([first, { ...close, quantity: '0.25' }],
    { ...partial, time: t + 400, status: 'cancelled' });
  assert.ok(canceled.match.matched);
  assert.equal(canceled.closed[0].events[0].bulkOrder.status, 'cancelled');
  assert.equal(canceled.closed[0].events[1].planId, undefined);
  assert.ok(file.events.every(e => !e.planId && !e.bulkOrder));
  assert.throws(() => changeBulkLink(file, plan, 'other', true, canceled.match));
  changeBulkLink(file, plan, order.orderId, true, canceled.match);
  assert.equal(review(file).claims.size, 0);
});

test('a gap or a response from another account invalidates old evidence, but preserves the selection', () => {
  const file = fileFor();
  const other = { account: 'other', orders: [], links: [], asOf: t };
  for (const missing of [null, { ...snapshot, account: 'other' }, { ...snapshot, orders: [] }]) {
    file.bulkOrders = updateBulkOrders([other, ...file.bulkOrders.filter(b => b.account === account)],
      account, missing, [plan], file);
    const { match, claims } = review(file);
    assert.equal(match.orderId, order.orderId);
    assert.equal(match.order, undefined);
    assert.equal(claims.size, 0);
    assert.deepEqual(file.bulkOrders[0], other);
  }
  file.bulkOrders = updateBulkOrders(file.bulkOrders, account, snapshot, [plan], file, verified);
  assert.ok(review(file).match.matched);
  assert.deepEqual(updateBulkOrders(file.bulkOrders, account, snapshot, [], file), [other]);
});

test('only imported fills in the same account, lane, venue and contract contribute to the order', () => {
  const foreign = [{ account: 'other' }, { subaccount: 'iso' }, { venue: 'pacifica' }, { symbol: 'SOL-USDC' }]
    .flatMap(patch => [first, second].map(e => ({ ...e, ...patch })));
  const file = fileFor([first, second, close, ...foreign]);
  const { match, claims, closed, open } = review(file);
  assert.ok(match.matched);
  assert.equal(claims.size, 1);
  const claim = claims.get(closed[0]).get(plan.id);
  assert.equal(claim.reason, undefined);
  assert.deepEqual(claim.fills.map(e => e.id), ['1:1', '1:2']);
  assert.ok(open.every(p => p.events.every(e => !e.planId)));
  // Saved events can outlive the current window of venue-verified imports.
  file.bulkOrders = updateBulkOrders(file.bulkOrders, account, snapshot, [plan], history(foreign), verified);
  assert.equal(review(file).claims.size, 0);
});

test('a conflicting timestamp, reversal, reused order, missing fraction or different VWAP cannot verify a fill', () => {
  for (const events of [
    [first], [{ ...first, time: t - 1 }, second], [first, { ...second, time: order.time + 1 }],
    [first, { ...second, quantity: '0.749999999999999999' }],
    [{ ...first, side: 'sell' }, { ...second, side: 'sell' }],
    [{ ...first, side: 'sell', orderId: 'prior', id: '0:1', time: t - 1 }, first, second],
    [first, { ...close, time: t + 150, quantity: '0.25' }, second],
  ]) assert.equal(review(fileFor(events)).claims.size, 0);
  for (const change of [{ vwap: '103.000001000000000001' }, { side: 'sell' },
    { quantity: '1.000000000000000001' }, { time: t - 1 }])
    assert.equal(review(fileFor(undefined, [{ ...order, ...change }])).claims.size, 0);
  assert.ok(review(fileFor(undefined, [{ ...order, vwap: '102.999999' }])).match.matched);
});

test('manual links and plan IDs in JSON take priority, including a claim in another account', () => {
  const manual = { ...plan, id: 'manual', capture: undefined, savedAt: t };
  const file = fileFor();
  const positions = reconstructPositions(file);
  file.orderLinks = [confirmPlanOrder(manual, positions.open[0], order.orderId, orderIndex(positions), file, [])];
  const existing = review(file, [plan, manual]);
  assert.ok(existing.open[0].events.every(e => e.planId === manual.id && e.confirmedOrder && !e.bulkOrder));
  assert.ok(!existing.match.matched);
  assert.ok(existing.match.conflict);
  const json = review(fileFor([{ ...first, planId: 'json' }, second]));
  assert.deepEqual(json.open[0].events.map(e => e.planId), ['json', undefined]);
  assert.ok(!json.match.matched);
  assert.ok(json.match.conflict);
  assert.equal(json.match.order, undefined);
  const claimed = fileFor([first, { ...second, planId: 'json' }], [order], []);
  assert.deepEqual(review(claimed).match.candidates, []);
  const foreign = review(fileFor([first, second, { ...first, account: 'other', planId: plan.id }]));
  assert.ok(!foreign.match.matched);
  assert.ok(foreign.match.conflict);
  assert.ok(foreign.open.find(p => p.account === account).events.every(e => !e.planId));
});

test('conflicting stored links never allocate one order twice or give two orders to a plan', () => {
  const plans = [plan, { ...plan, id: 'second' }];
  for (const conflict of [{ ...link, planId: 'second' }, { ...link, orderId: 'another' }]) {
    const file = fileFor(undefined, undefined, [link, conflict], plans);
    const current = review(file, plans);
    assert.equal(current.claims.size, 0);
    assert.ok(current.match.conflict);
  }
});

test('zero-fill states never create a trade and partial cancellation keeps exact unfilled quantity', () => {
  const states = new Set();
  for (const status of ['open', 'cancelled', 'rejectedRiskLimit']) {
    const row = { ...order, status, filled: '0', vwap: '0' };
    const { match, claims } = review(fileFor([], [row]));
    assert.equal(match.order.status, status);
    assert.equal(claims.size, 0);
    states.add(orderSummary(row));
    assert.equal(review(fileFor([first], [row])).match.order, undefined);
  }
  assert.equal(states.size, 3);
  assert.match(orderSummary({ ...order, status: 'cancelledIoc', filled: '0.999999999999999999' }),
    /0\.000000000000000001 SOL/);
});

test('a short add links only the sell fills of its order, even after a later partial close', () => {
  const short = { ...plan, side: 'short', capture: { ...plan.capture, purpose: 'increase' } };
  const events = [
    { ...first, time: t - 10, id: '0:1', orderId: 'prior', side: 'sell' },
    { ...first, side: 'sell' }, { ...second, side: 'sell' }, { ...close, side: 'buy' },
  ];
  const file = fileFor(events, [{ ...order, side: 'sell', price: '100' }], [link], [short]);
  const { open, claims, match } = review(file, [short]);
  assert.ok(match.matched);
  assert.equal(open[0].quantityExact, '0.25');
  assert.deepEqual(open[0].events.map(e => e.planId), [undefined, plan.id, plan.id, undefined]);
  assert.deepEqual(claims.get(open[0]).get(plan.id).fills.map(e => e.action), ['増玉', '増玉']);
});

test('an open order cannot claim a fill reported after the snapshot cutoff', () => {
  const working = { ...order, status: 'open', time: t + 1, filled: '0.25', vwap: '100' };
  const file = fileFor([{ ...first, time: snapshot.asOf + 1 }], [working]);
  assert.equal(review(file).claims.size, 0);
});

test('terminal slot and sequence also bound fills with identical nanosecond timestamps', () => {
  const terminal = { ...order, slot: '9007199254740992', sequence: '3' };
  for (const [id, matched] of [['9007199254740992:2', true], ['9007199254740992:4', false],
    ['9007199254740993:1', false], ['unknown', false]]) {
    const file = fileFor([first, { ...second, id, time: order.time }], [terminal]);
    assert.equal(!!review(file).match.matched, matched);
  }
});

test('sub-millisecond terminal and snapshot boundaries cannot include a later fill', () => {
  const last = { ...second, time: order.time, subMs: '000002' };
  for (const [subMs, matched] of [['000001', false], ['000002', true], ['1', true]]) {
    const file = fileFor([first, last], [{ ...order, subMs }]);
    assert.equal(Boolean(review(file).match.matched), matched);
  }
  const working = { ...order, status: 'open', time: t + 1 };
  assert.equal(review(fileFor([first, { ...last, time: snapshot.asOf }], [working])).claims.size, 0);
});

test('a missing lower bound and late terminal records do not preselect an ID', () => {
  const file = fileFor(undefined, undefined, []);
  for (const bound of [null, t + 1]) {
    file.bulkOrders[0].coveredFrom = bound;
    assert.equal(review(file).match.suggestion, undefined);
    assert.equal(review(file).match.candidates.length, 1);
  }
  file.bulkOrders[0].coveredFrom = t - 1;
  file.bulkOrders[0].orders[0].time = t + 120_001;
  assert.equal(review(file).match.suggestion, undefined);
});

test('a prior open position prevents allocating an add to a click recorded as an opening', () => {
  const events = [{ ...first, time: t - 5, id: '0:1', orderId: 'prior' }, first, second];
  assert.equal(review(fileFor(events)).claims.size, 0);
  assert.equal(review(fileFor(events, [order], [])).match.candidates.length, 0);
});

test('an open order placed after the fill or a reused ID with a different type suspends matching', () => {
  const resting = { ...order, status: 'open', filled: '0.25', vwap: '100', time: first.time, subMs: '000001' };
  assert.equal(review(fileFor([first], [resting])).claims.size, 0);
  const legacy = { ...plan, capture: { purpose: 'open', rawQuantity: '1' } };
  const file = fileFor([first, second], [order], [], [legacy]);
  changeBulkLink(file, legacy, order.orderId, false, review(file, [legacy]).match);
  assert.ok(review(file, [legacy]).match.matched);
  file.bulkOrders[0].orders[0].type = 'market';
  assert.equal(review(file, [legacy]).claims.size, 0);
});

test('resting orders require a nearby placement and known limit prices must agree', () => {
  const priced = { ...plan, quote: { priceKind: 'limit-field', price: 104 } };
  const file = history([]);
  const orders = [
    { ...order, time: t + 130_000, status: 'open', orderId: 'later', filled: '0', vwap: '0' },
    { ...order, price: '105', orderId: 'different' },
    order,
  ];
  file.bulkOrders = updateBulkOrders([], account, { ...snapshot, asOf: t + 150_000, orders }, [priced], file);
  assert.deepEqual(review(file, [priced]).match.candidates.map(o => o.orderId), ['entry']);
});

test('the click price applies without an estimate and is rechecked on every import', () => {
  const capture = { ...plan.capture, limitPrice: '104.00' };
  const clicked = { ...plan, capture, status: 'no-estimate' };
  const changed = { ...order, price: '104.000000000000000001' };
  assert.deepEqual(review(fileFor([], [changed], [], [clicked]), [clicked]).match.candidates, []);
  for (const priced of [clicked, { ...plan, quote: { priceKind: 'limit-field', price: 104 } }, plan]) {
    const file = fileFor(undefined, [order], [], [priced]);
    changeBulkLink(file, priced, order.orderId, false, review(file, [priced]).match);
    assert.ok(review(file, [priced]).match.matched);
    file.bulkOrders = updateBulkOrders(file.bulkOrders, account, { ...snapshot, orders: [changed] }, [priced], file, verified);
    const { match, claims } = review(file, [priced]);
    assert.equal(match.orderId, order.orderId);
    assert.equal(match.order, undefined);
    assert.equal(claims.size, 0);
  }
});

test('a matching VWAP cannot hide a fill outside the buy or sell limit', () => {
  for (const [side, direction, price] of [['buy', 'long', '103.5'], ['sell', 'short', '102.5']]) {
    const local = { ...plan, side: direction };
    const file = fileFor([{ ...first, side }, { ...second, side }], [{ ...order, price, side }], [link], [local]);
    assert.equal(review(file, [local]).claims.size, 0);
  }
});

test('the two-minute window includes its exact boundary but excludes a later nanosecond', () => {
  const market = { ...plan, capture: { ...plan.capture, orderType: 'market' } };
  const file = history([]);
  const boundary = { ...order, time: t + 120_000, filled: '0', vwap: '0', status: 'cancelled' };
  for (const [local, row] of [
    [plan, { ...boundary, status: 'open' }], [market, { ...boundary, type: 'market' }], [plan, boundary],
  ]) {
    function load(candidate, links = []) {
      file.bulkOrders = updateBulkOrders([{ account, links }], account,
        { ...snapshot, asOf: t + 121_000, orders: [candidate] }, [local], file);
      return review(file, [local]).match;
    }
    assert.equal(load(row).suggestion, order.orderId);
    const late = { ...row, subMs: '000001' };
    const result = load(late);
    assert.equal(result.suggestion, undefined);
    const terminalLimit = row.status !== 'open' && row.type === 'limit';
    assert.equal(result.candidates.length, terminalLimit ? 1 : 0);
    assert.equal(Boolean(load(late, [link]).order), terminalLimit);
  }
});

test('a filled candidate is never preselected on absent, contradictory or unsupported source fills', () => {
  for (const events of [[], [first], [first, { ...second, price: '103.99' }]]) {
    const { match } = review(fileFor(events, [order], []));
    assert.equal(match.candidates.length, 1);
    assert.equal(match.suggestion, undefined);
  }
  for (const evidence of [undefined, new Map(), new Map([[order.orderId, false]])]) {
    const file = fileFor(undefined, [order], []);
    file.bulkOrders = updateBulkOrders([], account, snapshot, [plan], file, evidence);
    const { match } = review(file);
    assert.equal(match.suggestion, undefined);
    changeBulkLink(file, plan, order.orderId, false, match);
    assert.equal(review(file).claims.size, 0);
  }
});

test('withheld source fills still contradict a zero-execution cancellation', () => {
  const file = history([]);
  const cancelled = { ...order, status: 'cancelled', vwap: '0', filled: '0' };
  file.bulkOrders = updateBulkOrders([{ account, links: [link] }], account,
    { ...snapshot, orders: [cancelled] }, [plan], file, new Map([[order.orderId, false]]));
  const { match } = review(file);
  assert.equal(match.orderId, order.orderId);
  assert.equal(match.order, undefined);
});

test('a confirmed placement survives a missing snapshot and still bounds later terminal evidence', () => {
  const resting = { ...order, time: first.time, subMs: '000001', status: 'open', filled: '0', vwap: '0' };
  const file = fileFor([], [resting], []);
  changeBulkLink(file, plan, order.orderId, false, review(file).match);
  function refresh(row, events = []) {
    file.events = history(events).events;
    file.bulkOrders = updateBulkOrders(file.bulkOrders, account, row && { ...snapshot, orders: [row] },
      [plan], file, events.length ? verified : new Map());
    return review(file).match;
  }
  assert.equal(refresh(null).order, undefined);
  assert.equal(refresh({ ...resting, subMs: '000002' }).order, undefined);
  assert.equal(refresh({ ...order, time: first.time }).order, undefined);
  assert.ok(!refresh(order, [first, second]).matched);
  assert.ok(refresh(order, [{ ...first, subMs: '000001' }, second]).matched);
});

test('a confirmed terminal order cannot become live or a different completion on re-import', () => {
  const file = fileFor(undefined, [order], []);
  changeBulkLink(file, plan, order.orderId, false, review(file).match);
  for (const patch of [{ status: 'open' }, { time: order.time + 1 }, { sequence: '4' }, { filled: '0.5' }]) {
    file.bulkOrders = updateBulkOrders(file.bulkOrders, account,
      { ...snapshot, orders: [{ ...order, ...patch }] }, [plan], file, verified);
    assert.equal(review(file).match.order, undefined);
  }
});

test('BULK matches BTC and ETH by exact market, including legacy SOL records', () => {
  for (const symbol of ['BTC','ETH']) {
    const p = {...plan, symbol, inputUnit:symbol};
    const rows = [first, second].map(e => ({...e, symbol:symbol + '-USD'}));
    const o = {...order, symbol};
    const book = fileFor(rows,[o],[link],[p]);
    assert.equal(review(book,[p]).match.matched,true);
    assert.match(orderSummary(o), new RegExp(symbol));
    assert.equal(review(fileFor(rows,[order],[link],[p]),[p]).match.matched,undefined);
    assert.equal(review(fileFor([first,second],[o],[link],[p]),[p]).match.matched,undefined);
  }
});
