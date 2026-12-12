import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMarginArchive, replayMargin } from '../extension/venue-margin-replay.js';

const sample = readFileSync(new URL('../docs/detail/venue-margin.md',import.meta.url),'utf8').split('```json')[1].split('```')[0];
const fixture = () => JSON.parse(sample);
const at = 1796083200000, end = at+300000;
const draft = {side:'long',notional:'100',compareNotional:'200',holdMinutes:5,exitMode:'time'};
const bracket = {exitMode:'bracket',targetPct:'10',stopPct:'10'};
function run(data,options={},asOf=end) {
  const archive = parseMarginArchive(JSON.stringify(data),data.venue,data.symbol);
  return replayMargin(archive,[at],{...draft,...options},asOf);
}
function continuous(data) {
  const [pos] = data.positions;
  const [open,next] = pos.periods;
  const row = structuredClone(open);
  Object.assign(row,{from:next.from,until:end,sequence:13,knownAt:end});
  for (const leg of row.legs) leg.at = next.from;
  pos.periods[1] = row;
  return row;
}
function marked(row,mark) {
  row.legs[0].mark = row.legs[0].notionalUsd = String(mark);
  row.grossUsd = String(mark+40);
}
function otherLoss(row,pnl,equity) {
  row.legs[1].pnlUsd = pnl;
  row.equityUsd = equity;
}

test('observed partial reduction, before/after equity and fee are separate from an exit and respect publication',()=>{
  const data = fixture();
  const result = run(data), [r] = result.observations;
  assert.deepEqual(result.counts,[{partial:1},{missing:1}]);
  assert.equal(result.matched,0);
  assert.equal(r.opening.leverage,'5');
  assert.equal(r.event.otherPnl,'-2');
  assert.equal(r.event.otherMaintenance,'3');
  const [part] = r.partials;
  assert.deepEqual([part.before.quantity,part.after.quantity,part.before.equity,part.after.equity,part.fee],['1','0.6','28','17','1']);
  assert.deepEqual(run(data,bracket).counts[0],{ambiguous:1});
  assert.deepEqual(run(data,{},end-1).counts[0],{missing:1});
  assert.deepEqual(run(data,{},end-1).observations,[]);
  const [pos] = data.positions;
  const last = pos.periods[1];
  pos.periods.push({...last,knownAt:end+1});
  assert.deepEqual(run(data).counts[0],{partial:1});
  assert.deepEqual(run(data,{},end+1).counts[0],{missing:1});
});

test('other positions move equity across the exact maintenance boundary without inferring liquidation',()=>{
  const data = fixture(), row = continuous(data);
  for (const [pnl,equity,expected] of [
    ['-21.99999999999999999999','8.00000000000000000001','observed'],
    ['-22','8','boundary'],['-22.00000000000000000001','7.99999999999999999999','below'],
  ]) {
    otherLoss(row,pnl,equity);
    assert.deepEqual(run(data).counts[0],{[expected]:1});
    assert.equal(run(data).matched,0);
  }
  marked(row,110);
  assert.deepEqual(run(data,bracket).counts[0],{ambiguous:1});
  otherLoss(row,'-2','28');
  for (const [side,outcomes] of [['long',['observedTarget','observedStop']],['short',['observedStop','observedTarget']]]) {
    data.positions[0].side = side;
    for (const state of data.positions[0].periods) state.legs[0].side = side;
    [110,90].forEach((mark,i)=>{
      marked(row,mark);
      assert.deepEqual(run(data,{...bracket,side}).counts[0],{[outcomes[i]]:1});
    });
  }
});

test('two sizes use independent account records and initial requirements',()=>{
  const data = fixture();
  continuous(data);
  const p = structuredClone(data.positions[0]);
  p.account = 'B';
  p.sizeUsd = '200';
  for (const r of p.periods) {
    r.account = 'B';
    for (const leg of r.legs) leg.account = 'B';
    Object.assign(r.legs[0],{quantity:'2',notionalUsd:'200'});
    Object.assign(r,{grossUsd:'240',initialUsd:'29'});
  }
  data.positions.push(p);
  const result = run(data);
  assert.equal(result.paired,1);
  assert.equal(result.matched,0);
  assert.deepEqual(result.counts,[{observed:1},{openingShortfall:1}]);
  p.periods[0].initialUsd = '28';
  assert.deepEqual(run(data).counts[1],{boundary:1});
  p.account = 'A';
  assert.throws(()=>run(data));
});

