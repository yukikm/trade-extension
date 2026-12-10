import test from 'node:test';
import assert from 'node:assert/strict';
import { entryNotional, scenario } from '../extension/analysis.js';
import { decimal } from '../extension/decimal.js';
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

test('unquoted JSON rates and exchange receipts preserve the original decimal digits', () => {
  const gross = '3.000000000000000003', rate = '1.000000000000000001';
  const receipt = '-0.10000000000000000001';
  const raw = JSON.stringify({ version: 1, startsFlat: true, events: [entry, {
    ...exit, fee: '1', reportedGross: gross, receiptRaw: receipt,
    cash: { currency: 'USDC', decimals: 6, conversion: { kind: 'fixed', rate, source: 'Fixture' } },
  }] }).replaceAll(/"(3\.000000000000000003|1\.000000000000000001|-0\.10000000000000000001)"/g, '$1');
  const file = parseHistory(raw), close = file.events.at(-1);
  assert.equal(close.reportedGross, gross);
  assert.equal(close.receiptRaw, receipt);
  assert.equal(close.cash.conversion.rate, rate);
  assert.throws(() => parseHistory(raw.replace(gross, gross + '1')), /18/);
  assert.throws(() => parseHistory(raw.replace(rate, '1.0000000000000000000000000000001')), /conversion rate/);
});

test('one matched order uses actual settlement totals and the full original scenarios, without reallocating fees', () => {
  const settlement = { source: 'BULK closed positions', gross: '6.03', fees: '0.12', funding: '-0.02' };
  const [result] = review([entry, add, trim, { ...exit, settlement }]);
  const [win, loss] = result.scenarios;
  assert.deepEqual(win.cost, { planned: '0.52', actual: '0.1', delta: '-0.42' });
  assert.deepEqual(win.net, { planned: '19.48', actual: '5.93', delta: '-13.55' });
  assert.deepEqual(loss.cost, { planned: '0.48', actual: '0.1', delta: '-0.38' });
  assert.deepEqual(loss.net, { planned: '-20.48', actual: '5.93', delta: '26.41' });
  assert.deepEqual(win.attribution, { size: '-5', entry: '-3', exit: '-6', cost: '0.42', residual: '0.03' });
  assert.deepEqual(loss.attribution, { size: '5', entry: '-3', exit: '24', cost: '0.38', residual: '0.03' });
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
  assert.equal(legacy.scenarios[0].attribution, null);
  const [changed] = review([entry, add, trim, exit], { ...saved, feeBps: 11 });
  assert.equal(changed.scenarios[0].cost.planned, null);
  assert.equal(changed.scenarios[0].attribution, null);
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
  assert.deepEqual(short.scenarios[0].attribution, {
    size: '-4.05', entry: '4.5', exit: '-22.65', cost: '0.3788', residual: '0',
  });
});

test('USD and dashboard plans use quote value at the slipped entry and every closing fill', () => {
  const events = [entry, add, { ...trim, price: '102' }, { ...exit, price: '106.8' }];
  for (const unit of ['USD', undefined]) {
    const plan = { ...saved, inputUnit: unit, inputValue: unit && 202, notional: 202, slippageBps: 100 };
    plan.exits = scenario(plan);
    const [report] = review(events, plan);
    assert.deepEqual(report.scenarios[0].attribution, {
      size: '-3.95', entry: '-1.5', exit: '-4.35', cost: '0.4208', residual: '0',
    });
  }
});

test('the effects retain 18-decimal execution prices even when displayed averages round to plan', () => {
  const [report] = review([
    { ...entry, quantity: '2', price: '100.000000000000000001' },
    { ...exit, quantity: '2', price: '110.000000000000000002' },
  ]);
  assert.deepEqual(report.scenarios[0].attribution, {
    size: '0', entry: '-0.000000000000000002', exit: '0.000000000000000004', cost: '0.42', residual: '0',
  });
});

test('effects and explicit residual reconcile exactly to the saved net difference', () => {
  const plan = { ...saved, inputUnit: 'USD', inputValue: 200, slippageBps: 3.5 };
  plan.exits = scenario(plan);
  const [report] = review([
    entry, add, trim,
    { ...exit, price: '106.000000000000000019' },
  ], plan);
  for (const row of report.scenarios) {
    const sum = Object.values(row.attribution).reduce((acc, value) => acc + decimal(value), 0n);
    assert.equal(sum, decimal(row.net.delta));
    assert.notEqual(row.attribution.residual, '0');
  }
});

