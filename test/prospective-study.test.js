import test from 'node:test';
import assert from 'node:assert/strict';
import { freezeProtocol,captureForecast,evaluate } from '../scripts/prospective-study.mjs';
const start=1797000000000;
const condition={id:'C01',venue:'bulk',symbol:'SOL',side:'long',type:'limit',size:1,unit:'SOL',currency:'USD',
  holdMinutes:60,takeProfitBps:100,stopLossBps:50,model:'historical-net'};
const config={source:'synthetic',start,end:start+10000,followupEnd:start+30000,conditions:[condition],build:'a'.repeat(40)};
const initialize=()=>freezeProtocol(config,start-1);
const capture=(p,n,patch={})=>captureForecast(p,{id:'T'+String(n).padStart(6,'0'),participant:'P001',condition:'C01',
  consent:false,state:'shown',mean:2,downside:-4,cost:1,...patch},start+n);
function settled(r, n,extra={}) {
  const {id,...observed}=condition;
  return {id:r.data.id,forecastHash:r.sha256,state:'settled',orderRef:'O'+String(n).padStart(6,'0'),positionRef:'R'+String(n).padStart(6,'0'),
    evidence:'unique-direct-exchange-ledger',submittedAt:start+100,closedAt:start+13000,observed,gross:n===1?7:-1,
    fees:1,funding:0,borrow:0,network:0,...extra};
}
test('a new study market matches only its exact symbol and size unit',()=>{
  const freeze=(symbol,unit=symbol)=>freezeProtocol({...config,conditions:[{...condition,symbol,unit}]},start-1);
  const p=freeze('1000PEPE'), a=capture(p,1), b=capture(p,2);
  const {id,...observed}=p.data.conditions[0];
  const outcomes=[settled(a,1,{observed}),settled(b,2,{observed:{...observed,symbol:'PEPE'}})];
  const group=evaluate(p,[a,b],outcomes,config.followupEnd).groups[0];
  assert.equal(group.settled,1);
  assert.deepEqual(group.excluded,{'condition-changed':1});
  assert.throws(()=>freeze('1000PEPE','PEPE'));
  for(const symbol of ['','DOGE/USD','ABC-PERP','A..B','123','A'.repeat(33),['BTC']])
    assert.throws(()=>freeze(symbol,'USD'),/Invalid condition/);
});

test('fixed forecasts retain both signs, unpaid orders and missing cause; pooled outcomes never include a zero for no fill',()=>{
  const p=initialize(), a=capture(p,1), b=capture(p,2), c=capture(p,3,{mean:-2}), d=capture(p,4),
    h=captureForecast(p,{id:'T000005',participant:'P002',condition:'C01',consent:false,state:'held'},start+1);
  const result=evaluate(p,[a,b,c,d,h],[settled(a,1),settled(b,2),{id:c.data.id,forecastHash:c.sha256,state:'not-ordered'}],config.followupEnd);
  const positive=result.groups[0], negative=result.groups[1];
  assert.deepEqual([positive.shown,positive.settled,positive.metrics.meanNet,positive.metrics.meanCost,positive.metrics.worstDecileMean],[3,2,2,1,-2]);
  assert.equal(positive.metrics.sampleSd,Math.sqrt(32));
  assert.equal(positive.metrics.meanNetError,0);
  assert.deepEqual(negative.excluded,{'not-ordered':1});
  assert.equal(negative.metrics,null);
  assert.equal(positive.excluded['no-followup'],1);
  assert.equal(result.groups[3].excluded.held,1);
  assert.equal(result.result,'fixture-only');
  assert.equal(result.bias[0].positiveMinusNegativeMatchRate,2/3);
  assert.doesNotMatch(JSON.stringify(result),/T00000|P001|O000001|R000001/);
});
test('invalid commitments, timing, costs, duplicate redemptions and poorly matched exposure cannot qualify',()=>{
  const p=initialize(), a=capture(p,1), b=capture(p,2);
  assert.throws(()=>freezeProtocol(config,start));
  assert.throws(()=>capture(p,3,{wallet:'private'}));
  assert.throws(()=>evaluate(p,[a],[],config.followupEnd-1));
  assert.throws(()=>evaluate(p,[{...a,data:{...a.data,mean:99}}],[],config.followupEnd));
  assert.throws(()=>evaluate(p,[a,b],[settled(a,1),settled(a,1)],config.followupEnd));
  const classify=patch=>evaluate(p,[a],[settled(a,1,patch)],config.followupEnd).groups[0].excluded;
  assert.deepEqual(classify({network:null}),{'incomplete-costs':1});
  assert.deepEqual(classify({submittedAt:a.data.capturedAt}),{'outside-window':1});
  assert.deepEqual(classify({observed:{...settled(a,1).observed,size:2}}),{'condition-changed':1});
  assert.deepEqual(evaluate(p,[a,b],[settled(a,1),settled(b,2,{positionRef:'R000001'})],config.followupEnd).groups[0].excluded,{unmatched:2});
  const withdrawn=evaluate(p,[a,b],[settled(a,1),{id:b.data.id,forecastHash:b.sha256,state:'withdrawn'}],config.followupEnd);
  assert.equal(withdrawn.registered,0);
  const live=freezeProtocol({...config,source:'consented-beta'},start-1);
  assert.equal(evaluate(live,[],[],config.followupEnd).result,'unverified');
  assert.throws(()=>capture(live,1));
});

test('JSON identifiers must be strings before deduplicating or disclosing an economic result', () => {
  const p=freezeProtocol({...config,source:'consented-beta'},start-1);
  for (const key of ['id','participant','condition']) {
    const input={id:'T000001',participant:'P001',condition:'C01',consent:true,state:'shown',mean:2,downside:-4,cost:1};
    input[key]=[input[key]];
    assert.throws(()=>captureForecast(p,JSON.parse(JSON.stringify(input)),start+1));
  }
  assert.throws(()=>freezeProtocol({...config,build:[config.build]},start-1));
  assert.throws(()=>freezeProtocol({...config,conditions:[{...condition,id:[condition.id]}]},start-1));
  const records=Array.from({length:5},(_,i)=>capture(p,i+1,{consent:true}));
  const outcomes=records.map((r,i)=>settled(r,i+1));
  const group=evaluate(p,records,outcomes,config.followupEnd).groups[0];
  assert.equal(group.settledParticipants,1);
  assert.equal(group.metrics,null);
  for (const key of ['id','orderRef','positionRef','forecastHash']) {
    const invalid=outcomes.map(r=>({...r,[key]:[r[key]]}));
    assert.throws(()=>evaluate(p,records,JSON.parse(JSON.stringify(invalid)),config.followupEnd));
  }
});

test('withdrawal removes every competing reference belonging to that participant', () => {
  const p=initialize(), remaining=capture(p,1), a=capture(p,2,{participant:'P002'}), b=capture(p,3,{participant:'P002'});
  const retained=settled(remaining,1), removed=settled(a,1);
  const withdrawal={id:b.data.id,forecastHash:b.sha256,state:'withdrawn'};
  for (const outcomes of [[retained,removed,withdrawal],[withdrawal,removed,retained]]) {
    const result=evaluate(p,[remaining,a,b],outcomes,config.followupEnd);
    assert.equal(result.withdrawnParticipants,1);
    assert.equal(result.registered,1);
    assert.equal(result.groups[0].settled,1);
    assert.equal(result.groups[0].metrics.meanNet,6);
    assert.deepEqual(result.groups[0].excluded,{});
  }
});
