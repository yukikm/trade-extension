import assert from 'node:assert/strict';
import test from 'node:test';
import {guardRoutePolicies,assessGuardFreshness} from '../extension/guard-freshness.js';
import {verify} from '../scripts/verify-guard-observation.mjs';
import '../extension/guard-observation-ui.js';

const {session} = globalThis.PerpAtlasGuardObservation;
const epoch = Date.UTC(2026,11,12);
function fixture(venue) {
  let now = epoch;
  const log = session(venue,()=>{},()=>now,()=>now-epoch);
  const report = log.report;
  function sample(order,override={}) {
    const finish = log.begin();
    const startedAt = now;
    const freshness = assessGuardFreshness({policy:guardRoutePolicies[venue],startedAt,
      receivedAt:startedAt+1000,localUntil:epoch+30000,ruleRevision:'SECRET',
      historyStartedAt:epoch,historyReceivedAt:epoch+400,stateStartedAt:startedAt+400,stateReceivedAt:startedAt+990,
      history:{verified:true,sourceAt:epoch-250,sequence:'SECRET/history'},
      state:{verified:true,sourceAt:epoch,sequence:order},...override});
    now += 1100;
    finish({freshness,observationValidUntil:freshness.reason === 'unmeasured_policy' ? startedAt+5000 : 0,
      account:'SECRET',rules:[{label:'SECRET'}]});
    return report.entries.at(-1);
  }
  return {log,report,sample,wait:ms=>{now+=ms;},advance:ms=>{now+=ms;log.tick();}};
}

test('all production observations preserve original times, omit identifiers and distinguish cached hedge state',()=>{
  for(const venue of Object.keys(guardRoutePolicies)) {
    const {log,report,sample} = fixture(venue);
    const first = sample('SECRET'), next = sample('SECRET2');
    assert.equal(first.elapsedMs,1100);
    assert.equal(first.durationMs,1000);
    assert.equal(first.history.durationMs,400);
    assert.equal(first.history.sourceAgeMs,650);
    assert.equal(first.history.order,'first');
    assert.equal(first.reason,'unmeasured_policy');
    assert.equal(first.validUntil,null);
    assert.equal(first.ttlMs,null);
    assert.equal(next.history.order,'same');
    assert.equal(next.state.order,'changed');
    assert.equal(next.state.durationMs,['gmtrade','jupiter'].includes(venue) ? 400 : 590);
    assert.equal(next.history.receivedAt,epoch+400);
    assert.equal(next.reused,true);
    log.stop('scope_changed');
    assert.ok(!JSON.stringify(report).includes('SECRET'));
    assert.equal(verify(report).reused,1);
  }
});

test('order movement respects numeric nonce and slot coordinates without inferring direction from opaque IDs',()=>{
  for(const [venue,orders] of [['pacifica',['90071992547409929','90071992547409930']],['phoenix',['8/12','9/1']]]) {
    const {sample} = fixture(venue);
    assert.equal(sample(orders[0]).state.order,'first');
    assert.equal(sample(orders[1]).state.order,'advanced');
    assert.equal(sample(orders[0]).state.order,'regressed');
    assert.equal(sample(null).state.order,'unknown');
  }
  const {sample} = fixture('gmtrade');
  sample('2');
  assert.equal(sample('9').state.order,'changed');
});

test('bounded tab session records expiry on the exact boundary, invalidation, and ignores late replies after stop',()=>{
  const {sample,advance,log,report} = fixture('pacifica');
  sample('1');
  advance(3899);
  assert.equal(report.entries.length,1);
  advance(1);
  advance(50);
  assert.deepEqual(report.entries.at(-1),{event:'expired',at:epoch+5000,kind:'observation',deadlineAt:epoch+5000});
  sample('2');
  log.mark('offline');
  log.mark('SECRET');
  advance(5000);
  const late = log.begin();
  log.stop('scope_changed');
  late(null);
  assert.equal(report.entries.length,4);
  assert.equal(report.entries.at(-1).event,'offline');
  assert.equal(verify(report).expired,1);
  const full = fixture('bulk');
  for(let i=0;i<125;i++)full.log.mark('marker');
  assert.equal(full.report.endReason,'limit');
  assert.equal(full.report.entries.length,120);
  assert.equal(verify(full.report).samples,0);
});

test('order event timing is separate opt-in, bounded to known action types and never resets a deadline',()=>{
  const {log:without,report:legacy}=fixture('bulk');
  without.action('ticket','click');
  without.stop();
  assert.equal(legacy.entries.length,0);
  assert.equal(verify(legacy).orderEvents,undefined);
  let now=epoch;
  const log=session('gmtrade',()=>{},()=>now,()=>now-epoch,true);
  const finish=log.begin();
  finish({freshness:{startedAt:epoch,receivedAt:epoch,historyStartedAt:epoch,historyReceivedAt:epoch,
    reason:'unmeasured_policy'},observationValidUntil:epoch+5000});
  log.action('ticket','enter-click');
  log.action('confirm','SECRET');
  log.action('SECRET','click');
  now+=5000;
  log.action('replace','submit');
  log.mark('suspended');
  log.stop();
  log.action('cancel','click');
  const report=log.report;
  assert.equal(report.schema,'guard-observation-v2');
  assert.equal(verify(report).expired,1);
  assert.deepEqual(verify(report).orderEvents,{'ticket/enter-click':1,'replace/submit':1});
  assert.deepEqual(report.entries.map(r=>r.event),['sample','action','expired','action','suspended']);
  assert.ok(!JSON.stringify(report).includes('SECRET'));
  assert.throws(()=>verify({...report,schema:'guard-observation-v1'}));
  for (const patch of [{account:'SECRET'},{activation:'SECRET'},{kind:'SECRET'}]) {
    const copy=structuredClone(report);
    Object.assign(copy.entries[1],patch);
    assert.throws(()=>verify(copy));
  }
});

