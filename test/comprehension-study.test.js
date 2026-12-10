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
