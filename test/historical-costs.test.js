import test from 'node:test';
import assert from 'node:assert/strict';
import { decimal } from '../extension/decimal.js';
import { archiveCostSchedule, expandReplayCosts, historicalCosts, parseCostSchedule } from '../extension/historical-costs.js';
import { replay } from '../extension/analysis.js';
import { bulkReversalFees, replayExit } from '../extension/exit-replay.js';
import { jupiterMints } from '../extension/markets.js';
import { compareExits } from '../extension/exit-comparison.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';
import { SOL_POOLS } from '../extension/gmtrade-settlement.js';

const m = 60_000, h = 60*m;
const rate = (kind, perUsd, extras = {}) => ({ kind, from: 0, to: 3*h, currency: 'USD', perUsd,
  basis: 'published', source: 'Synthetic effective rates', inPrice: false, ...extras });
const schedule = () => ({
  version: 1, venue: 'bulk', market: 'SOL-USD', symbol: 'SOL', scope: 'Example taker tier', side: 'long',
  source: 'Synthetic test', from: 0, to: 3*h, fundingAtBoundary: 'before-trades',
  rates: [rate('entry', '0.001'), rate('exit', '-0.002'), rate('borrowing', '-0.006')],
  funding: [{ ...rate('funding','0.02'), at: 30*m, id:'fund-1', base:'entry-notional' }], fx: [],
});
const parse = input => parseCostSchedule(JSON.stringify(input));
const entry = (time, usd) => ({time, usd:decimal(usd), quantity:decimal('1')});
const inputs = { venue:'bulk', symbol:'SOL', side:'long', entries:[entry(5*m,'100'),entry(35*m,'200')],
  exitTime: 65*m, exitValue:decimal('320'), gross:decimal('20') };

test('five venue schedules retain native market, side, effective source and denomination', () => {
  for (const [venue,market] of Object.entries({bulk:'SOL-USD', pacifica:'SOL', phoenix:'SOL',
    jupiter:jupiterMints.SOL, gmtrade:[...SOL_POOLS.keys()][0]})) {
    const spec = parse({...schedule(),venue,market});
    const result = historicalCosts(spec,{...inputs,venue,market});
    // +0.30 entry rebate, -0.64 exit, +2 funding before the addition, -1.20 borrow.
    assert.equal(result.net,'20.46');
    assert.equal(result.knownCash,'0.46');
    assert.deepEqual(result.lines.map(x=>x.kind),['entry','entry','exit','funding','borrowing']);
    assert.equal(result.lines.at(-1).at,65*m);
    for (const key of ['side','venue','symbol','market']) {
      const bad = historicalCosts(spec,{...inputs,venue,market,[key]:'other'});
      assert.equal(bad.net,null);
    }
  }
});

test('settlement-time conversions, included fees, overlapping rates, duplicate events and coverage', () => {
  const input = schedule();
  input.funding[0].currency = 'SOL';
  input.rates[1].inPrice = true;
  const partial = historicalCosts(parse(input), inputs);
  assert.equal(partial.gross,'20');
  assert.deepEqual(partial.gaps,['fx']);
  assert.equal(partial.knownCash,'-0.9');
  const exchangeRate = {at:30*m,currency:'SOL',usdPerUnit:'2',source:'Fixture oracle'};
  assert.equal(historicalCosts(parse({...input,fx:[{...exchangeRate,at:30*m+1}]}),inputs).net,null);
  const valued = historicalCosts(parse({...input,fx:[exchangeRate]}), inputs);
  assert.equal(valued.net,'23.1');
  assert.equal(valued.lines.find(r => r.kind === 'funding').fxSource,'Fixture oracle');
  assert.throws(()=>parse({...input, rates:[...input.rates,input.rates[0]]}));
  assert.throws(()=>parse({...input, funding:[...input.funding,input.funding[0]]}));
  input.rates[2].from = 5*m+1;
  assert.ok(historicalCosts(parse(input),inputs).gaps.includes('borrowing'));
  input.funding[0].base = 'marked-notional';
  input.funding[0].markUsd = '101';
  assert.ok(historicalCosts(parse(input),{...inputs,entries:[{...inputs.entries[0],quantity:null}]}).gaps.includes('quantity'));
});

