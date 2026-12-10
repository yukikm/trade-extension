import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {prepare,card,schedule,report} from '../scripts/comprehension-study.mjs';
import {explanationSpec} from '../extension/explanation-contract.js';

const hash=o=>createHash('sha256').update(JSON.stringify(o)).digest('hex');
const config={start:1000,end:10000000,build:'a'.repeat(40),participants:'fixture',material:'synthetic'};
function fixtures() {
  const blank=prepare(config,1),responses={};
  for(const [key,c] of Object.entries(blank.data.cards)) {
    if(!c.request) continue;
    const s=explanationSpec(c.request);
    responses[key]={requestHash:hash(c.request),result:{focus:s.focus[0],evidence:s.required,caveat:s.caveat[0],next:s.next[0]},
      source:'synthetic-fixture',responseMs:425,costUsd:0.001,callId:'K'+String(Object.keys(responses).length+1).padStart(6,'0')};
  }
  return responses;
}
test('18 balanced sequences cross methods with all three parallel examples; respondent cards hide the key',()=>{
  const f=prepare({...config,responses:fixtures()},1);
  const cells=new Map();
  for(let n=1;n<=18;n++) {
    const id='P'+String(n).padStart(2,'0'), seq=schedule(id);
    assert.equal(new Set(seq.map(a=>a.q+a.method)).size,9);
    assert.equal(new Set(seq.map(a=>a.case)).size,9);
    for(const a of seq) cells.set(a.case+a.method,(cells.get(a.case+a.method)??0)+1);
  }
  assert.equal(cells.size,27);
  assert.ok([...cells.values()].every(n=>n===6));
  const a=card(f,'P01',1);
  assert.equal(a.explanation,null);assert.equal(a.answer,undefined);assert.equal(a.evidence,undefined);
  assert.ok(card(f,'P01',4).explanation);
  const held=schedule('P01').find(a=>a.q==='hold' && a.method==='ai');
  assert.equal(card(f,'P01',held.step).availability,'local-fallback-unsupported');
  assert.throws(()=>prepare({...config,participants:'consented-beta',responses:fixtures()},1));
});
test('paired thresholds, distinct call costs, nonresponses and fallback remain explicit for each question',()=>{
  const f=prepare({...config,responses:fixtures()},1), input={commitment:f.commitment,roster:[],trials:[]};
  for(let n=1;n<=18;n++) {
    const id='P'+String(n).padStart(2,'0');
    input.roster.push({id,consent:false,withdrawn:false});
    for(const a of schedule(id)) {
      const c=f.data.cards[a.case];
      input.trials.push({participant:id,step:a.step,startedAt:config.start+a.step*100000,elapsedMs:4000,
        answer:c.answer,evidence:c.evidence,evidenceMs:a.method==='ai'?800:1000,displayMs:50});
    }
  }
  const output=report(f,input,config.end);
  assert.equal(output.status,'fixture-only');
  assert.deepEqual(output.decisions.map(d=>d.decision),['candidate-ai','candidate-ai','unmeasured-or-incomplete']);
  const ai=output.groups.find(g=>g.q==='mean' && g.method==='ai');
  assert.deepEqual([ai.assigned,ai.reached,ai.correctRate,ai.medianEvidenceMs,ai.distinctGenerationCalls],[18,18,1,800,3]);
  assert.equal(ai.totalGenerationUsd,0.003);
  assert.equal(output.groups.find(g=>g.q==='hold' && g.method==='ai').unavailable,18);
  assert.equal(report(f,{...input,trials:[]},config.end).groups[0].missing,18);
  assert.equal(report(f,{...input,roster:[],trials:[]},config.end).status,'unmeasured');
  const bad=structuredClone(input);bad.trials[0].participant='free text';assert.throws(()=>report(f,bad,config.end));
  assert.throws(()=>report(f,{...input,trials:input.trials.slice(1)},config.end));
  assert.throws(()=>report(f,input,config.end-1));
});

test('rejects ambiguous hold reasons, including in an existing committed study',()=>{
  const clear=prepare(config,1);
  const old=structuredClone(clear.data);
  old.cards['hold-1'].rows.find(r=>r.id==='sample').value=0;
  assert.throws(()=>card({data:old,commitment:hash(old)},'P01',1),/unambiguous/);
  const cases={mean:[[10,1000,2,500,1],[10,2000,-1,1000,-2],[10,1000,1,500,1]],
    gap:[[-6,2,1,0,0],[1,-2,8,0,0],[1,0,3,-7,0]],hold:[['no-common-sample',1000,500],['same-size',500,500],['depth-missing',2000,1000]]};
  const caseReceipts={};
  for(const [question,bank] of Object.entries(cases)) for(const [i] of bank.entries()) {
    caseReceipts[question+'-'+i]={sourceHash:'a'.repeat(64),planned:10,scenario:'takeProfit',training:5,holdout:5,
      periods:Array.from({length:10},(_,i)=>({entryTime:2*i,exitTime:2*i+1})),commonCount:question==='hold' && i===0?0:40};
  }
  const data={...config,cases,caseReceipts,material:'deidentified-real'};
  assert.equal(prepare(data,1).data.cards['hold-1'].answer,'same-size');
  caseReceipts['hold-1'].commonCount=0;
  assert.throws(()=>prepare(data,1),/unambiguous/);
});

test('participant, commitment source and generation IDs cannot be coerced from arrays',()=>{
  const f=prepare(config,1);
  const roster=Array.from({length:5},()=>({id:['P01'],consent:false,withdrawn:false}));
  assert.throws(()=>report(f,{commitment:f.commitment,roster,trials:[]},config.end));
  assert.throws(()=>schedule(['P01']));assert.throws(()=>card(f,['P01'],1));
  assert.throws(()=>prepare({...config,build:[config.build]},1));assert.throws(()=>prepare({...config,previous:['f'.repeat(64)]},1));
  const responses=fixtures();responses['mean-0'].callId=['K000001'];assert.throws(()=>prepare({...config,responses},1));
});
test('evidence cannot arrive before the display or after the end of the trial',()=>{
  const f=prepare(config,1), roster=[{id:'P01',consent:false,withdrawn:false}];
  const a=schedule('P01')[0],c=f.data.cards[a.case];
  const row={participant:'P01',step:1,startedAt:config.start,elapsedMs:50,answer:c.answer,evidence:c.evidence,displayMs:20};
  for(const evidenceMs of [19,51]) assert.throws(()=>report(f,{commitment:f.commitment,roster,trials:[{...row,evidenceMs}]},config.end));
  for(const evidenceMs of [20,50]) assert.doesNotThrow(()=>report(f,{commitment:f.commitment,roster,trials:[{...row,evidenceMs}]},config.end));
});
test('preregistered cost counts paid and failed generations even without presentations',()=>{
  const receipts=fixtures();
  const responses={'mean-0':{...receipts['mean-0'],source:'validated-provider',costUsd:0.01},
    'mean-1':{...receipts['mean-1'],source:'validated-provider',failed:true,result:null,costUsd:null}};
  const f=prepare({...config,responses},1);
  const r=report(f,{commitment:f.commitment,roster:[],trials:[]},config.end).groups.find(g=>g.q==='mean' && g.method==='ai');
  assert.deepEqual([r.distinctGenerationCalls,r.aiPresentations,r.presentedGenerationCalls,r.failedGenerationCalls],[2,0,0,1]);
  assert.deepEqual([r.knownProviderUsd,r.providerGenerationCalls,r.unpricedProviderCalls,r.missingCost,r.totalGenerationUsd],[0.01,2,1,1,null]);
});
