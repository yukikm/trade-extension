// No deployment or real provider calls. Only aggregate measurements leave this process.
import {marketLoad} from './beta-market-load.mjs';
import {workerLoad} from './beta-worker-load.mjs';
import assert from 'node:assert/strict';

const market={};
for (const topology of ['perUser','shared']) for (const mix of ['concentrated','distributed']) {
  market[topology+'/'+mix]=await marketLoad(mix,topology==='shared');
}
market.faultAndRecovery=await marketLoad('distributed',true,true);
const worker=await workerLoad();
// No market subscription or operations charge is inferred from a local response.
// Operators can supply their contract's marginal USD rate per 1,000 source calls.
const costInput=JSON.parse(process.env.BETA_MARKET_RATES_JSON ?? '{}');
assert.ok(costInput && typeof costInput==='object' && !Array.isArray(costInput),'Invalid modeled market prices');
const sources=Object.keys(market['perUser/distributed'].cold.sources);
for (const [name,price] of Object.entries(costInput))
  assert.ok(sources.includes(name) && Number.isFinite(price) && price>=0,'Invalid modeled market price');
function forecast(users,days) {
  // Five standard and one detail explanation, plus three cold market views per user/day.
  const observations=market['perUser/distributed'].cold.sources;
  const perSource=Object.fromEntries(sources.map(name=>{
    const calls=observations[name].calls/20*users*days*3;
    return [name,{calls,usdPer1000:costInput[name]??null,
      modeledUsd:Object.hasOwn(costInput,name)?Math.round(calls*costInput[name]/1000*1e6)/1e6:null}];
  }));
  const ai=worker.load.tokens;
  const dailyMicros=5*(ai.standard.inputTokens+ai.standard.outputTokens*5)/ai.standard.calls+
    (ai.detail.inputTokens*2+ai.detail.outputTokens*10)/ai.detail.calls;
  return {users,days,perSource,marketCalls:Object.values(perSource).reduce((n,s)=>n+s.calls,0),
    uncappedAiUsd:Math.round(users*days*dailyMicros/10000)/100};
}
console.log(JSON.stringify({fixture:'beta-load-v1',node:process.versions.node,externalRequests:0,
  market,worker,forecast:{beta:forecast(20,7),postBeta:forecast(100,30)}},null,2));