test('funding crossing, same-millisecond posting order and borrowing rate changes', () => {
  const s = schedule();
  s.rates = [rate('entry','0'),rate('exit','0'), rate('borrowing','-0.01',{to:35*m}),
    rate('borrowing','-0.02',{from:35*m})];
  s.funding[0].at = 35*m;
  const crossing = () => historicalCosts(parse(s),inputs);
  assert.equal(crossing().lines.find(l=>l.kind==='funding').usd,'2');
  assert.deepEqual(crossing().lines.filter(l=>l.kind==='borrowing').map(l=>l.usd),['-0.5','-3']);
  s.funding[0].perUsd = '-0.02';
  assert.equal(crossing().lines.find(l=>l.kind==='funding').usd,'-2');
  s.funding[0].perUsd = '0.02';
  s.fundingAtBoundary = 'after-trades';
  assert.equal(crossing().lines.find(l=>l.kind==='funding').usd,'6');
  assert.equal(historicalCosts(parse(s),{...inputs,entries:inputs.entries.map((e,i)=>({...e,subMs:i?'001':''}))})
    .lines.find(l=>l.kind==='funding').usd,'2');
  assert.equal(historicalCosts(parse(s),{...inputs,exitTime:35*m}).lines.filter(l=>l.kind==='funding').length,0);
});

const candle = (time, price) => ({time,open:price,high:price,low:price,close:price,volume:1});
test('ordinary replay retains incomplete gross and fixed-entry comparison reuses only the actual entry charge', () => {
  const s = schedule();
  s.rates = [rate('entry','0.01'),rate('exit','-0.01'),rate('borrowing','0')];
  s.funding = [];
  const bars = Array.from({length:12},(_,i)=>i*5*m);
  const costSchedule = parse(s);
  const opts = {venue:'bulk',symbol:'SOL',side:'long',thresholdPct:0.5,holdMinutes:15,
    notional:100,compareNotional:200, slippageBps:0, feeBps:99,carryBpsPerHour:99,
    spot:bars.map(t=>candle(t,t===15*m?100.5:100)),perp:bars.map(t=>candle(t,t===40*m?110:100)),asOf:h};
  const ordinary = replay({...opts,costSchedule});
  assert.deepEqual(ordinary.cases.map(c=>c.cashflows.net),['9.9']);
  assert.equal(ordinary.cases[0].comparisonAmount,'19.8');
  const saved = ordinary.costEvidence[0];
  const restored = expandReplayCosts(saved.current,parse(archiveCostSchedule(costSchedule)),saved.entryTime,saved.exitTime);
  assert.equal(restored.net,'9.9');
  assert.equal(restored.lines[0].source,'Synthetic effective rates');
  const missing = replay({...opts,costSchedule:parse({...s,rates:s.rates.filter(r=>r.kind!=='exit')})});
  assert.equal(missing.evaluated,0);
  assert.equal(missing.exclusions.cost,1);
  assert.equal(missing.costEvidence[0].current.gross,'10');
  assert.equal(missing.costEvidence[0].current.knownCash,'1');
  const position = {venue:'bulk',symbol:'SOL-USD',side:'long',openedAt:25*m,closedAt:50*m,netExact:'5',costExact:'1',
    events:[{type:'fill',action:'新規',time:25*m,price:'100',quantity:'1',fee:'0.3'}]};
  const fixed = replayExit({...opts,position,costSchedule});
  assert.equal(fixed.netExact,'8.6');
  assert.equal(fixed.costs.lines.filter(l=>l.kind==='entry').length,1);
  assert.equal(fixed.costs.lines[0].basis,'imported');
  assert.equal(replayExit({...opts,position,costSchedule,holdMinutes:10}).netExact,'-1.3');
  const wrong = replayExit({...opts,position,costSchedule:parse({...s,side:'short'})});
  assert.equal(wrong.netExact,null);
  assert.equal(wrong.costs.knownCash,'-0.3');
  position.events[0].fee = null;
  const held = replayExit({...opts,position,costSchedule});
  assert.equal(held.netExact,null);
  assert.equal(held.costs.gross,'10');
  assert.equal(held.costs.knownCash,'-1.1');
});