test('missing or future clocks stay unverified, malformed intervals and extraneous fields are rejected',()=>{
  const {log,sample,report} = fixture('bulk');
  const entry = sample(null,{history:null,state:{sourceAt:epoch+991,verified:true},stateReceivedAt:epoch+990});
  assert.equal(entry.history.verified,false);
  assert.equal(entry.state.ahead,true);
  assert.equal(entry.state.sourceAgeMs,null);
  log.mark('marker');
  log.stop();
  assert.equal(verify(report).clockIssues,1);
  for (const patch of [{account:'SECRET'},{durationMs:50},{reason:'SECRET'},{state:{...entry.state,order:'SECRET'}},
    {observationUntil:epoch+5001},{validUntil:epoch+1},{ttlMs:100}])
    assert.throws(()=>verify({...report,entries:[{...entry,...patch}]}),/Invalid timing report/);
});

test('a synthetic calibrated deadline uses the earliest source age and cannot be extended in a report',()=>{
  const {sample,advance,report,log} = fixture('pacifica');
  const row = sample('1',{policy:{ttlMs:3000,calibration:'synthetic',route:'pacifica'}});
  assert.equal(row.validUntil,epoch+2750);
  assert.equal(row.observationUntil,null);
  advance(1650);
  log.stop();
  assert.equal(report.entries.at(-1).kind,'guard');
  assert.equal(verify(report).expired,1);
  assert.throws(()=>verify({...report,entries:[row]}),/Invalid timing report/);
  row.validUntil++;
  assert.throws(()=>verify({...report,entries:[row]}),/Invalid timing report/);
});

test('a late response is expired immediately unless the response itself fills the final recording slot',()=>{
  for (const markers of [0,119]) {
    let now = epoch;
    const log = session('bulk',()=>{},()=>now,()=>now-epoch);
    for (let i=0;i<markers;i++) log.mark('marker');
    const finish = log.begin();
    now += 5300;
    finish({freshness:{startedAt:epoch,receivedAt:epoch+25,historyStartedAt:epoch,historyReceivedAt:epoch+10,
      stateStartedAt:epoch+10,stateReceivedAt:epoch+25,reason:'unmeasured_policy'},observationValidUntil:epoch+5000});
    log.stop();
    assert.equal(verify(log.report).expired,markers ? 0 : 1);
    if (!markers) {
      log.report.entries.pop();
      assert.throws(()=>verify(log.report),/Invalid timing report/);
    } else {
      assert.equal(log.report.endReason,'limit');
      log.report.endedAt++;
      assert.throws(()=>verify(log.report),/Invalid timing report/);
    }
  }
});

test('offline verification requires due expirations before markers, invalidation, replacement and stop',()=>{
  for (const action of ['marker','offline','sample','stop']) {
    const {sample,wait,log,report} = fixture('bulk');
    sample('A');
    log.mark('marker');
    wait(3900);
    if (action === 'sample') sample('B');
    else if (action !== 'stop') log.mark(action);
    log.stop();
    assert.equal(verify(report).expired,1);
    const entries = report.entries.filter(r => r.event !== 'expired');
    assert.throws(()=>verify({...report,entries}),/Invalid timing report/,action);
    if (action !== 'stop') {
      const expired = report.entries.splice(2,1)[0];
      report.entries.push(expired);
      assert.throws(()=>verify(report),/Invalid timing report/,action);
    }
  }
  const {sample,wait,log,report} = fixture('bulk');
  sample('A');
  sample('B');
  wait(2900); // A would have expired, but B replaced it first.
  log.mark('marker');
  log.stop();
  assert.equal(verify(report).expired,0);
  const [first,replacement] = report.entries;
  for (const [row,at] of [[first,epoch-1],[first,epoch],[replacement,replacement.workerStartedAt]]) {
    const copy = structuredClone(report);
    copy.entries[report.entries.indexOf(row)].observationUntil = at;
    copy.entries.splice(report.entries.indexOf(row)+1,0,{event:'expired',kind:'observation',deadlineAt:at,at:row.at});
    assert.throws(()=>verify(copy),/Invalid timing report/);
  }
});

test('offline movement labels require a previous known coordinate and a route with comparable order',()=>{
  for (const venue of Object.keys(guardRoutePolicies)) {
    const {sample,log,report} = fixture(venue);
    const first = sample('1');
    log.mark('invalidated');
    const next = sample('2');
    sample(null);
    const fresh = sample('3');
    log.stop();
    assert.equal(verify(report).samples,4);
    for (const side of ['history','state']) {
      const directional = venue === 'phoenix' || (side === 'state' && venue === 'pacifica');
      for (const [row,value] of [[first,'regressed'],[first,'same'],[next,'first'],[next,'advanced'],[next,'regressed']]) {
        const copy = structuredClone(report);
        copy.entries[report.entries.indexOf(row)][side].order = value;
        if (row === next && directional && value !== 'first') assert.equal(verify(copy).samples,4);
        else assert.throws(()=>verify(copy),/Invalid timing report/);
      }
    }
    assert.equal(fresh.state.order,'first');
    fresh.state.order = 'changed';
    assert.throws(()=>verify(report),/Invalid timing report/);
  }
});
