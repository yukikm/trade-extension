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


test('a linked limit bounds both sizes and only the entry leg of contingent exits', () => {
  for (const side of ['long','short']) {
    const short = side === 'short';
    const positions = [{...leg,side:short ? 'long' : 'short'}];
    const {current,comparison} = run({snapshot:{...snapshot,positions},limitEntry:true,
      terms:{...terms,side,feeBps:100,slippageBps:100,exitMode:'bracket',
        takeProfitPrice:short ? 100 : 120, stopLossPrice:short ? 120 : 100}});
    assert.equal(current.executionPrice,'110');
    assert.equal(comparison.executionPrice,'110');
    assert.equal(current.closingFee,'2.2');
    assert.equal(current.openingFee,'1.1');
    assert.equal(current.realized,short ? '17.8' : '-22.2');
    assert.equal(comparison.realized,short ? '8.9' : '-11.1');
    // Sell limit 110 then buy at 101, or buy limit 110 then sell at 118.8.
    assert.equal(current.exits.takeProfit.net, short ? '6.89' : '6.512');
    assert.equal(current.exits.stopLoss.net, short ? '-13.512' : '-13.09');
    assert.equal(current.exits.takeProfit.total, short ? '24.69' : '-15.688');
  }
});

test('the two rounded Pacifica drafts independently satisfy inclusive order notional bounds', () => {
  const limits = {min:'110',max:'330'};
  const accepted = run({lot:{...lot,notionalLimitsUsd:limits},quote:'USDC'});
  assert.equal(accepted.current.purpose,'reverse');
  assert.equal(accepted.comparison.purpose,'reduce');
  assert.deepEqual(accepted.lot.notionalLimitsUsd,limits);
  const sizes = run({lot:{...lot,notionalLimitsUsd:{min:'110.00000000000000000001',max:'329.99999999999999999999'}}});
  assert.deepEqual(sizes.current,{reason:'aboveMaximum'});
  assert.deepEqual(sizes.comparison,{reason:'belowMinimum'});
  const scaled = run({lot:{...lot,notionalLimitsUsd:{min:'110'}},ratioPct:'30',size:{kind:'base',raw:'3.3'}});
  assert.equal(scaled.current.purpose,'reverse');
  assert.equal(scaled.comparison.reason,'belowLot');
});

test('GMTrade BTC and ETH index atoms do not obstruct a known USD increase or imply a USD price per coin', () => {
  for (const symbol of ['BTC','ETH']) {
    const gm = {symbol,lot:{unit:'USD',step:'0.00000000000000000001',rounding:'exact'},
      size:{kind:'usd',raw:'100.00000000000000000002'},reference:'5000',terms:{...terms,side:'long',feeBps:100},
      snapshot:{...snapshot,mode:'hedge',positions:[{...leg,quantity:'5000',unit:symbol+' index atom',basis:'0.04',entryNotionalUsd:'200'}]}};
    const {current,comparison} = run({...gm,ticket:{operation:'open',leg:'long'}});
    assert.deepEqual([current.purpose,current.openingNotional,current.openingFee,current.basis],
      ['increase','100.00000000000000000002','1.0000000000000000000002',null]);
    assert.equal(comparison.openingNotional,'50.00000000000000000001');
    const close = run({...gm,ticket:{operation:'close',leg:'long'},terms:{...terms,feeBps:100}}).current;
    assert.equal(close.purpose,'reduce');
    assert.equal(close.realized,null);
    assert.equal(close.closingFee,null);
  }
});

test('one native click keeps its own verified draft across invalidation and delayed dispatch', async () => {
  const account = '11111111111111111111111111111111';
  let observed = {...snapshot,account}, count = 0;
  const saved = [];
  const live = createLiveService({clock:()=>11,uuid:()=>String(++count),readLot:async()=>lot,savePlan:async p=>saved.push(p)});
  const draft = {unit:'SOL',value:3,side:'short',entryPrice:110,feeBps:0,slippageBps:0,revision:1,
    orderDraft:{observation:{account,fetchedAt:10},size:options.size,ticket,ratioPct:'50'}};
  const {estimate} = await live.estimate('bulk','1:order',draft,'SOL',()=>observed);
  const click = {account,subaccount:0,pdaIndex:0,side:'short',unit:'SOL',value:3,rawQuantity:'3',purpose:'reverse',
    eventId:'00000000-0000-0000-0000-000000000001',clickedAt:11,estimateId:estimate.id};
  const pinned = live.clickDraft('1:order',click,()=>observed);
  observed = null;
  const next = {...click,eventId:'00000000-0000-0000-0000-000000000002'};
  assert.equal((await live.capture('bulk','1:order',next,()=>observed)).estimated,false);
  await live.estimate('bulk','1:order',{...draft,revision:2,orderDraft:{...draft.orderDraft,observation:null}},'SOL',()=>observed);
  assert.equal((await live.capture('bulk','1:order',click,()=>observed,pinned)).estimated,true);
  assert.deepEqual(saved[1].positionComparison,estimate.positionComparison);
});

test('confirmation openers cannot persist a plan and only the matching activation can use its pre-click estimate', async () => {
  const account = '11111111111111111111111111111111';
  const scope = '1:doc-a', saved = [];
  let now = 11, id = 0, observed = {...snapshot,account};
  const live = createLiveService({clock:()=>now,uuid:()=>String(++id),readLot:async()=>lot,savePlan:async p=>saved.push(p)});
  const draft = {unit:'SOL',value:3,side:'short',entryPrice:110,feeBps:0,slippageBps:0,revision:1,inputRevision:4,
    orderDraft:{observation:{account,fetchedAt:10},size:options.size,ticket,ratioPct:'50'}};
  const {estimate} = await live.estimate('bulk',scope,draft,'SOL',()=>observed);
  const action = {account,pdaIndex:0,subaccount:0,side:'short',unit:'SOL',value:3,rawQuantity:'3',purpose:'reverse',
    clickedAt:now,estimateId:estimate.id,inputRevision:4,documentId:'doc-a',
    confirmation:{route:'bulk.order-button.v1',activation:'enter-click',decision:'pass',observedAt:10}};
  const clicks = Array.from({length:3},()=>({...action,eventId:crypto.randomUUID()}));
  for (const click of clicks) live.prepareConfirmation('bulk',scope,click,()=>observed);
  observed = null;
  await live.estimate('bulk',scope,{...draft,revision:2,orderDraft:{...draft.orderDraft,observation:null}},'SOL',()=>observed);
  assert.equal(saved.length,0);
  const pinned = click => live.confirmationDraft(scope,click,()=>observed);
  assert.equal(await live.confirmationDraft('1:doc-b',clicks[0],()=>observed),null);
  assert.equal(await pinned({...clicks[0],eventId:crypto.randomUUID()}),null);
  await live.forgetConfirmations('bulk','different-account');
  const plan = await live.capture('bulk',scope,clicks[0],()=>observed,pinned(clicks[0]));
  assert.equal(plan.estimated,true);
  assert.deepEqual(saved[0].positionComparison,estimate.positionComparison);
  assert.equal(await pinned(clicks[0]),null);
  now += 5000;
  assert.equal(await pinned(clicks[1]),null);
  now = 12;
  await live.forgetConfirmations('bulk',account);
  assert.equal(await pinned(clicks[2]),null);
});
