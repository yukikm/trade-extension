import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMarginArchive, replayMargin } from '../extension/venue-margin-replay.js';

const sample = readFileSync(new URL('../docs/detail/jupiter-margin.md',import.meta.url),'utf8').split('```json')[1].split('```')[0];
const fixture = () => JSON.parse(sample);
const at = 1796083200000, end = at+300000;
const options = {side:'long',notional:'100',compareNotional:'200',holdMinutes:5,exitMode:'time'};
const bracket = {exitMode:'bracket',targetPct:'10',stopPct:'10'};
const parse = a => parseMarginArchive(JSON.stringify(a),'jupiter',a.symbol);
const run = (a,changes={},asOf=end) => replayMargin(parse(a),[at],{...options,...changes},asOf);
const symbols = {
  SOL:'7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz',
  BTC:'5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm',
  ETH:'AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn',
};
const stable = {
  USDC:'G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa',
  USDT:'4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk',
};
function scenario(symbol,collateral) {
  const a = fixture();
  a.symbol = symbol;
  a.custody = symbols[symbol];
  const p = a.positions[0];
  p.collateral = collateral;
  p.collateralCustody = stable[collateral] ?? symbols[collateral];
  if (stable[collateral]) {
    p.side = 'short';
    p.periods[0].liquidationPrice = '118930000';
    p.periods[1].liquidationPrice = p.periods[1].oraclePrice = '118920000';
  }
  return a;
}

test('JLP directional thresholds move with collateral interest and include the exact micro-USD boundary',()=>{
  for (const symbol of Object.keys(symbols)) for (const collateral of [symbol,'USDC','USDT']) {
    const data = scenario(symbol,collateral), p = data.positions[0], {side} = p;
    const result = run(data,{side}), [r] = result.observations;
    assert.deepEqual(result.counts,[{liquidatable:1},{missing:1}]);
    assert.equal(result.matched,0);
    assert.equal(r.leverage,'5');
    assert.equal(r.collateral,collateral);
    assert.deepEqual([r.opening.close,r.event.borrow,r.event.maintenance],['0.07','0.01','1']);
    assert.equal(r.event.threshold,side === 'long' ? '81.08' : '118.92');
    const last = p.periods[1], delta = side === 'long' ? 1n : -1n;
    last.oraclePrice = String(BigInt(last.liquidationPrice)+delta);
    assert.deepEqual(run(data,{side}).counts[0],{noThreshold:1});
    last.oraclePrice = String(BigInt(last.liquidationPrice)-delta);
    assert.deepEqual(run(data,{side}).counts[0],{liquidatable:1});
  }
});

test('JLP USD6 size, independent records, impact rounding and opening shortfall',()=>{
  const data = fixture(), p = data.positions[0], large = structuredClone(p);
  Object.assign(large,{sizeUsd:'200000000',position:'P2',initialUsd:'20000000'});
  for (const r of large.periods) r.position = 'P2';
  large.periods[0].liquidationPrice = '91080000';
  large.periods[1].liquidationPrice = '91090000';
  p.periods[1].oraclePrice = large.periods[1].oraclePrice = '90000000';
  data.positions.push(large);
  const both = run(data);
  assert.deepEqual(both.counts,[{noThreshold:1},{liquidatable:1}]);
  assert.equal(both.paired,1);
  assert.equal(both.observations[1].event.close,'0.16');
  large.initialUsd = '20000001';
  assert.deepEqual(run(data).counts[1],{insufficient:1});
  const last = large.periods[1];
  last.oraclePrice = '90000001';
  last.knownAt = end+1;
  assert.deepEqual(run(data).counts[0],{noThreshold:1});
  assert.deepEqual(run(data,{},end+1).counts,[{missing:1},{missing:1}]);
  last.oraclePrice = '90000000';
  last.knownAt = end;
  assert.deepEqual(run(data,{notional:'100.00000001'}).counts[0],{missing:1});
  assert.equal(run(data,{compareNotional:'100.00'}),null);
  large.position = p.position;
  assert.throws(()=>parse(data));
  // A nonintegral impact rate rounds upward, before the close fee is floored.
  const rounded = fixture();
  for (const r of rounded.positions[0].periods) r.tradeImpactFeeScalar = '1234567890123';
  assert.equal(run(rounded).observations[0].opening.close,'0.07');
});

