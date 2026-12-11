import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from '../extension/analysis.js';
import { parseExecutionEvidence } from '../extension/execution-evidence.js';
import { executionEstimate, defaultScreen } from '../extension/execution-estimate.js';

const bar = 300_000, start = Date.UTC(2026,11,2);
const event = (at, levels, sequence = 0, triggerReference = null) =>
  ({at,sequence,triggerReference,quoteUsd:'1',levels});
function order(time, size, filled, px, exitPx, fee = '0') {
  const n = String(filled);
  return {notionalUsd:String(size),sizingPriceUsd:'100',type:'market',tick:'0.01',lot:'0.1',
    trigger:null,limit:null,deadline:time+300,knownAt:time+bar+10,
    entries:filled ? [event(time,[[String(px),n]])] : [],terminal:{at:time+200,filledQuantity:n},
    exits:filled ? [event(time+bar,[[String(exitPx),n]])] : [],feeCashUsd:fee};
}
function fixture() {
  const windows = [0,1,2].map(i => {
    const at = start+i*4*bar, exit = [110,106,96][i];
    return {entryTime:at,exitTime:at+bar,orders:[order(at,100,1,100,exit),
      order(at,200,i===1?0:2,100,exit,i===2?null:(i===0?'-2':'0'))]};
  });
  return {version:2,venue:'bulk',symbol:'SOL',quote:'USD',side:'long',source:'Synthetic order ledger',windows};
}
function run(input, options = {}) {
  const evidence = parseExecutionEvidence(JSON.stringify(input),input.venue,'SOL');
  const cases = input.windows.map(w=>({time:w.entryTime-bar,entryTime:w.entryTime,exitTime:w.exitTime}));
  return executionEstimate({signals:cases.length,missingSpot:0,cases,period:{holdoutStart:start+3*bar}},
    {side:input.side,notional:'100',compareNotional:'200',feeBps:12,carryBpsPerHour:50},
    evidence,{venue:input.venue,symbol:'SOL',asOf:start+40*bar,mode:'live',...options},
    {...defaultScreen,minCount:2});
}

test('paired all-case means include a confirmed zero, exclude unknown fees and retain each fill state for saved plans', () => {
  const result = run(fixture());
  assert.deepEqual([result.count,result.missing,result.estimates[0].mean,result.estimates[1].mean],[2,1,'8','9']);
  const rows = JSON.parse(JSON.stringify(result)).orderCases;
  assert.deepEqual(rows.map(row=>row.orders.map(r=>r.net??null)),[['10','18'],['6','0'],['-4',null]]);
  assert.equal(rows[1].orders[1].state,'unfilled');
  assert.equal(rows[2].orders[1].state,'full');
  assert.equal(rows[2].orders[1].grossUsd,'-8');
  assert.equal(rows[2].orders[1].reason,'order_fees');
});

test('partial fills use only queue-adjusted liquidity at eligible prices and the filled quantity for all exits', () => {
  const file = fixture(), order = file.windows[0].orders[1];
  Object.assign(file.windows[0].orders[0],{type:'limit',limit:'100.50'});
  Object.assign(order,{type:'limit',limit:'100.50',feeCashUsd:'-1',
    entries:[event(start,[['102','2'],['100.5','0.4'],['100','0.7']]),event(start+1,[['99','0.4']],1)],
    terminal:{at:start+200,filledQuantity:'1.5'},exits:[event(start+bar,[['110','1.5']])]});
  const row = run(file).orderCases[0].orders[1];
  assert.equal(row.state,'partial');
  assert.deepEqual([row.filled,row.remaining,row.average,row.grossUsd,row.net],['1.5','0.5','99.866666666666666666666666666666','15.2','14.2']);
  order.terminal.filledQuantity='1.6';
  assert.equal(run(file).orderCases[0].orders[1].reason,'order_terminal');
  order.terminal=null;
  assert.equal(run(file).orderCases[0].orders[1].state,'unknown');
});

test('a trigger uses its named reference; entry fill, deadline and exit coverage are separately verified', () => {
  const file=fixture(), order=file.windows[0].orders[0];
  Object.assign(file.windows[0].orders[1],{type:'stopMarket',trigger:{basis:'mark',direction:'above',price:'99'}});
  Object.assign(order,{type:'stopMarket',trigger:{basis:'mark',direction:'above',price:'99'},
    entries:[event(start,[['95','1']],0,{basis:'trade',price:'103'}),
      event(start+10,[['100','1']],1,{basis:'mark',price:'99'})]});
  assert.equal(run(file).orderCases[0].orders[0].average,'100');
  order.exits[0].levels = [['108','0.5']];
  assert.equal(run(file).orderCases[0].orders[0].reason,'order_exit');
  order.entries[1].at=order.deadline;
  assert.throws(()=>run(file));
});

test('short orders consume best bids first and retain nonzero no-fill costs', () => {
  const file=fixture();
  file.side='short';
  const [small] = file.windows[0].orders;
  small.entries[0].levels=[['98','1'],['100','0.5']];
  const none=file.windows[1].orders[1];
  none.feeCashUsd='-1.5';
  const result=run(file);
  assert.equal(result.orderCases[0].orders[0].average,'99');
  assert.equal(result.orderCases[0].orders[0].net,'-11');
  assert.equal(result.orderCases[1].orders[1].net,'-1.5');
});