test('a numeric live notional rounded at multiplication does not fabricate a SOL size change', () => {
  const plan = { ...saved, inputValue: 0.1, entryPrice: 99.2, notional: 0.1 * 99.2,
    capture: { rawQuantity: '0.10' } };
  assert.notEqual(plan.notional, 9.92);
  plan.exits = scenario(plan);
  const [report] = review([{ ...entry, quantity: '0.1' }, { ...exit, quantity: '0.1' }], plan);
  assert.equal(report.scenarios[0].attribution.size, '0');
});

test('an exact USD fill has no size effect even when modeled proceeds need rounding', () => {
  // 0.123456789 SOL at the slipped price of 100.000001 USD.
  const quantity = '0.123456789';
  const notional = 12.345679023456789;
  for (const inputUnit of ['USD', undefined]) {
    const plan = { ...saved, inputUnit, inputValue: inputUnit && notional, notional,
      slippageBps: 0.0001, stopLossPrice: 98.99999999999999 };
    plan.exits = scenario(plan);
    const [result] = review([{ ...entry, quantity, price: '100.000001' }, { ...exit, quantity }], plan);
    for (const row of result.scenarios) {
      assert.equal(row.attribution.size, '0');
      assert.equal(row.attribution.entry, '0');
      const sum = Object.values(row.attribution).reduce((total, value) => total + decimal(value), 0n);
      assert.equal(sum, decimal(row.net.delta));
    }
  }
});

test('a reversal attributes only the closing leg and its share of the fee', () => {
  const [result] = review([entry, { ...exit, quantity: '2', fee: '0.08' }]);
  assert.equal(result.scenarios[0].cost.actual, '0.07');
  assert.deepEqual(result.scenarios[0].attribution, {
    size: '-15', entry: '0', exit: '-2', cost: '0.45', residual: '0',
  });
});

test('unverifiable size, missing exit legs or an altered scenario cannot explain a net difference', () => {
  const events = [entry, add, trim, exit];
  for (const patch of [{ inputValue: 3 }, { inputUnit: 'USD', inputValue: 150 },
    { capture: { rawQuantity: '2.000000000000000001' } },
    { inputUnit: 'BTC' }, { inputUnit: undefined, dataMode: 'live-order', savedAt: time }]) {
    const [report] = review(events, { ...saved, ...patch });
    assert.equal(report.scenarios[0].attribution, null);
    assert.equal(report.scenarios[0].net.delta, '-13.58');
  }
  const [changed] = review(events, { ...saved, exits: { ...saved.exits, stopLoss: -18 } });
  assert.ok(changed.scenarios[0].attribution);
  assert.equal(changed.scenarios[1].attribution, null);
  const [closed] = reconstructPositions(parseHistory({ version: 1, startsFlat: true, events })).closed;
  const incomplete = { ...closed, events: closed.events.filter(e => e.id !== trim.id) };
  const report = compareExecution(incomplete, saved, closed.events.slice(0, 2));
  assert.equal(report.scenarios[0].attribution, null);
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

test('BTC and ETH plans preserve the entered base size with slippage and attribute only matching fills', () => {
  for (const symbol of ['BTC', 'ETH']) {
    const plan = { ...saved, symbol, inputUnit: symbol, slippageBps: 10 };
    const notional = entryNotional(200, symbol, 'long', 10);
    assert.equal(notional, 200 * 1.001);
    plan.exits = scenario({ ...plan, notional });
    const [result] = review([entry, add, trim, exit].map(event => ({ ...event, symbol: symbol + '-USD' })), plan);
    assert.equal(result.quantity.planned, '2');
    assert.equal(result.quantity.delta, '-0.5');
    assert.ok(result.scenarios.every(row => row.attribution));
  }
});

test('saved native limit prices bound entry cost reconstruction and fill attribution', () => {
  const plan = {...saved, limitEntry:true, slippageBps:100};
  plan.exits = scenario(plan);
  const settlement = {source:'BULK closed positions',gross:'6.03',fees:'0.12',funding:'-0.02'};
  const [report] = review([entry,add,trim,{...exit,settlement}],plan);
  for (const row of report.scenarios) {
    assert.ok(row.cost.planned);
    assert.equal(row.attribution.entry,'-3');
  }
});
