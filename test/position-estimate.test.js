import test from 'node:test';
import assert from 'node:assert/strict';
import {positionEstimates} from '../extension/position-estimate.js';
import {createLiveService} from '../extension/live-worker.js';

const leg = {id:'sol-long',side:'long',quantity:'2',unit:'SOL',basis:'100',basisQuote:'USD'};
const snapshot = {complete:true,account:'account',marketId:'SOL-USD',mode:'net',positions:[leg],fetchedAt:10,validUntil:5010};
const lot = {step:'1',unit:'SOL',rounding:'floor',source:'instrument'};
const ticket = {operation:'net'};
const terms = {side:'short',feeBps:0,slippageBps:0,holdMinutes:15,carryBpsPerHour:0,
  exitMode:'time',takeProfitPrice:100,stopLossPrice:120};
const options = {snapshot,lot,symbol:'SOL',size:{kind:'base',raw:'3'},ticket,ratio:'0.5',quote:'USD',reference:'110',terms};
const run = more => positionEstimates({...options,...more});

test('sell one, two and three from two SOL at 100; compare unrounded sizes independently', () => {
  for (const [quantity,purpose,profit,added] of [['1','reduce','10','0'],['2','close','20','0'],['3','reverse','20','1']]) {
    const item = run({size:{kind:'contracts',raw:quantity,basePerContract:'1'}}).current;
    assert.deepEqual([item.purpose,item.realized,item.added,item.total],[purpose,profit,added,added === '0' ? profit : null]);
    if (added !== '0') assert.equal(item.reason,'exit');
  }
  const result = run({size:{kind:'usd',raw:'329'},ratioPct:'110'});
  assert.deepEqual([result.current.quantity,result.current.purpose,result.comparison.quantity,result.comparison.purpose],
    ['2','close','3','reverse']);
  assert.equal(run({size:{kind:'usd',raw:'329'},reference:'165'}).current.purpose,'reduce');
  const split = run({size:{kind:'base',raw:'3.9'},ratioPct:'52'});
  assert.equal(split.current.purpose,'reverse');
  assert.equal(split.comparison.purpose,'close');
});

test('allocates one execution fee to the closing and new legs; brackets are conditional exits', () => {
  const {current} = run({terms:{...terms,feeBps:100,exitMode:'bracket'}});
  assert.equal(current.closingFee,'2.2');
  assert.equal(current.openingFee,'1.1');
  assert.equal(current.realized,'17.8');
  assert.equal(current.exits.takeProfit.net,'7.9');
  assert.equal(current.exits.takeProfit.total,'25.7');
  assert.equal(current.exits.stopLoss.total,'5.5');
  assert.equal(current.total,null);
});

test('holds unverified units, lot acceptance, basis and order intent without assuming a flat account', () => {
  assert.equal(run({snapshot:null}).current.reason,'snapshot');
  assert.equal(run({lot:null}).current.reason,'lot');
  assert.equal(run({lot:{...lot,rounding:'exact'},size:{kind:'base',raw:'1.000000000000000001'}}).current.reason,'offLot');
  assert.equal(run({size:{kind:'displayed',raw:'1.2'}}).current.reason,'displayed');
  assert.equal(run({size:{kind:'contracts',raw:'3'}}).current.reason,'contract');
  assert.equal(run({size:{kind:'collateral',raw:'100',leverage:3}}).current.reason,'collateral');
  assert.equal(run({size:{kind:'collateral',raw:'110',leverage:'3',quote:'USD',convention:'linear-no-entry-deduction'}}).current.purpose,'reverse');
  assert.equal(run({size:{kind:'usd',raw:'220'},quote:'USDC'}).current.reason,'sizeQuote');
  for (const [basis,quote,reason] of [[null,'USD','basis'],['100','USDC','quote']]) {
    const {current} = run({snapshot:{...snapshot,positions:[{...leg,basis}]},quote,terms:{...terms,feeBps:10,exitMode:'bracket'}});
    assert.equal(current.realized,null); assert.equal(current.total,null); assert.equal(current.exits.takeProfit.total,null);
    assert.equal(current.reason,reason); assert.equal(current.openingFee,'0.11'); assert.equal(current.closingFee,'0.22');
  }
});

