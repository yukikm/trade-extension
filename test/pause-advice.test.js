import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/order-decision.js';
import '../extension/history-market.js';
import '../extension/pause-advice.js';
import { createGuardService } from '../extension/guard-evidence.js';
import { assistanceInput } from '../extension/assistance-contract.js';
import { watchPauseSources } from '../extension/pause-dashboard.js';
import { useCommittedHistory } from '../extension/review-history.js';

const {snapshot,compare,totals}=globalThis.PerpAtlasPauseAdvice;
const account='1'.repeat(32), now=1700000000000;
const venues=['bulk','pacifica','phoenix','jupiter','gmtrade'];
function fixture(venue='bulk',purpose='open') {
  const identity={account,pdaIndex:0,subaccount:0};
  const config={...identity,dailyLimit:'100',ruleRevision:'rev',timeZone:'UTC',dailyBasis:'posted-cashflows'};
  const daily={...identity,venue,basis:'posted-cashflows',timeZone:'UTC',status:'verified',net:'-20',currency:'USD',start:now-10000,end:now+10000,
    asOf:now-100,validUntil:now+5000};
  const evidence={...identity,symbol:'SOL',daily,ruleRevision:'rev',ok:true,observedAt:now,validUntil:now+5000,
    position:'0',rules:[{status:'inactive'}],
    sourceFreshness:{verified:true,ledgerAt:now-100,positionAt:now,validUntil:now+2000}};
  const data={status:'bound',unit:'SOL',fingerprint:'original',rawValue:'1',value:1,side:'long'};
  const result={decision:'pass',purpose,side:'long'};
  return {venue,symbol:'SOL',config,evidence,data,result};
}
function recommendation(source,focus='review_rule') {
  return {key:source.key,at:now,until:source.until,stopUntil:source.stopUntil,focus};
}
test('pause evidence preserves the exact ticker and order unit for new markets',()=>{
  const input=fixture();
  input.evidence.symbol=input.data.unit=input.symbol='1000PEPE';
  assert.equal(snapshot(input,now).symbol,input.symbol);
  input.data.unit='PEPE';
  assert.equal(snapshot(input,now),null);
  input.evidence.symbol=input.data.unit=input.symbol='PEPE/USDT';
  assert.equal(snapshot(input,now),null);
});
for(const venue of venues) test(venue+' · only certified entries and increases qualify',()=>{
  for(const purpose of ['open','increase','open-or-increase','reduce','close','reduceOnly','takeProfit',
      'stopLoss','tp/sl','cancel','reverse','unknown',null]) {
    const f=fixture(venue,purpose);
    const s=snapshot(f,now);
    if(['open','increase'].includes(purpose) || purpose==='open-or-increase' && ['jupiter','gmtrade'].includes(venue)) {
      const a=recommendation(s);
      assert.equal(compare(s,a,'observe',now).pause,false);
      assert.equal(compare(s,a,'enforce',now).pause,true);
      assert.equal(compare(s,a,'off',now),null);
      assert.equal(compare(s,a,'enforce',now+1999).pause,true);
      assert.equal(compare(s,a,'enforce',now+2000).pause,false);
      assert.equal(compare(s,a,'enforce',now+5000),null);
      assert.equal(compare(s,a,'enforce',now-1),null);
      assert.equal(compare(s,recommendation(s,'ask_user'),'enforce',now).pause,false);
      f.result.decision='unknown';
      assert.equal(snapshot(f,now),null);
    } else assert.equal(s,null,purpose);
  }
});
test('no additional pause without current source timestamps, even after a fresh local read',()=>{
  for(const sourceFreshness of [undefined,{}, {verified:true,positionAt:now,ledgerAt:now,validUntil:now+5000},
    {verified:true,positionAt:now-5000,ledgerAt:now-100,validUntil:now+5000},
    {verified:true,positionAt:now,ledgerAt:now-100,validUntil:now}]) {
    const f=fixture();
    f.evidence.sourceFreshness=sourceFreshness;
    const s=snapshot(f,now);
    assert.equal(s.stopUntil,0);
    assert.equal(compare(s,recommendation(s),'enforce',now).pause,false);
  }
});
test('purpose selection scopes advice before review and again at confirmation',()=>{
  for (const venue of venues) {
    for (const purpose of ['open','increase','open-or-increase']) {
      const input=fixture(venue,purpose);
      const both=snapshot(input,now,'both');
      if (purpose==='open-or-increase') {
        assert.equal(Boolean(both),['gmtrade','jupiter'].includes(venue));
      } else assert.ok(both);
      for (const target of ['open','increase','open-or-increase','',null,'all']) {
        const selected=snapshot(input,now,target);
        if(purpose!==target || purpose==='open-or-increase') assert.equal(selected,null);
        else {
          assert.equal(compare(selected,recommendation(both),'enforce',now),null);
          assert.equal(compare(selected,recommendation(selected),'enforce',now).pause,true);
        }
      }
    }
  }
});
test('worker evidence on an uncalibrated route allows observation and never authorizes an extra pause', async () => {
  const input = fixture();
  let clock = now - 1;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let holdPosition = false;
  const marker = () => ({ verified:true, sequence:'1', sourceAt:clock });
  const guard = createGuardService({
    clock: () => clock,
    readHistory: async () => ({ historySource:marker(), dailyComplete:true, cashflows:[{ time:clock-100, amount:'-20' }],
      closesComplete:true, closes:[] }),
    readPosition: async () => {
      const stateSource = marker();
      if (holdPosition) { entered.resolve(); await resume.promise; }
      return { position:'0', stateSource };
    },
  });
  // The background handler attaches the saved rule revision after rechecking settings.
  const read = async () => ({ ...await guard('bulk', input.config), ruleRevision:input.config.ruleRevision });
  clock = now;
  input.evidence = await read();
  assert.equal(input.evidence.daily.net, '-20');
  assert.equal(input.evidence.freshness.reason, 'unmeasured_policy');
  assert.equal(input.evidence.validUntil, 0);
  const candidate = snapshot(input, now);
  assert.ok(candidate);
  assert.equal(candidate.stopUntil, 0);
  assert.ok(candidate.until > now && candidate.until <= Math.min(now + 5000, input.evidence.observationValidUntil));
  const advice = recommendation(candidate);
  assert.equal(compare(candidate, advice, 'off', now), null);
  const observed = compare(candidate, advice, 'observe', now);
  assert.equal(observed.predicted, true);
  assert.equal(observed.pause, false);
  assert.equal(compare(candidate, advice, 'enforce', now).pause, false);
  assert.equal(snapshot({ ...input, result:{ ...input.result, purpose:'close' } }, now), null);
  assert.equal(compare(candidate, advice, 'observe', candidate.until), null);
  assert.equal(snapshot(input, candidate.until), null);

  holdPosition = true;
  const pending = read();
  await entered.promise;
  guard.invalidate('bulk', input.config);
  resume.resolve();
  input.evidence = await pending;
  assert.equal(input.evidence.freshness.reason, 'invalidated');
  assert.equal(snapshot(input, now), null);
});

