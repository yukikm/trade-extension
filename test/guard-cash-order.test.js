import test from 'node:test';
import assert from 'node:assert/strict';
import {prefixBounds} from '../extension/guard-cash-order.js';

function interleavings(streams,budget) {
  const index = streams.map(() => 0), possible = new Set(), clear = new Set();
  let worst = 0n, best;
  function visit(balance,low) {
    let done = true;
    for (const [i,stream] of streams.entries()) {
      const row = stream[index[i]];
      if (!row) continue;
      done = false;
      (low + budget <= 0n ? possible : clear).add(row);
      index[i]++;
      const next = balance + row.amount;
      visit(next,next < low ? next : low);
      index[i]--;
    }
    if (done) {
      if (low < worst) worst = low;
      if (best == null || low > best) best = low;
    }
  }
  visit(0n,0n);
  return {worst,best,possible,clear};
}

test('cash bounds and states before each individual check agree with exhaustive native-order interleavings', () => {
  const pairs = [-4n,-1n,0n,2n,5n].flatMap(a=>[-4n,-1n,0n,2n,5n].map(b=>[a,b]));
  for (const a of pairs) for (const b of pairs) for (const c of [[-3n,1n],[3n,-2n]]) {
    const streams = [a,b,c].map(s=>s.map(amount=>({amount})));
    const actual = prefixBounds(streams,3n), oracle = interleavings(streams,3n);
    assert.deepEqual([actual.worst,actual.best],[oracle.worst,oracle.best]);
    for (const row of streams.flat()) {
      assert.equal(row.mustHitBefore,!oracle.clear.has(row));
      assert.equal(row.canHitBefore,oracle.possible.has(row));
    }
  }
});

test('large simultaneous independent histories are evaluated without enumerating orders', () => {
  const streams = Array.from({length:100},()=>Array.from({length:100},(_,i)=>({amount:i%2 ? 10n : -4n})));
  const {worst,best,total} = prefixBounds(streams,3n);
  assert.deepEqual([worst,best,total],[-400n,-4n,30000n]);
  assert.ok(streams.every(s=>!s[0].mustHitBefore && s[1].mustHitBefore));
});