test('reducing, two distinct hedge legs and confirmed flat states each choose the actual target', () => {
  assert.equal(run({ticket:{operation:'reduceOnly'}}).current.reason,'reduceOnly');
  assert.equal(run({ticket:{operation:'reduceOnly'}}).comparison.purpose,'reduce');
  assert.equal(run({snapshot:{...snapshot,positions:[]}}).current.purpose,'open');
  assert.equal(run({terms:{...terms,side:'long'}}).current.purpose,'increase');
  const hedge = {...snapshot,mode:'hedge',positions:[leg,{...leg,id:'sol-short',side:'short',quantity:'5'}]};
  const close = run({snapshot:hedge,ticket:{operation:'close',leg:'long',targetId:'sol-long'}});
  assert.equal(close.current.reason,'target');
  assert.equal(close.comparison.realized,'10');
  const open = {operation:'open',leg:'short'};
  assert.equal(run({snapshot:hedge,ticket:open}).current.purpose,'increase');
  assert.equal(run({snapshot:hedge,ticket:open,selectedId:'sol-long'}).current.reason,'target');
  assert.equal(run({snapshot:{...hedge,positions:[...hedge.positions,{...leg,id:'another'}]},ticket:{operation:'close',leg:'long'}}).current.reason,'target');
});

test('USD-native holdings compare on entry notional and keep the closing basis independent of current price', () => {
  const hedge = {...snapshot,mode:'hedge',positions:[{...leg,quantity:'200',unit:'USD'}]};
  const {current} = run({snapshot:hedge,lot:{...lot,unit:'USD',step:'0.000001'},size:{kind:'usd',raw:'200'},
    ticket:{operation:'close',leg:'long',targetId:leg.id}});
  assert.equal(current.purpose,'close'); assert.equal(current.realized,'20');
});

test('a USD-sized opening keeps the submitted notional across entry slippage', () => {
  const {current} = run({snapshot:{...snapshot,positions:[]},lot:{...lot,unit:'USD'},
    size:{kind:'usd',raw:'110'},terms:{...terms,slippageBps:100,feeBps:100,exitMode:'bracket'}});
  assert.equal(current.openingNotional,'110');
  assert.equal(current.openingFee,'1.1');
  assert.equal(current.executionPrice,'108.9');
  assert.ok(current.exits.takeProfit.net);
});

test('late work, expired/replaced account observations and older revisions cannot become saved plans', async () => {
  let release, started, count = 0, current = snapshot;
  const reading = new Promise(resolve => {started = resolve;});
  const delayed = new Promise(resolve => {release = resolve;});
  const saved = [];
  const service = createLiveService({clock:()=>11,uuid:()=>String(++count),savePlan:async p=>saved.push(p),
    readLot:async()=>{started(); await delayed; return lot;}});
  const draft = revision => ({unit:'SOL',value:3,side:'short',entryPrice:110,feeBps:0,slippageBps:0,revision,
    orderDraft:{observation:{account:'account',fetchedAt:10},size:options.size,ticket,ratioPct:'50'}});
  const observed = () => current;
  const first = service.estimate('bulk','1:order',draft(1),'SOL',observed);
  await reading;
  const second = service.estimate('bulk','1:order',draft(2),'SOL',observed);
  release();
  await assert.rejects(first);
  const {estimate} = await second;
  await assert.rejects(service.estimate('bulk','1:order',draft(1),'SOL',observed));
  await service.save('1:order',estimate.id,observed);
  assert.equal(saved.length,1);
  assert.deepEqual(saved[0].positionComparison,estimate.positionComparison);
  current = {...snapshot,fetchedAt:11};
  await assert.rejects(service.pendingDraft('1:order',estimate.id,observed));
  await assert.rejects(service.save('1:order',estimate.id,observed));
});
