import test from 'node:test';
import assert from 'node:assert/strict';
import { compareDirections } from '../extension/direction-comparison.js';

const M = 60_000, H = 60 * M;
const bar = (time, value) => ({ time, open:value, close:value, low:value, high:value, volume:10 });
function sample(moves) {
  const spot = [], perp = [];
  moves.forEach((move, i) => {
    for (let m = 0; m < 60; m += 5) {
      spot.push(bar(i*H + m*M, m === 15 ? 101 : 100));
      perp.push(bar(i*H + m*M, m === 40 ? 100 + move : 100));
    }
  });
  return { spot, perp, side:'long', asOf:moves.length*H, notional:100, holdMinutes:15, feeBps:0, slippageBps:0 };
}
const fill = (v,n=10) => Array(n).fill(v);

test('directions share one signal universe, horizon and exact net amounts', () => {
  const r = compareDirections(sample([2,2,-1,2,2,2,2,2,2,2]));
  assert.equal(r.count,10);
  assert.equal(r.verdict,'long');
  assert.equal(r.long.mean,'1.7');
  assert.equal(r.short.mean,'-1.7');
  assert.equal(r.long.worstDecileMean,'-1');
  assert.deepEqual(r.periods.map(p => p.count), [3,4,3]);
  assert.equal(r.evaluation.forecast,'long');
  assert.equal(r.evaluation.count,3);
  assert.equal(r.evaluation.forecastMean,'2');
  assert.equal(r.evaluation.abstentionRate,0);
  assert.equal(compareDirections(sample(fill(-2))).verdict,'short');
  const down = sample(fill(-2));
  down.spot.filter(r => r.time % H === 15*M).forEach(r => Object.assign(r,bar(r.time,99)));
  assert.equal(compareDirections({...down, side:'short'}).count,10);
});

test('ties, losses on both sides, unsupported exits and sparse periods', () => {
  const flat = sample(fill(0));
  assert.equal(compareDirections(flat).reason,'tie');
  assert.equal(compareDirections({...flat, feeBps:1}).verdict,'wait');
  assert.equal(compareDirections({...flat, exitMode:'bracket'}).reason,'unsupported');
  assert.equal(compareDirections(sample([2,1])).reason,'insufficient');
  assert.equal(compareDirections({...flat,costSchedule:{side:'long'}}).reason,'missing');
});

test('a tied period and a zero-return leader are distinct from a tied overall mean', () => {
  assert.equal(compareDirections(sample([...fill(1,5),...fill(-1,5)])).reason,'tie');
  const partlyTied = compareDirections(sample([...fill(0,3),...fill(2,7)]));
  assert.equal(partlyTied.reason,'periodTie');
  assert.equal(partlyTied.verdict,'uncertain');
  for (const move of [1,-1]) {
    const even = compareDirections({...sample(fill(move)),carryBpsPerHour:400});
    assert.equal(even[move > 0 ? 'long' : 'short'].mean,'0');
    assert.equal(even[move > 0 ? 'short' : 'long'].mean,'-2');
    assert.equal(even.verdict,'uncertain');
    assert.equal(even.reason,'breakEven');
  }
});

test('one missing price prevents a directional claim and cannot be backfilled by a late correction', () => {
  const options = sample(fill(2));
  const unavailable = options.perp.find(r => r.time === H + 40*M);
  unavailable.availableAt = unavailable.time + 5*M + 1;
  const r = compareDirections(options);
  assert.equal(r.count,9);
  assert.equal(r.missing,1);
  assert.equal(r.reason,'missing');
  assert.equal(r.verdict,'uncertain');
  assert.equal(r.evaluation.forecast,'uncertain');
  assert.equal(r.evaluation.abstentionRate,1);
  assert.equal(r.evaluation.disagreementRate,1);
  assert.equal(r.evaluation.forecastMean,null);
});

test('period reversals withhold a direction and held-out prices never change a frozen forecast', () => {
  const flip = compareDirections(sample([...fill(1,7),...fill(-5,3)]));
  assert.equal(flip.reason,'reversal');
  assert.equal(flip.evaluation.forecast,'long');
  assert.equal(flip.evaluation.baseline,'long');
  assert.equal(flip.evaluation.forecastMean,'-5');
  const unstable = compareDirections(sample([...fill(-1,3),...fill(2,7)]));
  assert.equal(unstable.evaluation.forecast,'uncertain');
  assert.equal(unstable.evaluation.baseline,'long');
  assert.equal(unstable.evaluation.abstentionRate,1);
  assert.equal(unstable.evaluation.disagreementRate,1);
});

