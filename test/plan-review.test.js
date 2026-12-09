import test from 'node:test';
import assert from 'node:assert/strict';
import { entryNotional, scenario } from '../extension/analysis.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';
import { compareExecution } from '../extension/plan-review.js';
import { indexPlanFills, orderIndex } from '../extension/plan-link.js';

const time = Date.UTC(2026, 11, 7);
const saved = {
  id: 'plan-a', mode: 'live', venue: 'bulk', symbol: 'SOL', side: 'long', account: 'A', time,
  inputUnit: 'SOL', inputValue: 2, notional: 200, entryPrice: 100, takeProfitPrice: 110, stopLossPrice: 90,
  feeBps: 10, slippageBps: 0, carryBpsPerHour: 10, holdMinutes: 30,
};
saved.exits = scenario(saved);
const entry = { type: 'fill', venue: 'bulk', account: 'A', symbol: 'SOL-USD', time: time + 1000,
  id: '1', side: 'buy', quantity: '0.5', price: '100', fee: '0.05', orderId: 'order-a', planId: saved.id };
const add = { ...entry, id: '2', time: time + 2000, quantity: '1', price: '103', fee: '-0.01' };
const trim = { ...entry, id: '3', time: time + 3000, orderId: 'trim', planId: null,
  side: 'sell', quantity: '0.25', price: '106', fee: '0.01' };
const exit = { ...trim, id: '4', time: time + 4000, orderId: 'close', quantity: '1.25', fee: '0.05' };

function review(events, plan = saved, mode = 'live') {
  const history = parseHistory({ version: 1, startsFlat: true, events }, { allowSettlements: true });
  const positions = reconstructPositions(history);
  const index = indexPlanFills(positions, [plan], mode, orderIndex(positions));
  return [...index].map(([position, claims]) => {
    const claim = claims.get(plan.id);
    return claim.reason ? { conflict: claim.reason } : compareExecution(position, plan, claim.fills);
  });
}

test('open position separates accumulated fills, remaining target quantity and partial exits', () => {
  const [result] = review([entry, add, trim]);
  assert.deepEqual(result.quantity, { planned: '2', actual: '1.5', delta: '-0.5' });
  assert.deepEqual(result.price, { planned: '100', actual: '102', delta: '2' });
  assert.deepEqual(result.value, { planned: '200', actual: '153', delta: '-47' });
  assert.equal(result.fees, '0.04');
  assert.match(result.reason, /保有中/);
  assert.deepEqual(result.scenarios, []);
});

test('a numeric JSON fill with a residual quantity cannot trigger a final settlement comparison', () => {
  const raw = JSON.stringify({ version: 1, startsFlat: true, events: [
    { ...entry, quantity: '1.000000000000000001' }, { ...exit, quantity: 1 },
  ] }).replace('"1.000000000000000001"', '1.000000000000000001');
  const positions = reconstructPositions(parseHistory(raw));
  assert.equal(positions.closed.length, 0);
  const [position] = positions.open;
  assert.equal(position.quantityExact, '0.000000000000000001');
  const claims = indexPlanFills(positions, [saved], 'live', orderIndex(positions));
  const report = compareExecution(position, saved, claims.get(position).get(saved.id).fills);
  assert.equal(report.quantity.actual, '1.000000000000000001');
  assert.match(report.reason, /保有中/);
  assert.deepEqual(report.scenarios, []);
});

test('one matched order uses actual settlement totals and the full original scenarios, without reallocating fees', () => {
  const settlement = { source: 'BULK closed positions', gross: '6.03', fees: '0.12', funding: '-0.02' };
  const [result] = review([entry, add, trim, { ...exit, settlement }]);
  const [win, loss] = result.scenarios;
  assert.deepEqual(win.cost, { planned: '0.52', actual: '0.1', delta: '-0.42' });
  assert.deepEqual(win.net, { planned: '19.48', actual: '5.93', delta: '-13.55' });
  assert.deepEqual(loss.cost, { planned: '0.48', actual: '0.1', delta: '-0.38' });
  assert.deepEqual(loss.net, { planned: '-20.48', actual: '5.93', delta: '26.41' });
});

