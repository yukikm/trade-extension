import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {reproducePlan,unpackEvidence} from '../extension/plan-evidence.js';
import {createLiveService} from '../extension/live-worker.js';
import {assessBundle, parseAssessmentBundle} from '../extension/holdout-assessment.js';
import {holdoutFixture,testRegistration} from './fixtures/holdout.js';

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
  const draft={unit:'USD',value:100,side:'long',entryPrice:100,compareRatio:2,orderDraft:{
    observation:{account:'account',fetchedAt:now},size:{kind:'usd',raw:'100'},ticket:{operation:'net',orderType:'market'},ratioPct:'200'}};
  const estimate = async()=> (await live.estimate('bulk','1:ticket',draft,'SOL',()=>snapshot)).estimate;
  const initial=await estimate();
  assert.deepEqual(initial.assessment.sizes.map(x=>[x.mean,x.bottomMean]),[['4','-30'],['8','-60']]);
  const action = {account:snapshot.account,estimateId:initial.id,clickedAt:now,purpose:'open',orderType:'market'};
  assert.equal((await live.clickDraft('1:ticket',action,()=>snapshot)).id,initial.id);
  assert.equal(await live.clickDraft('1:ticket',{...action,orderType:'limit'},()=>snapshot),null);
  assert.equal(await live.clickDraft('1:ticket',{...action,purpose:'increase'},()=>snapshot),null);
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
