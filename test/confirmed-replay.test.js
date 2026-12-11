import test from 'node:test';
import assert from 'node:assert/strict';
import {createGuardService} from '../extension/guard-evidence.js';
import {nativeEntryPlan} from '../extension/native-plan.js';
import {timedBulkReceipt} from '../extension/bulk-receipt.js';
import {confirmedRules} from '../extension/confirmation-ledger.js';
import {confirmationPlans,replayConfirmations} from '../extension/confirmed-replay.js';

const account='1'.repeat(32), time=Date.UTC(2026,11,9,14,59,59);
const settings={account,pdaIndex:0,subaccount:0,dailyLimit:'200',lossThreshold:'200',cooldownMs:60000,timeZone:'Asia/Tokyo',ruleRevision:'r1',ruleVersion:1};
const thresholds={dailyLimit:'50',lossThreshold:'30',cooldownMs:60000};
async function fixture(history={}, config=settings) {
  const source={coverage:'verified all-market read',dailyComplete:true,closesComplete:true,
    cashflows:[{time:time-5000,amount:'-55'},{time:time+500,amount:'-1000'}],
    closes:[{time:time-5000,pnl:'-35'},{time:time+500,pnl:'-1000'}],...history};
  let now=time-2;
  const marker=()=>({sourceAt:now,sequence:String(now),verified:true});
  const lookup=createGuardService({clock:()=>now,
    freshnessPolicies:{bulk:{ttlMs:5000,calibration:'confirmed-replay-fixture'}},
    readHistory:async()=>({...source,historySource:marker()}),
    readPosition:async()=>({position:'0',stateSource:marker()})});
  now=time;
  const evidence=await lookup('bulk',config);
  const capture=({receipt=true, ...patch}={}) => {
    const plan=nativeEntryPlan('bulk',{...config,eventId:crypto.randomUUID(),side:'long',value:1,rawQuantity:'1',unit:'SOL',
      purpose:'open',orderType:'limit',clickedAt:time+100,clickLedger:structuredClone(evidence.guardLedger),...patch},null,time+5000);
    if (receipt) plan.bulkReceipt=timedBulkReceipt(plan,{orderId:account,status:'resting',limitPrice:'100',submittedAt:plan.time+1},plan.time+2);
    return plan;
  };
  return {capture,source,evidence,lookup,advance:()=>{now++;}};
}
const fill=(p,time,action='新規')=>({type:'fill',planId:p.id,orderId:account,time,action,price:'100',fee:'0',quantity:'1',confirmedOrder:true});
const claim=(plan,fills)=>({plan,fills});
const position=(fills,net='-12')=>({venue:'bulk',account,symbol:'SOL-USD',closedAt:time+180000,events:fills,netExact:net,costExact:'0'});

test('source revision and rule settings survive later corrections, fee revision, delayed fills and midnight',async()=>{
  const {capture,source,lookup,advance}=await fixture();
  const a=capture(), b=capture(), l=a.capture.clickLedger;
  assert.ok(l.revision);
  assert.deepEqual(l.closes,[{time:time-5000,pnl:'-35'}]);
  assert.deepEqual(l.cashflows,[{time:time-5000,amount:'-55'}]);
  assert.deepEqual([confirmedRules(a).daily.status,confirmedRules(a).cooldown.status],['inactive','inactive']);
  source.cashflows[0].amount='100'; source.closes[0].pnl='100';
  lookup.invalidate('bulk',settings);
  advance();
  const corrected=await lookup('bulk',settings);
  assert.notEqual(corrected.guardLedger.revision,l.revision);
  assert.equal(l.cashflows[0].amount,'-55');
  assert.equal(confirmedRules(a,thresholds).daily.time,time-5000);
  assert.equal(confirmedRules(a,thresholds).cooldown.time,time-5000);
  const first=[fill(a,time+60000),fill(a,time+60001,'増玉')], second=[fill(b,time+80000)];
  const x=position(first), y=position(second,'7.25');
  const links=new Map([[x,new Map([[a.id,claim(a,first)]])],[y,new Map([[b.id,claim(b,second)]])]]);
  const report=replayConfirmations([a,b],links,thresholds);
  for(const row of Object.values(report.scenarios))
    assert.deepEqual(row,{assessed:2,skipped:2,held:0,disabled:0,avoided:'12',forgone:'7.25'});
  x.netExact='-14';
  assert.equal(replayConfirmations([a,b],links,thresholds).scenarios.either.avoided,'14');
  assert.equal(confirmedRules(a,thresholds).daily.time,time-5000);
});

