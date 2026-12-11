import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import '../extension/order-decision.js';
import '../extension/position-cap.js';

const version = readFileSync('lean-toolchain', 'utf8').trim().split(':v')[1];
assert.ok(execFileSync('lean', ['--version'], { encoding:'utf8' }).includes('version ' + version + ','));
function vectors(name) {
  const file = 'verification/' + name + '.lean';
  assert.doesNotMatch(readFileSync(file, 'utf8'), /\b(sorry|admit|axiom|unsafe)\b/);
  const out = execFileSync('lean', ['-DwarningAsError=true', '--run', file],
    { encoding:'utf8', maxBuffer:64 * 1024 * 1024 });
  const rows = out.trim().split('\n').map(row => row.split(','));
  assert.ok(rows.length > 0);
  console.log(name + ' · Lean ' + version + ' · ' + rows.length + ' vectors');
  return rows;
}

const { positionCapBounds, transitionPositionCap } = globalThis.PerpAtlasPositionCap;
const seen = new Set();
for (const row of vectors('PositionCap')) {
  assert.equal(row.length, 15);
  const [position, cap, buy, sell, side, remaining, action, quantity, allowed, legacy, upper, lower,
    nextPosition, nextBuy, nextSell] = row;
  const orders = [{ id:'target', side, remaining }];
  if (buy !== '0') orders.push({ id:'b', side:'buy', remaining:buy });
  if (sell !== '0') orders.push({ id:'s', side:'sell', remaining:sell });
  const state = { position, cap, step:'1', orders };
  const result = positionCapBounds(state);
  assert.deepEqual([String(result.allowed), String(result.legacyAllowed), result.upper, result.lower],
    [allowed, legacy, upper, lower], row.join(','));
  const next = transitionPositionCap(state, { id:'target', action, quantity });
  const total = side => String(next.orders.reduce((n,o) => n + (o.side === side ? BigInt(o.remaining) : 0n), 0n));
  assert.deepEqual([next.position, total('buy'), total('sell')], [nextPosition, nextBuy, nextSell], row.join(','));
  if (result.allowed) assert.equal(positionCapBounds(next).allowed, true);
  if (row.join(',') === '8,10,2,0,buy,2,fill,2,false,true,12,8,10,2,0') seen.add('example');
  seen.add(side + '-' + action);
}
assert.ok(seen.has('example'));
for (const side of ['buy','sell']) for (const action of ['partial','fill','cancel','amend'])
  assert.ok(seen.has(side + '-' + action));

import { createHash } from 'node:crypto';
import '../extension/i18n-core.js';
import '../extension/position-proof.js';
const { model, code } = globalThis.PerpAtlasPositionProof;
function checkRevision(path, label) {
  const hash = createHash('sha256').update(readFileSync(path)).digest('hex').slice(0,12);
  assert.ok(label.includes(hash), 'Recheck model assumptions and update reference for ' + path + ' (' + hash + ')');
}
checkRevision('verification/PositionCap.lean', model);
checkRevision('extension/position-cap.js', code);
checkRevision('extension/order-decision.js', code);

import { priceIndex as cutoffIndex, replay as cutoffReplay } from '../extension/analysis.js';
{
  // Decision at 10:20, fixed entry at 10:25, exit at 10:40. Changing
  // only later observations may change settlement, never the already issued order.
  const m = 60000, t = 600 * m;
  const candle = (i, p) => ({ time:t + i*5*m, open:p, close:p, low:p, high:p, volume:1 });
  const input = { notional:100, holdMinutes:15, thresholdPct:1, asOf:t + 50*m, feeBps:0, slippageBps:0,
    spot:[0,1,2,3].map(i => candle(i,i===3 ? 102 : 100)),
    perp:Array.from({length:10},(_,i) => candle(i, 100)) };
  const original = cutoffReplay(input);
  const later = cutoffReplay({ ...input,
    spot:[...input.spot, {...candle(3,95),availableAt:t + 20*m+1}],
    perp:input.perp.map((bar,i)=> i===8 ? candle(i,103) : bar) });
  assert.equal(original.orderSignals.length,1);
  assert.deepEqual(original.orderSignals,later.orderSignals);
  assert.equal(original.cases[0].net,0);
  assert.equal(later.cases[0].net,3);
  const deferred = [...input.spot.slice(0,3), {...input.spot[3],availableAt:t + 20*m+1}];
  assert.equal(cutoffReplay({...input,spot:deferred}).orderSignals.length,0);
  const early = {...candle(0,103),availableAt:t+m};
  assert.equal(cutoffIndex([early],input.asOf).get(t,t+2*m),null);
}