test('a calibrated worker clock bounds extra pauses and withholds an expired source', async () => {
  const input = fixture();
  let clock = now - 1;
  const mark = { verified:true, sequence:'100', sourceAt:now };
  const guard = createGuardService({
    clock: () => clock,
    freshnessPolicies: { bulk:{ route:'synthetic BULK', calibration:'test-only', ttlMs:1500 } },
    readHistory: async () => ({ historySource:mark, dailyComplete:true, cashflows:[], closesComplete:true, closes:[] }),
    readPosition: async () => ({ position:'0', stateSource:mark }),
  });
  const read = async () => ({ ...await guard('bulk', input.config), ruleRevision:input.config.ruleRevision });
  clock = now;
  input.evidence = await read();
  assert.equal(input.evidence.freshness.reason, null);
  const candidate = snapshot(input, now);
  assert.ok(candidate);
  const advice = recommendation(candidate);
  assert.equal(candidate.stopUntil, now + 1500);
  assert.equal(compare(candidate, advice, 'enforce', now + 1499).pause, true);
  assert.equal(compare(candidate, advice, 'enforce', now + 1500), null);
  clock += 1500;
  input.evidence = await read();
  assert.equal(input.evidence.freshness.reason, 'expired');
  assert.equal(snapshot(input, clock), null);
});

