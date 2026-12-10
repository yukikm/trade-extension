import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRules, evaluateOrder } from '../extension/order-control.js';
const now = Date.parse('2026-12-08T12:00Z');
const order = {
  now,
  routeVerified: true,
  positionFresh: true,
  mode: 'net',
  position: '2',
  side: 'sell',
  quantity: '3',
  operation: 'order',
  rules: [{ label: '待機', status: 'active', until: now + 1000 }],
};
const decision = (overrides) => evaluateOrder({ ...order, ...overrides });
test('closed-position daily rule keeps GMTrade precision, latches on recovery and handles uncertain ties', () => {
  const daily = cashflows => evaluateRules({ now, dailyLimit:'1', dailyBasis:'closed-positions',
    dailyComplete:true, cashflows })[0];
  const cashflows = [
    {time:now - 2, amount:'-0.99999999999999999999'},
    {time:now - 1, amount:'-0.00000000000000000001'},
    {time:now, amount:'10'},
  ];
  assert.equal(daily(cashflows).time, now - 1);
  assert.equal(daily(cashflows.slice(0,1)).status,'inactive');
  assert.equal(daily(cashflows.map(r => ({...r, time:now}))).status,'unknown');
});
test('net mode includes the exact new exposure on a reversal, reductions always pass', () => {
  for (const [quantity, result, purpose] of [
    ['1', 'pass', 'reduce'],
    ['2.000', 'pass', 'close'],
    ['2.000000000000000001', 'pause', 'reverse'],
  ]) {
    assert.equal(decision({ quantity }).purpose, purpose);
    assert.equal(decision({ quantity }).decision, result);
  }
  assert.equal(decision({ operation: 'replace' }).decision, 'pause');
  assert.equal(decision({ operation: 'cancel', quantity: undefined, positionFresh: false }).decision, 'pass');
  assert.equal(decision({ operation: 'reduceOnly' }).decision, 'pass');
  assert.equal(decision({ position: 0 }).purpose, 'open');
  assert.equal(decision({ position: '-2' }).purpose, 'increase');
});
test('stale, malformed, ambiguous or unverified orders pass with a reason', () => {
  for (const overrides of [
    { routeVerified: false },
    { positionFresh: false },
    { quantity: NaN },
    { quantity: 0 },
    { position: '' },
    { mode: 'hedge' },
    { operation: 'typo' },
    { side: '?' },
  ])
    assert.equal(decision(overrides).decision, 'unknown');
  assert.equal(decision({ rules: [] }).decision, 'pass');
  assert.equal(decision({ rules: [{ status: 'unknown' }] }).decision, 'unknown');
});
test('hedge mode requires a known leg and effect', () => {
  const hedge = { mode: 'hedge', leg: 'short', effect: 'open', position: '0' };
  assert.equal(decision(hedge).decision, 'pause');
  assert.equal(decision({ ...hedge, leg: 'long', effect: 'close', position: '4' }).decision, 'pass');
  assert.equal(decision({ ...hedge, leg: 'long', effect: 'close', position: '2' }).decision, 'unknown');
});
test('daily trigger latches until next local day and the wait can cross midnight', () => {
  const hit = Date.parse('2026-12-08T14:50Z');
  const midnight = Date.parse('2026-12-08T15:00Z');
  const input = {
    dailyLimit: '100',
    lossThreshold: '100',
    cooldownMs: 1800000,
    timeZone: 'Asia/Tokyo',
    cashflows: [
      { time: hit, amount: '-100' },
      { time: hit + 1, amount: '90' },
    ],
    closes: [{ time: hit, pnl: '-100' }],
    dailyComplete: true,
    closesComplete: true,
  };
  const before = evaluateRules({ ...input, now: midnight - 1 });
  assert.deepEqual(
    before.map((r) => r.status),
    ['active', 'active']
  );
  assert.equal(before[0].until, midnight);
  assert.deepEqual(
    evaluateRules({ ...input, now: midnight }).map((r) => r.status),
    ['inactive', 'active']
  );
  assert.deepEqual(
    evaluateRules({ ...input, now: hit + 1800000 }).map((r) => r.status),
    ['inactive', 'inactive']
  );
});
test('known waiting activation is sufficient when another rule has incomplete evidence', () => {
  const rules = evaluateRules({
    now,
    dailyLimit: '100',
    dailyComplete: false,
    lossThreshold: '25',
    cooldownMs: 10000,
    closes: [{ time: now - 10, pnl: '-30' }],
    closesComplete: false,
  });
  assert.deepEqual(
    rules.map((r) => r.status),
    ['unknown', 'active']
  );
  assert.equal(decision({ rules }).decision, 'pause');
  assert.equal(decision({ rules, now: now + 10000 }).decision, 'unknown');
  assert.deepEqual(evaluateRules({ now }), []);
});
test('ambiguous simultaneous movements, invalid zones, and missing amounts do not establish activation', () => {
  const input = {
    now,
    dailyLimit: 100,
    dailyComplete: true,
    cashflows: [
      { time: now, amount: -120 },
      { time: now, amount: 50 },
    ],
  };
  assert.equal(evaluateRules(input)[0].status, 'unknown');
  assert.equal(evaluateRules({ ...input, timeZone: 'Invalid/Zone' })[0].status, 'unknown');
  assert.equal(evaluateRules({ ...input, cashflows: [{ time: now, amount: null }] })[0].status, 'unknown');
});
test('daily deadline follows the DST day length', () => {
  const t = Date.parse('2026-03-08T05:01Z');
  const [rule] = evaluateRules({
    now: t,
    timeZone: 'America/New_York',
    dailyLimit: 1,
    dailyComplete: true,
    cashflows: [{ time: t, amount: '-1' }],
  });
  assert.equal(rule.until, Date.parse('2026-03-09T04:00Z'));
});