test('an exchange entry retains its original USDC debit and requires its own effective conversion', () => {
  const s = {...schedule(),venue:'pacifica',market:'SOL',funding:[],rates:[rate('entry','-0.1'),rate('exit','0'),rate('borrowing','0')]};
  const time = 25*m;
  const position = {venue:s.venue,symbol:'SOL',side:'long',openedAt:time,closedAt:50*m,netExact:'5',costExact:'1',
    events:[{venue:s.venue, importSource:'exchange',type:'fill',action:'新規',time,price:'100',quantity:'1',fee:'0.3'}]};
  const calculate = () => replayExit({position, venue:s.venue, symbol:'SOL', holdMinutes:15, slippageBps:0,
    asOf:h, perp:[candle(40*m,110)], costSchedule:parse(s)});
  const held = calculate();
  assert.equal(held.netExact,null);
  assert.equal(held.costs.lines[0].original,'-0.3');
  assert.equal(held.costs.lines[0].terms.currency,'USDC');
  s.fx.push({currency:'USDC',at:time,usdPerUnit:'0.98',source:'Synthetic USDC quote at fill time'});
  assert.equal(calculate().netExact,null);
  assert.equal(calculate().costs.grossNative,'10');
  assert.equal(calculate().costs.knownCash,'-0.294');
  s.fx.push({currency:'USDC',at:40*m,usdPerUnit:'0.8',source:'Synthetic USDC quote at exit time'});
  const result = calculate();
  assert.equal(result.costs.gross,'8');
  assert.equal(result.netExact,'7.706');
  assert.equal(result.costs.lines[0].basis,'receipt');
  assert.equal(result.costs.lines[0].terms.conversion.source,s.fx[0].source);
});

const zeroRates = () => [rate('entry','0'),rate('exit','0'),rate('borrowing','0')];
test('fixed-entry uses both BULK lifecycles even when the comparison selects only the new short', () => {
  const base = Date.UTC(2026, 0, 1);
  const fill = (minutes, side, price, extra={}) => ({ type:'fill', venue:'bulk', account:'a', symbol:'SOL',
    time:base+minutes*m, id:String(minutes), quantity:'1', side, price, fee:'0.02', ...extra });
  const settlement = (gross, fees) => ({source:'BULK closed positions',gross,fees,funding:'0'});
  const {closed} = reconstructPositions(parseHistory({ version:1,startsFlat:true,events:[
    fill(0,'buy','110'),fill(5,'sell','100',{quantity:'2',settlement:settlement('-10','0.031')}),
    fill(10,'buy','99',{settlement:settlement('1','0.029')})] },{allowSettlements:true}));
  const short = closed.find(p=>p.side==='short');
  const market = {symbol:'SOL',priceBasis:'trade',perp:[candle(base+20*m,99)]};
  const costSchedule = parse({...schedule(),side:'short',from:base,to:base+3*h,rates:zeroRates().map(r=>({...r,from:base,to:base+3*h})),funding:[]});
  const options = {positions:[short],venue:'bulk',asOf:base+h,minutes:[15],slippageBps:0,marketFor:()=>market,costSchedule};
  assert.equal(short.events[0].fee,'0.01');
  assert.equal(compareExits(options).rows[0].results[0].netExact,null);
  const result = compareExits({...options,reversalFees:bulkReversalFees(closed)}).rows[0].results[0];
  assert.equal(result.netExact,'0.991');
  assert.equal(result.costs.lines[0].basis,'receipt');
  assert.equal(result.costs.lines[0].original,'-0.009');
  assert.equal(result.costs.lines[0].usd,'-0.009');
  assert.match(result.costs.lines[0].source,/BULK closed positions/);
});

test('fixed fees included at the actual fill time retain receipt and inclusion source without another debit', () => {
  const s = {...schedule(),funding:[],rates:[rate('entry','-0.01',{inPrice:true,source:'Fee-inclusive execution'}),
    rate('borrowing','0'),rate('exit','0')]};
  const position = {venue:'bulk',symbol:'SOL',side:'long',openedAt:25*m,closedAt:50*m,
    events:[{type:'fill',importSource:'exchange',action:'新規',id:'7',time:25*m,price:'100',quantity:'1',fee:'1'}]};
  const result = replayExit({position,venue:'bulk',holdMinutes:15,slippageBps:0,asOf:h,perp:[candle(40*m,110)],costSchedule:parse(s)});
  assert.equal(result.netExact,'10');
  assert.equal(result.entryFees,0);
  assert.equal(result.costs.lines[0].usd,'-1');
  assert.equal(result.costs.lines[0].basis,'receipt');
  assert.equal(result.costs.lines[0].inclusionSource,'Fee-inclusive execution');
});