test('only BULK supplies posting-day cash flows on the default daily calculation',()=>{
  for (const venue of venues) {
    const f=fixture(venue);
    delete f.config.dailyBasis;
    assert.equal(!!snapshot(f,now),venue==='bulk',venue);
    f.config.dailyBasis='posted-cashflows';
    assert.ok(snapshot(f,now),venue);
    f.evidence.daily.basis='closed-positions';
    assert.equal(snapshot(f,now),null,venue);
  }
});
test('changing a clock proof or extending a receipt lifetime requires a new comparison',()=>{
  for (const edit of [
    e=>delete e.sourceFreshness,e=>e.sourceFreshness.positionAt--,e=>e.sourceFreshness.ledgerAt--,
    e=>e.sourceFreshness.validUntil++,e=>e.sourceFreshness.revision='new',e=>e.observedAt--,
    e=>e.validUntil++,e=>e.daily.validUntil++,e=>e.guardLedger={revision:'new'},
  ]) {
    const f=fixture(),original=snapshot(f,now);
    edit(f.evidence);
    const changed=snapshot(f,now);
    assert.ok(changed);
    assert.equal(compare(changed,recommendation(original),'enforce',now),null,String(edit));
    assert.equal(compare(original,recommendation(changed),'enforce',now),null,String(edit));
  }
});
test('time, owner, rule, side, input and position are pinned to the reviewed evidence',()=>{
  const a=recommendation(snapshot(fixture(),now));
  for(const change of [
    f=>f.config.account='other',f=>f.config.ruleRevision='new',f=>f.config.pdaIndex=1,
    f=>f.evidence.daily.account='other',f=>f.evidence.daily.net='1',f=>f.evidence.daily.asOf++,
    f=>f.evidence.daily.validUntil=now,f=>f.evidence.daily.end=now,f=>f.evidence.daily.status='unknown',
    f=>f.evidence.observedAt=now+1,f=>f.evidence.validUntil=now,f=>f.evidence.position='1',
    f=>f.evidence.rules[0].status='unknown',f=>f.data.fingerprint='changed',f=>f.data.rawValue='1.000000000000000001',
    f=>f.data.side='short',f=>f.data.unit='BTC',f=>f.result.decision='unknown',f=>f.config.accountGeneration='new',
    f=>f.config.dailyOnly=true,f=>f.evidence.pdaConflicted=true,f=>f.evidence.positionsChanged=true]) {
    const f=fixture(); change(f);
    assert.equal(compare(snapshot(f,now),a,'enforce',now),null,String(change));
  }
});
test('exact residual signs and no raw ledger or order fields in the model input',()=>{
  const f=fixture();
  f.config.lossThreshold='100'; f.evidence.rules.push({status:'active',until:now+1800});
  f.result.decision='pause';
  for (const [net,state] of [['-99.999999999999999999999999999999','positive'],['-100','zero'],
    ['-100.000000000000000000000000000001','negative']]) {
    f.evidence.daily.net=net;
    const s=snapshot(f,now);
    assert.deepEqual(assistanceInput('pause',s.values,'ja'),{version:3,scope:'personal',task:'pause',locale:'ja',
      facts:['daily_remaining_'+state,'waiting_remaining_positive','eligible_count_positive']});
    assert.equal(compare(s,recommendation(s,'ask_user'),'enforce',now).baseline,true);
    assert.equal(compare(s,recommendation(s,'invalid'),'enforce',now),null);
    assert.equal(compare(s,recommendation(s),'enforce',now+1800),null);
  }
});
test('agreement denominator excludes missing comparisons',()=>{
  assert.deepEqual(totals([]),{n:0,excess:0,missed:0,agreement:null});
  const rows=[{predicted:true,baseline:true},{predicted:false,baseline:true},
    {predicted:true,baseline:false},{predicted:false,baseline:false}];
  assert.deepEqual(totals(rows),{n:4,excess:1,missed:1,agreement:50});
});
test('dashboard accepts a single matching top-frame source only, scoped to its journal revision',async()=>{
  const ports=[],api={tabs:{query:async()=>[1,2].map(id=>({id,url:'https://app.pacifica.fi/trade/SOL'})),
    connect(id,options){
      assert.equal(options.frameId,0);
      const p={onDisconnect:{addListener(fn){p.drop=fn;}},onMessage:{addListener(fn){p.receive=fn;}},disconnect(){p.closed=true;}};
      ports.push(p);return p;
    }}};
  const sources=watchPauseSources(api,()=>{});
  await Promise.resolve();
  const value={op:'source',venue:'pacifica',account,side:'long',mode:'observe',values:{},symbol:'SOL',id:'n',until:Date.now()+60000};
  useCommittedHistory({revision:'global',accountRevisions:{}});
  ports[0].receive(value);
  assert.equal(sources.read(),null);
  useCommittedHistory({revision:'global',accountRevisions:{[JSON.stringify(['pacifica',account])]:'scoped'}});
  assert.equal(sources.read().owner.revision,'scoped');
  ports[1].receive({...value,symbol:'ETH'});
  assert.equal(sources.read().revision,'n');
  ports[1].receive(value);assert.equal(sources.read(),null);
  ports[1].drop(); assert.equal(sources.read().revision,'n');
  ports[0].receive({op:'withdraw',id:'n'});assert.equal(sources.read(),null);
  sources.close();assert.equal(ports[0].closed,true);
});
