import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {reproducePlan,unpackEvidence} from '../extension/plan-evidence.js';
import {createLiveService} from '../extension/live-worker.js';
import {assessBundle, parseAssessmentBundle} from '../extension/holdout-assessment.js';
import {dailyOpeningTails} from '../extension/daily-pnl.js';
import {holdoutFixture,testRegistration,assessmentContext} from './fixtures/holdout.js';

test('an observed new USD order displays and saves the exact independent result and rejects superseded evidence',async()=>{
  const bundle = holdoutFixture();
  const now = bundle.rule.evaluationTo;
  let reads = 0;
  function source() {
    const text=JSON.stringify(bundle), digest=createHash('sha256').update(text).digest('hex');
    return {text,digest,registration:testRegistration(parseAssessmentBundle(text).rule)};
  }
  const saved = [];
  const live = createLiveService({clock:()=>now, readLot:async()=>({unit:'SOL',step:'1',rounding:'floor'}),
    assess:async context=>{
      reads++;
      const parsed=parseAssessmentBundle(JSON.stringify(bundle));
      return assessBundle({...parsed,registration:testRegistration(parsed.rule),digest:source().digest},context);
    }, assessmentVersion:async()=>source(), savePlan:async plan=>saved.push(plan)});
  const snapshot={account:'account',complete:true,fetchedAt:now,validUntil:now+5000,mode:'net',orders:[],positions:[]};
  const draft={dailyPnl:50,dailyTimeZone:'UTC',dailyEnteredAt:now,unit:'USD',value:100,side:'long',entryPrice:100,compareRatio:2,orderDraft:{
    observation:{account:'account',fetchedAt:now},size:{kind:'usd',raw:'100'},ticket:{operation:'net',orderType:'market'},ratioPct:'200'}};
  const estimate = async()=> (await live.estimate('bulk','1:ticket',draft,'SOL',()=>snapshot)).estimate;
  const initial=await estimate();
  assert.deepEqual(initial.assessment.sizes.map(x=>[x.mean,x.bottomMean]),[['4','-30'],['8','-60']]);
  assert.deepEqual([initial.dailyProjection.current,initial.dailyProjection.comparison],[20,-10]);
  assert.equal(initial.dailyProjection.changes[0].receipt.matched,100);
  const action = {account:snapshot.account,estimateId:initial.id,clickedAt:now,purpose:'open',orderType:'market'};
  assert.equal((await live.clickDraft('1:ticket',action,()=>snapshot)).id,initial.id);
  assert.equal(await live.clickDraft('1:ticket',{...action,orderType:'limit'},()=>snapshot),null);
  assert.equal(await live.clickDraft('1:ticket',{...action,purpose:'increase'},()=>snapshot),null);
  for (const changed of [{}, {orderType:'limit'}, {purpose:'increase'}]) {
    const click = {...action, eventId:crypto.randomUUID()};
    live.prepareConfirmation('bulk','1:ticket',click,()=>snapshot);
    // The native click invalidates the source before the dialog check finishes.
    const pinned = await live.confirmationDraft('1:ticket',{...click,...changed},()=>null);
    assert.equal(pinned?.id ?? null, Object.keys(changed).length ? null : initial.id);
  }
  await live.save('1:ticket',initial.id,()=>snapshot);
  assert.deepEqual(saved[0].assessment,initial.assessment);
  const earlier=await estimate();
  bundle.orders.windows[2].orders[1].feeCashUsd=null;
  assert.equal(await live.clickDraft('1:ticket',{...action,estimateId:earlier.id},()=>snapshot),null);
  await assert.rejects(live.save('1:ticket',earlier.id,()=>snapshot));
  const corrected=await estimate();
  const archived=saved[0].assessmentArchive;
  assert.notEqual((await unpackEvidence(archived.bundle)),source().text);
  assert.equal((await reproducePlan(saved[0])).assessment.state,'matched');
  assert.equal(corrected.assessment.status,'held');
  assert.equal(corrected.dailyProjection.current,null);
  assert.equal(corrected.assessment.exclusions.order_fees,1);
  assert.ok(corrected.current.takeProfit>0 && corrected.current.stopLoss<0);
  await live.save('1:ticket',corrected.id,()=>snapshot);
  assert.deepEqual(saved[1].assessment,corrected.assessment);
  draft.orderDraft.ticket.orderType='limit';
  assert.equal((await estimate()).assessment,null);
  draft.orderDraft.ticket.orderType='market';
  snapshot.orders=[{side:'long'}];
  assert.equal((await estimate()).assessment,null);
  snapshot.orders=[]; snapshot.positions=[{unit:'SOL',quantity:'1',side:'long'}];
  assert.equal((await estimate()).assessment,null);
  assert.equal(reads,3);
});