test('a stale, incomplete or mismatched leg, risk setting, chronology or receipt withholds the entire observation',()=>{
  for (const change of [
    row=>row.legs.pop(), row=>row.legs[1].at--,row=>row.legs[1].account='B',row=>row.legs[1].id='P1',
    row=>row.legs[0].symbol='BTC',row=>row.legs[0].side='short',row=>row.legs[1].maintenanceUsd='0',
    row=>row.legs[1].pnlUsd='0',row=>row.legs[0].mark='99',row=>row.grossUsd='40',row=>row.initialUsd='3',
    row=>row.complete=false,row=>row.rules='',row=>row.effectiveUntil--,row=>row.sequence++,row=>row.from++,
    row=>row.knownAt=null,row=>row.knownAt--,row=>row.positionChange='none',row=>delete row.receipt,
    row=>row.receipt.at--,row=>row.receipt.account='B',row=>row.receipt.position='P2',
    row=>row.receipt.beforeQuantity='2',row=>row.receipt.afterQuantity='1',row=>delete row.receipt.feeUsd,
    row=>row.receipt.feeUsd='-1',row=>row.receipt.source='',row=>row.receipt.id='',
  ]) {
    const data = fixture();
    change(data.positions[0].periods[1]);
    assert.deepEqual(run(data).counts[0],{missing:1},String(change));
    assert.deepEqual(run(data).observations,[],String(change));
  }
});

test('only the selected venue, asset and observed conversion can supply account evidence',()=>{
  for (const venue of ['bulk','pacifica','phoenix']) for (const symbol of ['SOL','BTC','ETH']) {
    const data = fixture();
    Object.assign(data,{venue,symbol,quote:venue==='bulk'?'USD':'USDC'});
    for (const row of data.positions[0].periods) {
      row.legs[0].symbol = symbol;
      row.legs[1].symbol = symbol === 'BTC' ? 'ETH' : 'BTC';
      if (venue !== 'bulk') row.fxSource = 'Synthetic conversion';
    }
    assert.deepEqual(run(data).counts[0],{partial:1});
    assert.throws(()=>parseMarginArchive(JSON.stringify(data),'jupiter',symbol));
    assert.throws(()=>parseMarginArchive(JSON.stringify(data),venue,'OTHER'));
    const last = data.positions[0].periods[1];
    last.usdPerUnit = '0.99';
    assert.deepEqual(run(data).counts[0],{missing:1});
    last.legs[0].notionalUsd = '53.46';
    last.grossUsd = '93.46';
    if (venue !== 'bulk') {
      assert.deepEqual(run(data).counts[0],{partial:1});
      delete last.fxSource;
    }
    assert.deepEqual(run(data).counts[0],{missing:1});
  }
});

test('a finer mark update can separate a stop from a later partial and preserve the remaining quantity',()=>{
  const data = fixture(), pos = data.positions[0];
  const [open,after] = pos.periods;
  const middle = structuredClone(open);
  const tick = open.from+60000;
  open.until = open.knownAt = tick;
  middle.from = tick;
  middle.sequence++;
  for (const leg of middle.legs) leg.at = tick;
  marked(middle,90);
  middle.legs[0].pnlUsd = '-10';
  middle.equityUsd = '18';
  after.sequence++;
  pos.periods.splice(1,0,middle);
  assert.deepEqual(run(data,bracket,after.from).counts[0],{observedStop:1});
  assert.equal(run(data,bracket,after.from).observations[0].partials.length,0);
  const [result] = run(data,bracket).observations;
  assert.equal(result.outcome,'observedStop');
  assert.equal(result.event.at,tick);
  assert.equal(result.partials[0].before.equity,'18');
  assert.equal(result.partials[0].after.at,after.from);
  assert.equal(result.partials[0].after.quantity,'0.6');
  const last = structuredClone(after);
  after.until = after.knownAt = last.from = end-60000;
  last.sequence++;
  for (const leg of last.legs) leg.at = last.from;
  Object.assign(last.receipt,{id:'L2',at:last.from,beforeQuantity:'0.6',afterQuantity:'0.5'});
  Object.assign(last.legs[0],{quantity:'0.5',notionalUsd:'45'});
  last.grossUsd = '85';
  pos.periods.push(last);
  assert.deepEqual(run(data,bracket).observations[0].partials.map(r=>r.after.quantity),['0.6','0.5']);
  last.receipt.id = 'L1';
  assert.deepEqual(run(data,bracket).counts[0],{missing:1});
  last.positionChange = 'none';
  delete last.receipt;
  assert.deepEqual(run(data,bracket).counts[0],{missing:1});
});
