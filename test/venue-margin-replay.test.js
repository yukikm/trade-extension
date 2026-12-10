import assert from 'node:assert/strict';
import test from 'node:test';
import { marginRevision, parseMarginArchive, replayMargin } from '../extension/venue-margin-replay.js';

const at = Date.UTC(2026,11,1), end = at+300_000, unit = 10n**20n;
const model = {venue:'gmtrade',symbol:'SOL',version:1,modelRevision:marginRevision,
  market:'6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc',program:'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo',
  collateralMint:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',commitment:'finalized',source:'Synthetic reference vectors',deployment:{fromSlot:5,untilSlot:20,source:'Synthetic deployment'}};
const scaled = n => String(BigInt(n)*unit), price = n => String(BigInt(n)*10n**11n);
function position(side='long',size=100,changes={}) {
  const state={from:at,until:end,knownAt:end,effectiveFrom:at,effectiveUntil:end,slot:10,source:'Synthetic risk/slot/10',
    complete:true,positionChange:'none',collateralAmount:'20000000',collateralMinPrice:String(10n**14n),
    closeCostAmount:'1000000',liquidationFeeAmount:'2000000',minCollateralUsd:scaled(1),minPositionSizeUsd:scaled(1),
    openingFactor:String(unit/10n),openInterestFactor:String(unit/10n),liquidationFactor:String(unit/20n),
    low:price(100),high:price(100),cappedImpactUsd:'0',poolPnlUsd:'0',cappedPoolPnlUsd:'0',...changes};
  return {entryTime:at,side,sizeUsd:scaled(size),sizeInTokens:String(BigInt(size)*10n**7n),entryOraclePrice:price(100),
    mode:'isolated',periods:[state]};
}
const run=(positions,draft={},asOf=end)=>replayMargin(parseMarginArchive(JSON.stringify({...model,positions}),'gmtrade','SOL'),[at],
  {side:'long',exitMode:'time',notional:'100',compareNotional:'200',holdMinutes:5,...draft},asOf);
test('GMTrade native USD20 rule separates leverage, equality, opening failures and the liquidation fee',()=>{
  for (const [side,marks] of [['long',{low:price(86)}],['short',{high:price(114)}]]) {
    // $20 collateral - $1 closing costs - $14 loss = $5, equal to maintenance.
    // The rejected $2 liquidation fee is collected during liquidation, outside the trigger.
    const result=run([position(side,100,marks),position(side,200,marks)],{side});
    assert.deepEqual(result.counts,[{normal:1},{insufficient:1}]);
    assert.equal(result.examples[0].leverage,'5');
    assert.equal(result.examples[0].maintenance,'5');
    assert.equal(result.examples[0].fee,'2');
    const crossed={...marks,[side==='long'?'low':'high']:String(BigInt(side==='long'?price(86):price(114))+(side==='long'?-1n:1n))};
    assert.equal(run([position(side,100,crossed)],{side}).counts[0].liquidatable,1);
    assert.equal(run([position(side,100,{openInterestFactor:String(unit/4n)})],{side}).counts[0].insufficient,1);
  }
  assert.throws(()=>parseMarginArchive(JSON.stringify({...model,commitment:'processed',positions:[]}),'gmtrade','SOL'));
  assert.throws(()=>parseMarginArchive(JSON.stringify({...model,positions:[]}),'bulk','SOL'));
});
test('separate observed periods resolve the order; an OHLC range alone cannot order competing events',()=>{
  const bracket={exitMode:'bracket',targetPct:10,stopPct:10};
  const risk=position('long',100,{low:price(70),high:price(110)});
  assert.equal(run([risk],bracket).counts[0].ambiguous,1);
  const boundary=at+60000;
  const target={...risk.periods[0],low:price(100),from:at,until:boundary};
  const downside={...risk.periods[0],from:boundary,slot:11,high:price(100)};
  risk.periods=[target,downside];
  assert.equal(run([risk],bracket).counts[0].target,1);
  risk.periods[0]={...target,low:price(90),high:price(100)};
  assert.equal(run([risk],bracket).counts[0].stop,1);
});
test('missing inputs and cross-account or partial-liquidation records never count as ordinary exits',()=>{
  const good=position();
  const cases=[
    [{...good,mode:'cross'},'account'],
    [position('long',100,{positionChange:'partialLiquidation',remainingSizeInTokens:'300000000',receipt:'fixture:partial'}),'partial'],
    [position('long',100,{positionChange:'partialLiquidation'}),'missing'],
    [position('long',100,{slot:21}),'missing'],[position('long',100,{complete:false}),'missing'],[position('long',100,{liquidationFeeAmount:undefined}),'missing'],
    [position('long',100,{knownAt:end+1}),'missing'],[position('long',100,{effectiveFrom:at+1}),'missing'],
    [position('long',100,{until:end-1}),'missing'],[position('long',100,{from:at+1}),'missing'],
    [position('long',100,{low:price(102),high:price(111)}),'missing'],
  ];
  for(const [p,reason] of cases) {
    const result=run([p]);
    assert.equal(result.counts[0][reason],1);
    assert.equal(result.counts[0].normal,undefined);
    assert.equal(result.matched,0);
  }
  assert.equal(run([good],{},end-1).counts[0].missing,1);
  const both=run([good,position('long',200,{collateralAmount:'50000000'})]);
  assert.equal(both.matched,1);
  assert.equal(both.counts[1].normal,1);
});