test('daily tail keeps all costs of unfilled and partially filled orders at the original matched signals',()=>{
  const raw=holdoutFixture();
  for (const window of raw.orders.windows) {
    const [small,large]=window.orders;
    if (small.exits[0].levels[0][0] !== '70') continue;
    small.terminal.filledQuantity='0'; small.entries=[]; small.exits=[]; small.feeCashUsd='-45';
    large.terminal.filledQuantity='1'; large.entries[0].levels[0][1]='1'; large.exits[0].levels[0][1]='1'; large.feeCashUsd='-40';
    for (const receipt of raw.settlements.filter(r=>r.entryTime===window.entryTime)) {
      if (receipt.notionalUsd==='100') { receipt.fills=[]; continue; }
      receipt.fills[0].quantity=receipt.fills[0].after=receipt.fills[1].quantity=receipt.fills[1].before='1';
    }
  }
  const parsed=parseAssessmentBundle(JSON.stringify(raw));
  const a=assessBundle({...parsed,registration:testRegistration(parsed.rule)},assessmentContext(parsed.rule));
  const tails=dailyOpeningTails(a,[100,200]);
  assert.deepEqual(tails.map(r => r.amount),['-45','-70']);
  const worst=a.periods.flatMap(p=>p.rows).find(row=>row.time===tails[0].caseTimes[0]);
  assert.deepEqual(worst.cash.map(c=>[c.state,c.grossUsd,c.feeUsd]),[['unfilled','0','-45'],['partial','-30','-40']]);
});

test('a qualified frozen rule uses all 99 matched pairs after one allowed exclusion, never the one-sided outcome',()=>{
  const raw=holdoutFixture();
  Object.assign(raw.rule,{minCount:99,maxMissingPct:'1',maxGapUsd:['100','100']});
  raw.orders.windows[2].orders[1].feeCashUsd=null;
  const parsed=parseAssessmentBundle(JSON.stringify(raw));
  const evaluate=()=>assessBundle({...parsed,registration:testRegistration(parsed.rule)},assessmentContext(parsed.rule));
  const eligible=evaluate(), tails=dailyOpeningTails(eligible,[100,200]);
  assert.deepEqual([eligible.status,eligible.count,eligible.universe],['eligible',99,100]);
  assert.deepEqual(tails.map(t=>[50+Number(t.amount),t.matched,t.universe,t.count]),[[20,99,100,10],[-10,99,100,10]]);
  const matched=eligible.periods[0].rows.find(r=>!r.reasons);
  matched.cash[0].feeUsd='-1';
  assert.equal(dailyOpeningTails(eligible,[100,200]),null);
  matched.cash[0].feeUsd='0'; matched.cashBy[1]=null;
  assert.equal(dailyOpeningTails(eligible,[100,200]),null);
  const badCount=evaluate(); badCount.periods[0].count--;
  assert.equal(dailyOpeningTails(badCount,[100,200]),null);
  parsed.rule.maxMissingPct='0.99';
  assert.equal(dailyOpeningTails(evaluate(),[100,200]),null);
});