test('USD orders compare notional only, no-estimate SOL captures preserve the unrounded quantity', () => {
  const [usd] = review([entry], { ...saved, inputUnit: 'USD', inputValue: 200 });
  assert.deepEqual(usd.quantity, { planned: null, actual: '0.5', delta: null });
  assert.equal(usd.value.delta, '-150');
  const [sol] = review([entry], { ...saved, status: 'no-estimate', inputValue: 0.5,
    capture: { rawQuantity: '0.500000000000000001' }, notional: undefined, entryPrice: undefined });
  assert.equal(sol.quantity.delta, '-0.000000000000000001');
  assert.equal(sol.price.delta, null);
  assert.match(sol.reason, /試算/);
  const [extra] = review([entry, add], { ...saved, inputValue: 1 });
  assert.equal(extra.quantity.delta, '0.5');
  const [reverse] = review([entry], { ...saved, capture: { purpose: 'reverse' } });
  assert.equal(reverse.quantity.delta, null);
  assert.match(reverse.reason, /反転/);
});

test('incomplete cost settings and mixed entries do not assign costs to the wrong plan', () => {
  const [legacy] = review([entry, add, trim, exit], { ...saved, feeBps: undefined });
  assert.equal(legacy.scenarios[0].cost.delta, null);
  assert.equal(legacy.scenarios[0].net.actual, '5.9');
  const [changed] = review([entry, add, trim, exit], { ...saved, feeBps: 11 });
  assert.equal(changed.scenarios[0].cost.planned, null);
  const [mixed] = review([entry, { ...add, orderId: 'other', planId: null }, trim, exit]);
  assert.equal(mixed.quantity.actual, '0.5');
  assert.match(mixed.reason, /配分できません/);
  assert.deepEqual(mixed.scenarios, []);
});

test('reject ambiguous imported IDs, mismatched scopes and plans saved after the first fill', () => {
  for (const patch of [{ account: 'B' }, { subaccount: '1' }, { symbol: 'BTC' }, { side: 'short' },
    { mode: 'demo' }, { venue: 'pacifica' }, { time: time + 1001 }]) {
    assert.ok(review([entry], { ...saved, ...patch })[0].conflict);
  }
  for (const other of [{ ...add, orderId: 'other' }, { ...add, planId: null }, { ...add, planId: 'other' },
    { ...add, account: 'B' }, { ...add, side: 'sell' }]) {
    assert.ok(review([entry, other]).every((report) => report.conflict));
  }
  const duplicate = { ...entry, id: '5', time: time + 5000 };
  assert.ok(review([entry, add, trim, exit, duplicate]).every((report) => report.conflict));
  const noOrder = review([entry, add].map((e) => ({ ...e, orderId: null })));
  assert.equal(noOrder[0].quantity.actual, '1.5');
});

test('short SOL scenario cost uses the slipped quote amount for a fixed SOL quantity', () => {
  const plan = { ...saved, side: 'short', slippageBps: 100, takeProfitPrice: 90, stopLossPrice: 110 };
  plan.exits = scenario({ ...plan, notional: entryNotional(plan.notional, 'SOL', plan.side, plan.slippageBps) });
  const [short] = review([entry, add, trim, exit].map((e) => ({
    ...e, side: e.side === 'buy' ? 'sell' : 'buy',
  })), plan);
  assert.equal(short.scenarios[0].cost.planned, '0.4788');
  assert.equal(short.scenarios[0].net.actual, '-6.1');
});

test('a plan ID claimed only by a partial or final exit is visible as a conflict on that position', () => {
  const unlinked = { ...entry, planId: null };
  for (const quantity of ['0.25', '0.5']) {
    const result = review([unlinked, { ...trim, quantity, planId: saved.id }]);
    assert.equal(result.length, 1);
    assert.match(result[0].conflict, /決済だけ/);
  }
  const next = { ...entry, id: '5', time: time + 5000, orderId: 'order-b' };
  const both = review([unlinked, { ...exit, quantity: '0.5', planId: saved.id }, next]);
  assert.equal(both.length, 2);
  assert.ok(both.every(row => row.conflict));
});

test('a conflicting plan ID on an exit cannot allocate the full settlement to the entry plan', () => {
  for (const conflicted of [trim, exit]) {
    const events = [entry, add, trim, exit].map((e) => e === conflicted ? { ...e, planId: 'other-plan' } : e);
    const [result] = review(events);
    assert.equal(result.quantity.actual, '1.5');
    assert.deepEqual(result.scenarios, []);
    assert.match(result.reason, /配分できません/);
  }
});
