import assert from 'node:assert/strict';
import test from 'node:test';
import {orderHistoryCandidates,confirmCandidate} from '../extension/order-history-candidates.js';
import {applyVerifiedPlans} from '../extension/verified-references.js';
import {gmtradeImport,gmtradeOwnerPage,gmtradePositions} from '../extension/gmtrade.js';
import {indexedEvents,program} from '../scripts/gmtrade-rpc-fixture.cjs';
import {jupiterMints} from '../extension/markets.js';
import {withNativeReferences} from '../extension/native-plan-link.js';

const at = Date.UTC(2026,11,2);
function manual(venue,inputUnit='USD',rawQuantity='100',side='long',limitPrice='100') {
  return {id:'plan',account:program,venue,mode:'live',dataMode:'live-order',symbol:'SOL',side,inputUnit,
    savedAt:at-1000,time:at-1000,observation:{account:program,fetchedAt:at-2000},validUntil:at,
    inputValue:Number(rawQuantity),orderIntent:{purpose:'open-or-increase',rawQuantity,
      ...(limitPrice ? {orderType:'limit',limitPrice} : {orderType:'market'})}};
}
const gmRows = indexedEvents(2);
gmRows[1].order = '1'.repeat(32);
const gm = (...rows)=>async()=>Response.json({data:{tradeEvents:rows.toReversed()}});
const jupiterRow = {owner:program,positionPubkey:'positionA',mint:jupiterMints.SOL,action:'Increase',side:'long',
  txHash:'A'.repeat(87),size:'100',price:'100',createdTime:at/1000,fee:'0.11',borrowFee:'0.01',pnl:null};
const jp = (...rows)=>async()=>Response.json({count:rows.length,dataList:rows});
async function select(plan,read) {
  const candidates = await orderHistoryCandidates(plan,read);
  assert.equal(candidates.length,1);
  const {id,report} = await confirmCandidate(plan,candidates[0],null,read);
  return {...plan,entryReference:id,entryReferenceEvidence:report};
}
function linked(plan,position) {
  const view = withNativeReferences({open:[],closed:[position]});
  applyVerifiedPlans(view,[plan],{});
  const e = view.closed[0].events[0];
  assert.equal(!!e.planId,!!e.verifiedReference);
  return e.verifiedReference === true;
}
async function gmPosition() {
  const {events} = await gmtradeOwnerPage(program,{fetcher:gm(...gmRows)});
  return gmtradeImport(gmtradePositions(events)).positions[0];
}
function jpPosition() {
  return {account:program,venue:'jupiter',native:true,side:'long',symbol:'SOL',positionId:'positionA',marketMint:jupiterMints.SOL,
    events:[{type:'usdFill',id:jupiterRow.txHash,time:at,action:'新規',price:'100',sizeUsd:'100',
      reportedFee:'0.11',fee:'0.1',borrow:'0.01',gross:null}]};
}

test('GMTrade matches native USD changes or verified SOL atoms, rejects unfavorable prices both ways',async()=>{
  const read = gm(...gmRows);
  for (const [unit,wanted] of [['USD','1'],['USD','99.999999999999999999'],['SOL','1.000000000000000001']])
    assert.deepEqual(await orderHistoryCandidates(manual('gmtrade',unit,wanted),read),[]);
  for (const [unit,wanted] of [['USD','100.0'],['SOL','1']]) {
    const saved = await select(manual('gmtrade',unit,wanted),read);
    assert.equal(saved.entryReferenceEvidence.referenceOnly,false);
    assert.equal(linked(saved,await gmPosition()),true);
  }
  for (const [side,flags,price] of [['long','5','10000000000001'],['short','4','9999999999999']]) {
    const plan = manual('gmtrade','USD','100',side);
    const [open] = gmRows;
    assert.deepEqual(await orderHistoryCandidates(plan,gm({...open,flags,executionPrice:price})),[]);
    assert.equal((await select(plan,gm({...open,flags}))).entryReferenceEvidence.price,'100');
  }
  // Single-event order IDs never prove split fills.
  assert.deepEqual(await orderHistoryCandidates(manual('gmtrade'),gm(gmRows[0],{...gmRows[1],order:gmRows[0].order})),[]);
});

