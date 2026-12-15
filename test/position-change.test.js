import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/order-decision.js';
import '../extension/position-change.js';

const { calculate, fullClose } = globalThis.PerpAtlasPositionChange;
const base = {
  heldSide:'long', held:'2', basis:'100', orderSide:'short', order:'3',
  reference:'110', fee:'100', slip:'100', execution:'net',
};
const scenario = overrides => calculate({ ...base, ...overrides });

test('full close only needs the holding, quote and costs, regardless of the draft order', () => {
  const holding = { heldSide:'short', held:'2.000000000000000001', basis:'101', reference:'100', fee:'0', slip:'0' };
  const expected = { type:'close', closed:holding.held, remaining:'0', added:'0', price:'100', gross:holding.held,
    closingFee:'0', realized:holding.held, openingNotional:'0', openingFee:'0' };
  assert.deepEqual(fullClose(holding), expected);
  assert.deepEqual(fullClose({ ...base, ...holding }), expected);
  assert.equal(fullClose(base).type, 'close');
  assert.equal(fullClose(base).realized, '15.622');
  for (const key of Object.keys(holding)) assert.ok(fullClose({ ...holding, [key]:'' }).reason, key);
});

test('only a matching limit side removes full-close slippage', () => {
  assert.equal(fullClose(base, 'short').price, '110');
  assert.equal(fullClose(base, 'long').price, '108.9');
  const short = { ...base, heldSide:'short' };
  assert.equal(fullClose(short, 'long').price, '110');
  assert.equal(fullClose(short, 'short').price, '111.1');
});

test('a reversal separates the fee on the realized leg from new exposure', () => {
  assert.deepEqual(scenario(), {
    type:'reverse', closed:'2', remaining:'0', added:'1', price:'108.9',
    gross:'17.8', closingFee:'2.178', realized:'15.622',
    openingNotional:'108.9', openingFee:'1.089',
  });
});

test('a short buys back at an adverse price and pays fees only on the closed part', () => {
  assert.deepEqual(scenario({ heldSide:'short', orderSide:'long', order:'.5', execution:'reduceOnly' }), {
    type:'reduce', closed:'0.5', remaining:'1.5', added:'0', price:'111.1',
    gross:'-5.55', closingFee:'0.5555', realized:'-6.1055',
    openingNotional:'0', openingFee:'0',
  });
  const reverse = scenario({ heldSide:'short', orderSide:'long', reference:90 });
  assert.equal(reverse.realized, '16.382');
  assert.equal(reverse.openingNotional, '90.9');
});

test('exact decimal comparisons distinguish partial, full and reversed positions', () => {
  const exact = scenario({ order:'2.000000000000000000', execution:'reduceOnly' });
  assert.equal(exact.type, 'close');
  assert.equal(exact.added, '0');
  assert.equal(exact.remaining, '0');
  const before = scenario({ order:'1.999999999999999999' });
  assert.equal(before.type, 'reduce');
  assert.equal(before.remaining, '0.000000000000000001');
  const after = scenario({ order:'2.000000000000000001' });
  assert.equal(after.type, 'reverse');
  assert.equal(after.added, '0.000000000000000001');
  assert.equal(after.openingFee, '0.000000000000000001089');
});

test('missing information, unsupported actions and oversize reduce-only never produce an estimate', () => {
  for (const key of Object.keys(base)) assert.ok(scenario({ [key]:'' }).reason, key);
  for (const order of [null, true, -1, 0, '1e3', '1.0000000000000000001', '1000000001', Infinity])
    assert.deepEqual(scenario({ order }), { reason:'amount' });
  assert.deepEqual(scenario({ heldSide:'short' }), { reason:'add' });
  assert.deepEqual(scenario({ execution:'reduceOnly' }), { reason:'oversize' });
  for (const cost of [-1, 100.01, NaN, null]) {
    assert.deepEqual(scenario({ fee:cost }), { reason:'cost' });
    assert.deepEqual(scenario({ slip:cost }), { reason:'cost' });
  }
});