test('entry scope, old or missing confirmation, ambiguous allocation and unknown history stay separate',async()=>{
  const {capture}=await fixture({dailyComplete:false,closesComplete:false,closes:[]});
  const p=capture(), old=capture({receipt:false}), bad=capture({ruleRevision:'later'}), add=capture({purpose:'increase'}), unlinked=capture();
  assert.equal(confirmedRules(old),null);
  assert.equal(bad.capture.clickLedger,undefined);
  assert.equal(capture({clickedAt:time+1500}).capture.clickLedger,undefined);
  assert.deepEqual(confirmationPlans([p,{...p,account:'other'},old,{...p,time:time+99999}],p,time+110),[p,old]);
  const open=fill(p,time+200), added=fill(add,time+300,'増玉'), pos=position([open,added]);
  const links=new Map([[pos,new Map([[p.id,claim(p,[open])],[add.id,claim(add,[added])]])]]);
  const r=replayConfirmations([p,add,old,unlinked],links,thresholds);
  assert.equal(r.matched,2);
  assert.equal(r.rows[0].reason,'allocation');
  assert.equal(r.rows[1].reason,'allocation');
  assert.equal(r.rows[2].ledgerReason,'route');
  assert.equal(r.rows[3].reason,'unmatched');
  assert.equal(r.scenarios.either.held,4);
  assert.equal(r.scenarios.either.avoided,null);
  assert.equal(r.rows[0].states.daily,'unknown');
  assert.equal(r.rows[0].states.cooldown,'unknown');
});

test('daily boundary and coverage preserve independent cooldown, and future costs cannot cross a limit',async()=>{
  const past={time:time-86400000,amount:'-800'};
  const {capture}=await fixture({cashflows:[past,{time:time+100,amount:'-500'}],closesCoveredFrom:time-5000});
  const p=capture();
  assert.equal(confirmedRules(p,thresholds).daily.status,'inactive');
  assert.equal(confirmedRules(p,thresholds).cooldown.status,'active');
  assert.equal(confirmedRules(p,{...thresholds,lossThreshold:'100'}).cooldown.status,'unknown');
  assert.equal(replayConfirmations([p],new Map(),thresholds,time-1).matched,0);
});

test('no final decision is inferred from a click alone, an old button flag or a different linked order',async()=>{
  const {capture}=await fixture(), p=capture();
  for (const plan of [capture({receipt:false}), {...p,venue:'gmtrade'}, {...p,ignoreBulkReceipt:true},
    {...p,bulkReceipt:{...p.bulkReceipt,submittedAt:p.time-1}}, {...p,bulkReceipt:{...p.bulkReceipt,submittedAt:p.time+15000}},
    {...p,bulkReceipt:{...p.bulkReceipt,source:undefined},capture:{...p.capture,guardRoute:'bulk.order-button.v1'}}]) {
    assert.equal(confirmedRules(plan),null);
  }
  const wrong={...fill(p,time+60000),orderId:'other'};
  const pos=position([wrong]);
  const report=replayConfirmations([p],new Map([[pos,new Map([[p.id,claim(p,[wrong])]])]]),thresholds);
  assert.equal(report.matched,0);
  assert.equal(report.scenarios.either.assessed,0);
  assert.equal(replayConfirmations([p],new Map(),thresholds,p.time).rows[0].ledgerReason,'route');
});

test('exit and unverified captures stay out of entry coverage and rule replay', async () => {
  const {capture} = await fixture();
  const confirmation = {route:'bulk.order-button.v1', activation:'click', decision:'pass', observedAt:time};
  const recorded = purpose => capture({purpose, confirmation, documentId:'doc-1', inputRevision:1, receipt:false});
  const entries = ['open', 'increase', 'open-or-increase', 'reverse'].map(recorded);
  const others = ['close', 'reduce', 'unknown'].map(recorded);
  const legacy = entries[0];
  entries.push({...legacy, id:'older-entry', capture:{rawQuantity:'1'}});
  others.push({...legacy, id:'unclassified', capture:{confirmation}});
  const plans = [...entries, ...others];
  const event = fill(others[0], time + 200);
  const pos = position([event]);
  const linked = new Map([[pos, new Map([[others[0].id, claim(others[0], [event])]])]]);
  assert.deepEqual(confirmationPlans(plans, entries[0]), entries);
  const report = replayConfirmations(plans, linked, thresholds, Infinity, [pos]);
  assert.deepEqual(report.rows.map(row => row.plan), entries);
  assert.equal(report.matched, 0);
  assert.equal(report.uncovered.length, 1);
  assert.equal(report.scenarios.either.held, entries.length);
});