test('direction-specific funding reverses a gross ranking without altering sample selection', () => {
  const options = sample(fill(1));
  const result = compareDirections({...options, directionCosts:{
    long:{ carryBpsPerHour:800, notional:1, signalSide:'short' },
    short:{ carryBpsPerHour:-800, holdMinutes:5 },
  }});
  assert.equal(result.count,10);
  assert.equal(result.long.mean,'-1');
  assert.equal(result.short.mean,'1');
  assert.equal(result.verdict,'short');
});

test('future, late and forming spot values do not change the comparison', () => {
  const opts = sample(fill(1)), expected = compareDirections(opts);
  opts.spot.push({...bar(15*M,1), availableAt:20*M + 1},bar(opts.asOf,1));
  opts.perp.push(bar(opts.asOf,5000));
  assert.deepEqual(compareDirections(opts),expected);
});

test('the held-out similarity reference is frozen before the last 30%, even when the live regime changes', () => {
  const spot = [], perp = [];
  for (let i = 0; i < 100; i++) {
    const time = i * 5*M;
    spot.push({...bar(time, 100), close:101, high:102, low:99});
    perp.push(bar(time,100 + i));
  }
  const options = {spot, perp, signalMode:'similar', asOf:500*M,
    notional:100, holdMinutes:15, slippageBps:0, feeBps:0};
  const a = compareDirections(options);
  assert.equal(a.verdict,'long');
  assert.equal(a.evaluation.forecast,'long');
  assert.equal(a.evaluation.count,23);
  spot.at(-1).close = 99;
  const b = compareDirections(options);
  assert.equal(b.verdict,'uncertain');
  assert.deepEqual(b.evaluation,a.evaluation);
  for (const tail of [[], [{...spot.at(-1), availableAt:options.asOf+1}]]) {
    const missing = compareDirections({...options,spot:[...spot.slice(0,-1),...tail]});
    assert.equal(missing.verdict,'uncertain');
    assert.deepEqual(missing.periods.map(p => p.start),a.periods.map(p => p.start));
    assert.deepEqual(missing.evaluation,a.evaluation);
  }
});

test('old spot history first received in the holdout cannot extend the training window', () => {
  const options = sample(fill(1,11));
  options.spot = options.spot.filter(row => row.time >= H);
  const original = compareDirections(options);
  assert.equal(original.periods[2].start,8*H + 20*M);
  assert.equal(original.evaluation.forecast,'long');
  assert.equal(original.evaluation.abstentionRate,0);
  // The first newly observed bar, then a backfill of all twelve, and a
  // correction to the original first candle arrive well after the split.
  const backfill = sample([1]).spot.map(row => ({...row,availableAt:10*H}));
  const revision = {...bar(H,99),availableAt:10*H};
  for (const extra of [[backfill[0]],backfill,[revision,...backfill]]) {
    assert.deepEqual(compareDirections({...options,spot:[...extra,...options.spot]}),original);
  }
});

test('missing or delayed threshold observations at the edge do not shorten training', () => {
  const options = sample([1,1,1,-1,-1,-1,4,2,2,2]);
  const original = compareDirections(options);
  assert.equal(original.evaluation.forecast,'long');
  assert.equal(original.evaluation.count,3);
  const edge = 9 * H + 15 * M;
  const early = options.spot.filter(b => b.time < edge);
  const late = options.spot.filter(b => b.time >= edge).map(b => ({...b,availableAt:options.asOf+1}));
  for (const spot of [early, [...early,...late]]) {
    const actual = compareDirections({...options, spot});
    assert.deepEqual(actual.periods.slice(0,2),original.periods.slice(0,2));
    assert.equal(actual.evaluation.forecast,original.evaluation.forecast);
    assert.equal(actual.evaluation.baseline,original.evaluation.baseline);
    assert.equal(actual.evaluation.count,2);
    assert.equal(actual.reason,'missing');
    assert.equal(actual.missing,1);
  }
});

import { assistanceInput, assistanceSpec, validAssistance } from '../extension/assistance-contract.js';
import { directionLabel } from '../extension/direction-view.js';
test('only the checked directional conclusion and its counterpoint can be returned in either language', () => {
  for (const locale of ['ja','en']) for (const verdict of ['long','short','wait','uncertain']) {
    const payload = assistanceInput('direction', {long_net:1,short_net:-2,holdout_count:2,verdict},locale);
    const spec = assistanceSpec(payload);
    const response = {focus:spec.focus[0],evidence:spec.required,caveat:spec.caveat[0],next:spec.next[0]};
    assert.ok(validAssistance(payload,response));
    assert.ok(validAssistance(payload,{...response,focus:spec.focus[1]}));
    assert.equal(validAssistance(payload,{...response,focus:'order_now'}),false);
    assert.equal(validAssistance(payload,{...response,evidence:payload.facts.slice(0,3)}),false);
    assert.equal(assistanceSpec({...payload,facts:[...payload.facts.slice(0,3),'untrusted']}),null);
    assert.match(directionLabel({verdict,reason:'tie'}),/差/);
  }
});