test('a GMTrade candidate cannot be re-used after price, position, fee, prior balance or later journal changes',async()=>{
  const plan = manual('gmtrade'), [row] = gmRows;
  const [candidate] = await orderHistoryCandidates(plan,gm(...gmRows));
  for (const change of [{executionPrice:'9900000000000'},{position:'1'.repeat(32)},
    {feesOrderFeeForReceiverAmount:'10'},{beforeSizeInUsd:'1'},{priceImpactValue:'1'}])
    await assert.rejects(confirmCandidate(plan,candidate,null,gm({...row,...change})));
  const saved = await select(plan,gm(...gmRows));
  for (const patch of [{time:at+1},{executionPerAtom:'0.000000099',executionUsd:'99'},
    {afterUsd:'105'},{impact:'1'},{position:'other'},{recordId:'changed'}]) {
    const p = await gmPosition();
    Object.assign(p.events[0],patch);
    assert.equal(linked(saved,p),false);
  }
  const p = await gmPosition();
  assert.equal(linked({...saved,entryReferenceEvidence:undefined},p),false);
  assert.equal(linked({...saved,inputUnit:'SOL'},p),false);
});

test('GMTrade unverified index scale can only record a reference for token units or a coin limit',async()=>{
  const marketToken = 'Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8';
  const read = gm({...gmRows[0],marketToken});
  for (const plan of [manual('gmtrade','BTC','1','long',null),manual('gmtrade')]) {
    const saved = await select({...plan,symbol:'BTC'},read);
    assert.equal(saved.entryReferenceEvidence.referenceOnly,true);
    assert.equal(saved.entryReferenceEvidence.price,null);
  }
  const market = {...manual('gmtrade','USD','100','long',null),symbol:'BTC'};
  assert.equal((await select(market,read)).entryReferenceEvidence.referenceOnly,false);
});

test('Jupiter rejects worse-than-limit fills and USD mismatches; token quantities remain unverified even after re-import',async()=>{
  const plan = manual('jupiter','SOL','1','long','20');
  const huge = {...jupiterRow,size:'1000000'};
  assert.deepEqual(await orderHistoryCandidates(plan,jp(huge)),[]);
  assert.deepEqual(await orderHistoryCandidates(manual('jupiter'),jp(huge)),[]);
  assert.deepEqual(await orderHistoryCandidates(manual('jupiter','SOL','1','short','101'),jp({...jupiterRow,side:'short'})),[]);
  const base = manual('jupiter','SOL','1');
  const clicked = {...base,orderIntent:undefined,capture:{...base.orderIntent,rawQuantity:null,displayedQuantity:'1'}};
  for (const p of [base,clicked]) {
    const saved = await select(p,jp(jupiterRow));
    assert.equal(saved.entryReferenceEvidence.referenceOnly,true);
    assert.equal(linked(saved,jpPosition()),false);
  }
  const missingLimit = {...clicked,capture:{...clicked.capture,limitPrice:undefined}};
  assert.equal((await select(missingLimit,jp(jupiterRow))).entryReferenceEvidence.referenceOnly,true);
});

test('Jupiter rechecks transaction contents, duplicate IDs and normalized journal economics',async()=>{
  const plan = manual('jupiter'), read = jp(jupiterRow);
  const [candidate] = await orderHistoryCandidates(plan,read);
  for (const change of [{price:'99'},{positionPubkey:'positionB'},{fee:'0.2'},{borrowFee:'0.03'},{createdTime:at/1000+1}])
    await assert.rejects(confirmCandidate(plan,candidate,null,jp({...jupiterRow,...change})));
  assert.deepEqual(await orderHistoryCandidates(plan,jp(jupiterRow,{...jupiterRow,action:'Decrease'})),[]);
  const saved = await select(plan,read);
  assert.equal(linked(saved,jpPosition()),true);
  for (const change of [{reportedFee:'1'},{fee:'1'},{borrow:'0'},{sizeUsd:'1'},{price:'99'},{time:at+1}]) {
    const position = jpPosition();
    Object.assign(position.events[0],change);
    assert.equal(linked(saved,position),false);
  }
});

test('a typed ID on a captured order cannot bypass size or limit checks',async()=>{
  function typed(plan,entryReference) {
    return {...plan,entryReference,capture:plan.orderIntent,orderIntent:undefined};
  }
  assert.equal(linked(typed(manual('gmtrade'),gmRows[0].order),await gmPosition()),true);
  assert.equal(linked(typed(manual('gmtrade','USD','1'),gmRows[0].order),await gmPosition()),false);
  assert.equal(linked(typed(manual('jupiter','SOL','1'),jupiterRow.txHash),jpPosition()),false);
  assert.equal(linked(typed(manual('jupiter','USD','100','long','20'),jupiterRow.txHash),jpPosition()),false);
});