test('linear contracts realize native price differences at exit FX; input scope and precision are strict', () => {
  const file=fixture();
  file.venue='phoenix';file.quote='USDC';
  const o=file.windows[0].orders[0];
  o.entries[0].quoteUsd='0.99';
  o.exits[0].quoteUsd='1.01';
  assert.equal(run(file).orderCases[0].orders[0].net,'10.1');
  o.entries[0].quoteUsd=null;
  assert.equal(run(file).orderCases[0].orders[0].reason,'order_fx');
  o.entries[0].levels[0][1]='0.09';
  assert.throws(()=>run(file));
  o.entries[0].levels[0][1]='1';
  o.knownAt=start+41*bar;
  assert.equal(run(file).orderCases[0].orders[0].reason,'order_pending');
  file.quote='USD';
  assert.throws(()=>run(file));
});


test('entry budget FX never revalues the principal and each partial close realizes its share of average native cost', () => {
  const file=fixture();
  file.venue='pacifica';
  file.quote='USDC';
  const o=file.windows[0].orders[0];
  o.entries[0].quoteUsd='0.90';
  o.exits[0].levels=[['100','1']];
  assert.equal(run(file).orderCases[0].orders[0].grossUsd,'0');
  const fill=(at,price,qty,rate,sequence)=>({...event(at,[[price,qty]],sequence),quoteUsd:rate});
  o.entries=[fill(start,'90','0.4','0.9',0),fill(start+10,'100','0.6','1.01',1)];
  o.exits=[fill(start+bar,'100','0.5','0.9',0),fill(start+bar+5,'110','0.5','1.1',1)];
  o.feeCashUsd='-0.5';
  for (const [side,native,gross,net] of [['long','9','9.5','9'],['short','-9','-9.5','-10']]) {
    file.side=side;
    const detail=run(file).orderCases[0].orders[0];
    assert.deepEqual([detail.average,detail.grossNative,detail.grossUsd,detail.net],['96',native,gross,net]);
  }
  o.exits[1].quoteUsd=null;
  const excluded=run(file).orderCases[0].orders[0];
  assert.deepEqual([excluded.reason,excluded.grossNative,excluded.grossUsd,excluded.feeCashUsd,excluded.net],
    ['order_fx','-9',undefined,'-0.5',undefined]);
});

test('paired notionals require one common sizing price even if both orders otherwise reconcile', () => {
  const file=fixture();
  file.windows[0].orders[1]=order(start,200,1,100,110);
  file.windows[0].orders[1].sizingPriceUsd='200';
  assert.throws(()=>run(file));
  file.windows[0].orders[1].sizingPriceUsd='100.000';
  assert.equal(run(file).orderCases[0].orders[1].net,'10');
});

test('independently selected signals with no candle exit can still prove terminal no-fill costs', () => {
  const from=start;
  const candle=(time,price)=>({time,open:price,high:price,low:price,close:price,volume:10});
  const spot=Array.from({length:12},(_,i)=>candle(from+i*bar,i===3?101:100));
  const entryTime=from+5*bar,exitTime=entryTime+bar,asOf=from+12*bar;
  const perp=spot.filter(c=>c.time!==exitTime).map(c=>candle(c.time,100));
  const draft={side:'long',notional:100,compareNotional:200,holdMinutes:5,feeBps:0,carryBpsPerHour:0};
  const getSignals=(rule={})=>replay({...draft,spot,perp,asOf,thresholdPct:0.5,...rule});
  const sim=getSignals();
  assert.equal(sim.signals,1);
  assert.equal(sim.cases.length,0);
  const raw=fixture();
  raw.windows=[{entryTime,exitTime,orders:[order(entryTime,100,0,100,110,'-1'),order(entryTime,200,0,100,110)]}];
  function verify(sim) {
    return executionEstimate(sim,draft,parseExecutionEvidence(JSON.stringify(raw),'bulk','SOL'),
      {venue:'bulk',symbol:'SOL',mode:'live',asOf});
  }
  let result=verify(sim);
  assert.deepEqual([result.count,result.universe,...result.estimates.map(x=>x.mean)],[1,1,'-1','0']);
  raw.windows[0].orders[1].feeCashUsd=null;
  assert.equal(verify(sim).count,0);
  raw.windows[0].orders[1]=order(entryTime,200,1,100,110);
  result=verify(sim);
  assert.deepEqual([result.count,result.orderCases[0].orders[1].net],[1,'10']);
  const bracket=getSignals({exitMode:'bracket',targetPct:1,stopPct:1});
  const ambiguous=verify(bracket);
  assert.deepEqual([ambiguous.count,ambiguous.orderCases[0].orders[1].reason],[0,'order_reference']);
  raw.windows[0].orders[1]=order(entryTime,200,0,100,110);
  raw.windows[0].orders[1].terminal=null;
  assert.equal(verify(sim).count,0);
  spot.splice(3,1);
  assert.equal(verify(getSignals()).orderCases.length,0);
});


test('order receipts remain the only fee basis even with a historical schedule selected', () => {
  const evidence = fixture();
  const before = run(evidence);
  const after = run(evidence,{costSchedule:{source:'A different estimate',scope:'rates'}});
  assert.deepEqual(after,before);
  assert.equal(after.costBasis,'order');
  assert.equal(after.orderCases[0].orders[1].net,'18');
  assert.equal(after.orderCases[2].orders[1].reason,'order_fees');
});