import { signalAt } from '../extension/analysis.js';
{
  // The generated series has a fixed open of 100 and twelve previous volume
  // observations of 10. The Lean comparison specializes these two constants.
  const minute = 60_000, time = 620 * minute;
  const bar = (start, stamp, close, volume) => ({time:start*minute,availableAt:stamp*minute,
    open:100,high:Math.max(close,100),low:Math.min(close,100),close,volume});
  const previous = Array.from({length:12}, (_,i) => bar(555+i*5,560+i*5,100,10));
  const cases = vectors('NoLookahead');
  assert.equal(cases.length,360);
  const enteredBudgets = new Set();
  for (const row of cases) {
    const [stamp, correction, price, volume, budget, selected, enter, similar, size, entryTime] = row;
    const spot = [...previous, bar(615,+stamp,102,10), bar(615,+correction,+price,+volume)];
    const index = cutoffIndex(spot,630*minute);
    const threshold = signalAt(index,time,null,1,1)?.match ?? false;
    const match = signalAt(index,time,{move:1,volumeRatio:1},1,1)?.match ?? false;
    const sim = cutoffReplay({spot,perp:[bar(625,630,100,10)],thresholdPct:1,notional:+budget,asOf:630*minute});
    if (sim.orderSignals.length) enteredBudgets.add(sim.current.notional);
    assert.deepEqual([index.get(615*minute,time)?.close ?? 0, threshold, match,
      sim.orderSignals.length ? sim.current.notional : 0, sim.orderSignals[0]?.entryTime ?? time+5*minute],
      [+selected, enter==='true', similar==='true', +size, +entryTime*minute], row.join(','));
  }
  assert.deepEqual(enteredBudgets, new Set([1,100,317]));
}

// The model starts after ticket/lot verification. Only known exit-only
// take-profit and stop-loss routes are normalized to reduceOnly.
{
  const { evaluateOrder, acceptedLotQuantity } = globalThis.PerpAtlasOrderDecision;
  const active = { status:'active', until:100 };
  const unknown = { status:'unknown' };
  const rules = { inactive:[{status:'inactive'}], unknown:[unknown], active:[active], mixed:[unknown,active] };
  const routes = {
    unverified:{routeVerified:false}, stale:{positionFresh:false}, unsupported:{operation:'unsupported'},
    cancel:{operation:'cancel'}, reduceOnly:{operation:'reduceOnly'}, takeProfit:{operation:'reduceOnly'},
    stopLoss:{operation:'reduceOnly'}, order:{}, replace:{operation:'replace'},
    openLong:{mode:'hedge', leg:'long', effect:'open'}, openShort:{mode:'hedge', leg:'short', effect:'open'},
    closeLong:{mode:'hedge', leg:'long', effect:'close'}, closeShort:{mode:'hedge', leg:'short', effect:'close'},
    noLeg:{mode:'hedge', effect:'close'},
  };
  const examples = new Set();
  const guardRows = vectors('Guard');
  assert.equal(guardRows.length, 5040);
  for (const row of guardRows) {
    assert.equal(row.length, 8);
    const [label, position, quantity, side, now, state, purpose, decision] = row;
    assert.ok(Object.hasOwn(routes, label) && (state === 'invalid' || Object.hasOwn(rules, state)));
    const order = { routeVerified:true, positionFresh:true, operation:'order', mode:'net',
      ...routes[label], position, quantity, side, now:Number(now), rules:rules[state] };
    const result = evaluateOrder(order);
    assert.deepEqual([result.purpose, result.decision], [purpose, decision], row.join(','));
    examples.add(row.join(','));
  }
  for (const row of [
    'order,2,1,sell,99,active,reduce,pass', 'order,2,2,sell,99,active,close,pass',
    'order,2,3,sell,99,active,reverse,pause', 'order,2,3,sell,100,active,reverse,unknown',
    'order,2,3,sell,101,active,reverse,unknown', 'noLeg,2,1,sell,99,active,unknown,unknown',
    'cancel,2,3,sell,99,active,cancel,pass', 'reduceOnly,2,3,sell,99,active,reduceOnly,pass',
    'takeProfit,2,3,sell,99,active,reduceOnly,pass', 'stopLoss,2,3,sell,99,active,reduceOnly,pass',
  ]) assert.ok(examples.has(row), row);
  // The parser is tested separately from the integer-lot proof. Unknown or
  // expired lot assumptions must never convert an oversized raw size into an entry.
  const lot = { unit:'SOL', step:'0.1', observedAt:90, validUntil:100, rounding:'exact' };
  const check = (raw, terms, at) => evaluateOrder({
    routeVerified:true, positionFresh:true, operation:'order', mode:'net', side:'sell', position:'2',
    quantity:acceptedLotQuantity(raw, terms, 'SOL', at), now:at, rules:[{status:'active', until:150}],
  });
  assert.equal(check('2.01', lot, 99).decision, 'unknown');
  assert.equal(check('2.01', {...lot, rounding:'floor'}, 99).purpose, 'close');
  assert.equal(check('2.1', lot, 99).decision, 'pause');
  assert.equal(check('2.1', lot, 100).decision, 'unknown');
}

const guardLabel = readFileSync('extension/control-lab.js','utf8').match(/Guard v1 · [a-f0-9]+ · order-decision.js [a-f0-9]+/)?.[0];
checkRevision('verification/Guard.lean',guardLabel);
checkRevision('extension/order-decision.js',guardLabel);
