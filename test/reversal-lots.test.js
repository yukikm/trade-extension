import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/order-decision.js';
import { guardOrderLot } from '../extension/order-lots.js';

const { acceptedLotQuantity, evaluateOrder } = globalThis.PerpAtlasOrderDecision;
const now = 1000;
const lot = { step: '0.1', unit: 'SOL', rounding: 'floor', observedAt: now - 1, validUntil: now + 1 };
const rules = [{ status: 'active', until: now + 30000 }];

test('only the rounded reversal pauses under either opposing side', () => {
  for (const [position, side] of [['2', 'sell'], ['-2', 'buy']]) {
    for (const [raw, decision, purpose] of [['1', 'pass', 'reduce'], ['1.99999999999999', 'pass', 'reduce'],
      ['2', 'pass', 'close'], ['2.0999999', 'pass', 'close'], ['2.1', 'pause', 'reverse'], ['3', 'pause', 'reverse']]) {
      const quantity = acceptedLotQuantity(raw, lot, 'SOL', now);
      const result = evaluateOrder({ mode: 'net', routeVerified:true, positionFresh:true, operation:'order',
        position, side, quantity, now, rules });
      assert.deepEqual([result.decision, result.purpose], [decision, purpose]);
    }
  }
  for (const [raw, rule, time] of [['0.01',lot,now],['2.01',{...lot,rounding:'exact'},now],['3',lot,lot.validUntil],
    ['3',lot,lot.observedAt-1],['3',{...lot,unit:'BTC'},now],['3',null,now]]) {
    assert.equal(acceptedLotQuantity(raw, rule, 'SOL', time), null);
  }
});

test('cached guard metadata expires from the actual market observation', async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return Response.json([{symbol:'SOL',marketStatus:'active',baseLotsDecimals:2}]);
  };
  const options = { venue:'phoenix', symbol:'SOL', marketId:'SOL', fetcher };
  const first = await guardOrderLot({...options,now});
  assert.equal(first.validUntil, now + 5000);
  assert.deepEqual(await guardOrderLot({...options,now:now+4900}), first);
  assert.equal(calls,1);
});
