// No deployment or real provider calls. Only aggregate measurements leave this process.
import {marketLoad} from './beta-market-load.mjs';
import {publicMarketLoad} from './beta-public-load.mjs';
import {workerLoad} from './beta-worker-load.mjs';
import assert from 'node:assert/strict';

const publicMarket={};
for (const surface of ['dashboard','panel']) {
  for (const mix of ['concentrated','distributed']) publicMarket[surface+'/'+mix]=await publicMarketLoad(mix,surface);
  publicMarket[surface+'/invalidData']=await publicMarketLoad('distributed',surface,'quality');
  publicMarket[surface+'/faultAndRecovery']=await publicMarketLoad('distributed',surface,true);
  publicMarket[surface+'/spot429AndRecovery']=await publicMarketLoad('distributed',surface,'spot');
}
publicMarket['panel/invalidTicker']=await publicMarketLoad('distributed','panel','ticker');
const market={};
for (const topology of ['perUser','shared']) for (const mix of ['concentrated','distributed']) {
  market[topology+'/'+mix]=await marketLoad(mix,topology==='shared');
}
market.faultAndRecovery=await marketLoad('distributed',true,true);
market.coldFaultAndRecovery=await marketLoad('distributed',true,'cold');
const worker=await workerLoad();
// No market subscription or operations charge is inferred from a local response.
// Operators can supply their contract's marginal USD rate per 1,000 source calls.
const costInput=JSON.parse(process.env.BETA_MARKET_RATES_JSON ?? '{}');
assert.ok(costInput && typeof costInput==='object' && !Array.isArray(costInput),'Invalid modeled market prices');
const profiles={
  publicDashboard:publicMarket['dashboard/distributed'].cold.sources,
  publicPanel:publicMarket['panel/distributed'].cold.sources,
  localPreview:market['perUser/distributed'].cold.sources,
};
const sources=new Set(Object.values(profiles).flatMap(Object.keys));
for (const [name,price] of Object.entries(costInput))
  assert.ok(sources.has(name) && Number.isFinite(price) && price>=0,'Invalid modeled market price');
function forecast(users,days) {
  // Five standard and one detail explanation, plus three cold market views per user/day.
  const marketProfiles=Object.fromEntries(Object.entries(profiles).map(([name,observations])=>{
    const perSource=Object.fromEntries(Object.entries(observations).map(([source,row])=>{
      const calls=row.calls/20*users*days*3;
      return [source,{calls,usdPer1000:costInput[source]??null,
        modeledUsd:Object.hasOwn(costInput,source)?Math.round(calls*costInput[source]/1000*1e6)/1e6:null}];
    }));
    return [name,{perSource,marketCalls:Object.values(perSource).reduce((n,s)=>n+s.calls,0)}];
  }));
  const ai=worker.load.tokens;
  const dailyMicros=5*(ai.standard.inputTokens+ai.standard.outputTokens*5)/ai.standard.calls+
    (ai.detail.inputTokens*2+ai.detail.outputTokens*10)/ai.detail.calls;
  return {users,days,marketProfiles,
    uncappedAiUsd:Math.round(users*days*dailyMicros/10000)/100};
}
console.log(JSON.stringify({fixture:'beta-load-v2',node:process.versions.node,externalRequests:0,
  publicMarket,localMarket:market,worker,forecast:{beta:forecast(20,7),postBeta:forecast(100,30)}},null,2));