test('native USDC profit is retained in both trade venues until a matching exit-time observation exists', () => {
  for (const venue of ['pacifica','phoenix']) {
    const s = {...schedule(),venue,market:'SOL',funding:[],rates:zeroRates()};
    const position = {venue,symbol:'SOL',side:'long',openedAt:25*m,closedAt:50*m,
      events:[{venue,type:'fill',action:'新規',time:25*m,quantity:'1',price:'100',fee:'0'}]};
    const calculate = () => replayExit({position,venue,holdMinutes:15,slippageBps:0,asOf:h,perp:[candle(40*m,110)],costSchedule:parse(s)});
    s.fx = [{currency:'USDC',at:40*m-1,source:'Wrong instant',usdPerUnit:'1'}];
    const held = calculate();
    assert.equal(held.gross,null);
    assert.equal(held.costs.grossCurrency,'USDC');
    assert.equal(held.costs.grossNative,'10');
    assert.equal(held.netExact,null);
    s.fx.push({currency:'USDC',at:40*m,source:'Exit-time source',usdPerUnit:'0.8'});
    assert.equal(calculate().netExact,'8');
    assert.equal(calculate().costs.grossFx.source,'Exit-time source');
  }
});

test('an unidentified GMTrade SOL pool cannot confirm either pool schedule', () => {
  const [first,second] = SOL_POOLS.keys();
  for (const market of [first,second]) {
    const s = parse({...schedule(),venue:'gmtrade',market,funding:[],rates:zeroRates()});
    const position = {venue:'gmtrade',symbol:'SOL',side:'long',openedAt:25*m,closedAt:50*m,
      events:[{type:'fill',action:'新規',time:25*m,quantity:'1',price:'100',fee:'0'}]};
    const calculate = () => replayExit({position,venue:'gmtrade',holdMinutes:15,priceBasis:'oracle',slippageBps:0,
      asOf:h,perp:[candle(40*m,110)],costSchedule:s});
    assert.equal(calculate().netExact,null);
    assert.deepEqual(calculate().costs.gaps,['scope']);
    position.market = market === first ? second : first;
    assert.equal(calculate().netExact,null);
    position.market = market;
    assert.equal(calculate().netExact,'10');
  }
});

test('actual and simulated exits value original fees at the posting, including previously unconverted ledgers', () => {
  const base = Date.UTC(2026, 0, 1), exit = base + 15*m;
  for (const venue of ['bulk','pacifica']) {
    const market = {symbol:'SOL',priceBasis:'trade',perp:[candle(exit,110)]};
    const terms = {...schedule(), venue, market:venue === 'bulk' ? 'SOL-USD' : 'SOL', from:base, to:base+h,
      rates:zeroRates().map(r=>({...r,from:base,to:base+h})), funding:[],
      fx:[base,exit].map(at=>({currency:'USDC',at,usdPerUnit:'0.8',source:'Dated exchange rate'}))};
    for (const conversion of [undefined, {kind:'fixed',rate:'1',source:'Legacy peg'}]) {
      const fill = {venue,symbol:'SOL',account:'a',type:'fill',quantity:'1'};
      const {closed} = reconstructPositions(parseHistory({version:1,startsFlat:true, events:[
        {...fill,id:'a',time:base,side:'buy',price:'100',fee:'1',cash:{currency:'USDC',decimals:6,conversion}},
        {...fill,id:'z',time:exit,side:'sell',price:'110',fee:'0'}]}));
      assert.equal(closed[0].netExact, conversion ? '9' : null);
      const options = {positions:closed,venue,asOf:base+h,minutes:[15],slippageBps:0,marketFor:()=>market};
      const expected = venue === 'bulk' ? '9.2' : '7.2';
      const result = compareExits({...options,costSchedule:parse(terms)});
      assert.equal(result.common,1);
      assert.equal(result.actual.total,expected);
      assert.equal(result.rows[0].actualNetExact,expected);
      assert.equal(result.scenarios[0].difference,'0');
      assert.equal(compareExits({...options,costSchedule:parse({...terms,fx:terms.fx.slice(1)})}).common,0);
      const unallocated = {...closed[0],cashHold:'unallocated',netExact:null,costExact:null};
      assert.equal(compareExits({...options,positions:[unallocated],costSchedule:parse(terms)}).common,0);
    }
  }
});