test('the same JLP oracle publication must agree across sizes even when the custody slots differ',()=>{
  const data = fixture(), large = structuredClone(data.positions[0]);
  Object.assign(large,{sizeUsd:'200000000',position:'P2',initialUsd:'20000000'});
  for (const row of large.periods) row.position = large.position;
  large.periods[0].liquidationPrice = '91080000';
  const last = large.periods[1];
  Object.assign(last,{slot:12,liquidationPrice:'91090000'});
  data.positions.push(large);
  assert.equal(run(data).paired,1,'the same publication may be read from different slots');
  last.oraclePrice = '110000000';
  const conflict = run(data);
  assert.deepEqual(conflict.counts,[{missing:1},{missing:1}]);
  assert.equal(conflict.paired,0);
  assert.deepEqual(conflict.observations,[]);
  last.knownAt = end+1;
  assert.deepEqual(run(data).counts,[{liquidatable:1},{missing:1}]);
  assert.deepEqual(run(data,{},end+1).counts,[{missing:1},{missing:1}]);
  last.oracleSource = 'Another copy of the same publication';
  assert.deepEqual(run(data,{},end+1).counts,[{missing:1},{missing:1}]);
});

test('JLP liquidation and stop in the same update are ambiguous, a prior trigger wins, and the cutoff excludes late corrections',()=>{
  for (const collateral of ['SOL','USDT']) {
    const a = scenario('SOL',collateral), p = a.positions[0], {side} = p;
    const [first,last] = p.periods;
    const check = asOf=>run(a,{...bracket,side},asOf).counts[0];
    assert.deepEqual(check(end-1),{missing:1});
    assert.deepEqual(check(end),{ambiguous:1});
    first.oraclePrice = side === 'long' ? '110000000' : '90000000';
    assert.deepEqual(check(first.knownAt),{observedTarget:1});
    assert.deepEqual(check(end),{observedTarget:1});
    first.oraclePrice = side === 'long' ? '90000000' : '110000000';
    assert.deepEqual(check(end),{observedStop:1});
    last.liquidationPrice = '1';
    assert.deepEqual(check(end),{missing:1});
    last.liquidationPrice = last.oraclePrice;
    p.periods.push({...last,slot:last.slot+1,knownAt:end+100});
    assert.deepEqual(check(end+99),{observedStop:1});
    assert.deepEqual(check(end+100),{missing:1});
  }
});

test('inconsistent, future, stale or missing JLP terms never turn into a normal exit',()=>{
  for (const change of [
    r=>r.sequence++,r=>r.slot++,r=>r.position='P2',r=>r.positionChange='partialLiquidation',
    r=>r.from--,r=>r.effectiveUntil--,r=>r.complete=false,r=>r.rules='',r=>r.source=undefined,
    r=>r.knownAt--,r=>r.knownAt++,r=>r.oracleAt++,r=>r.maxPriceAgeSec--,r=>r.oracleSource='',
    r=>r.oraclePrice='0',r=>r.liquidationPriceSource='',r=>r.liquidationPrice='81080001',
    r=>r.bufferFeeFactor='1',r=>r.tradeImpactFeeScalar='0',r=>r.cumulativeInterestRate='4999',
    r=>r.decreasePositionBps=6,r=>r.maxLeverage='0',r=>r.cumulativeInterestRate=String(2n**128n),
    (_,p)=>p.initialSource='',(_,p)=>p.price='1.0',(_,p)=>p.cumulativeInterestSnapshot='4999',
    (_,p)=>p.initialUsd='1',(_,p)=>delete p.collateralUsd,(_,p)=>delete p.periods[0],
  ]) {
    const data = fixture(), p = data.positions[0];
    // Put the second observation at the very last permitted slot.
    data.deployment.untilSlot = p.periods[1].slot;
    change(p.periods[1],p);
    const result = run(data);
    assert.deepEqual(result.counts[0],{missing:1},String(change));
    assert.deepEqual(result.observations,[],String(change));
  }
  const data = fixture();
  data.positions[0].mode = 'cross';
  assert.deepEqual(run(data).counts[0],{account:1});
});

test('JLP model identity, venue, pool, direction, collateral, and native size are enforced',()=>{
  for (const change of [
    d=>d.program='unknown',d=>d.pool='unknown',d=>d.custody=symbols.ETH,d=>d.commitment='confirmed',
    d=>d.symbol='other',d=>d.modelRevision='other',d=>d.positions[0].side='short',
    d=>d.positions[0].collateralCustody=stable.USDT,d=>d.positions[0].sizeUsd=String(2n**64n),
    d=>d.positions.push({...d.positions[0],position:'P2'}),
  ]) {
    const a = fixture();
    change(a);
    assert.throws(()=>parse(a),String(change));
  }
  assert.throws(()=>parseMarginArchive(sample,'gmtrade','SOL'));
  assert.throws(()=>parseMarginArchive(sample,'jupiter','BTC'));
});