test('fixed entries use the observed native receipt beyond the normalized USD ledger precision', () => {
  const base = Date.UTC(2026, 0, 1), exit = base+15*m;
  const fill = {venue:'bulk',symbol:'SOL',account:'a',type:'fill',quantity:'1'};
  const conversion = {kind:'observed',market:'SOL/USD',time:base,rate:'125.1234567891',source:'Observed at fill'};
  for (const [fee,expected] of [['0.000000001','9.9999998748765432109'],['-0.000000001','10.0000001251234567891']]) {
    const {closed} = reconstructPositions(parseHistory({version:1,startsFlat:true,events:[
      {...fill,id:'a',time:base,side:'buy',price:'100',fee,cash:{currency:'SOL',decimals:9,conversion}},
      {...fill,id:'z',time:exit,side:'sell',price:'110',fee:'0'}]}));
    assert.equal(closed[0].events[0].fee,null);
    const terms = {...schedule(),from:base,to:base+h,funding:[],rates:zeroRates().map(r=>({...r,from:base,to:base+h})),
      fx:[{currency:'SOL',at:base,usdPerUnit:'999',source:'Other quote'}]};
    const result = compareExits({positions:closed,venue:'bulk',asOf:base+h,minutes:[15],slippageBps:0,
      marketFor:()=>({symbol:'SOL',priceBasis:'trade',perp:[candle(exit,110)]}),costSchedule:parse(terms)});
    assert.equal(result.common,1);
    assert.equal(result.actual.total,expected);
    assert.equal(result.scenarios[0].total,expected);
    assert.equal(result.scenarios[0].difference,'0');
    assert.deepEqual(result.rows[0].results[0].costs.lines[0].terms.conversion,conversion);
  }
});

test('actual USD settlement remains available when the hypothetical market or schedule is unavailable', () => {
  const base = Date.UTC(2026, 0, 1), exit = base+15*m;
  const fill = {venue:'bulk',symbol:'SOL',account:'a',type:'fill',quantity:'1'};
  const {closed} = reconstructPositions(parseHistory({version:1,startsFlat:true,events:[
    {...fill,id:'a',time:base,side:'buy',price:'100',fee:'1'},
    {...fill,id:'z',time:exit,side:'sell',price:'110',fee:'0'}]}));
  const terms = {...schedule(),from:base,to:base+h,funding:[],rates:zeroRates().map(r=>({...r,from:base,to:base+h}))};
  const market = {symbol:'SOL',priceBasis:'trade',perp:[candle(exit,110)]};
  for (const [available,side] of [[market,'short'],[null,'long'],[{...market,perp:[]},'long']]) {
    const result = compareExits({positions:closed,venue:'bulk',asOf:base+h,minutes:[15],slippageBps:0,
      marketFor:()=>available,costSchedule:parse({...terms,side})});
    assert.equal(result.rows[0].actualNetExact,'9');
    assert.equal(result.rows[0].results[0].netExact,null);
    assert.equal(result.rows[0].eligible,false);
    assert.equal(result.common,0);
  }
});

test('unknown base quantity only holds funding which actually changes the USD result', () => {
  const terms = {...schedule(),venue:'jupiter',market:jupiterMints.SOL,rates:zeroRates()};
  const spec = {...inputs,venue:'jupiter',gross:decimal('10'),entries:[{...inputs.entries[0],quantity:null}]};
  for (const [perUsd,inPrice,net,amount] of [['0',false,'10','0'],['0.01',true,'10',null],['0.01',false,null,null]]) {
    terms.funding = [{...terms.funding[0],base:'marked-notional',markUsd:'100',inPrice,perUsd}];
    const result = historicalCosts(parse(terms),spec);
    assert.equal(result.net,net);
    assert.equal(result.lines.find(row=>row.kind==='funding')?.usd ?? null,amount);
    assert.deepEqual(result.gaps,net == null ? ['quantity'] : []);
  }
});
