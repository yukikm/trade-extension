// No network client. Cards use the production local renderer and, if supplied,
// a separately recorded response accepted by the existing explanation contract.
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {reviewUsd} from '../extension/review-money.js';
import {sizeExplanation} from '../extension/pretrade-explanations.js';
import {planGap} from '../extension/review-explanations.js';
import {validExplanation} from '../extension/explanation-contract.js';

const methods=['display','local','ai'], questions=['mean','gap','hold'];
const orders=[[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]];
const check=(ok,msg)=>{if(!ok) throw Error(msg);};
const fields=(o,keys)=>check(o && typeof o==='object' && !Array.isArray(o) && Object.keys(o).every(k=>keys.includes(k)),'Unexpected field');
const identifier=(value,pattern)=>typeof value==='string' && pattern.test(value);
const personId=id=>identifier(id,/^P(?:0[1-9]|1[0-9]|20)$/);
const finite=n=>Number.isFinite(n) && Math.abs(n)<=1e9;
const median=values=>{
  if(!values.length) return null;
  const v=values.toSorted((a,b)=>a-b);
  return (v[Math.floor((v.length-1)/2)]+v[Math.floor(v.length/2)])/2;
};
const hash=o=>createHash('sha256').update(JSON.stringify(o)).digest('hex');
const choices={mean:['equal-rate','larger-rate','smaller-rate'],gap:['size','entry','exit','cost','residual'],
  hold:['no-common-sample','same-size','depth-missing']};
const optionLabel={'equal-rate':'同じ率','larger-rate':'大きい元本の率が高い','smaller-rate':'小さい元本の率が高い',
  size:'数量',entry:'入口価格',exit:'出口価格',cost:'費用',residual:'決済集計・丸めの差',
  'no-common-sample':'共通の評価例がない','same-size':'表示上の元本が同額','depth-missing':'必要な板資料が欠けている'};
const prompt={mean:'大小の元本で1回平均の金額が違う。元本当たりの平均損益率はどう違うか。',gap:'計画との差に絶対額で最も大きく寄与した項目はどれか。',hold:'比較を保留する直接の理由はどれか。'};
export const syntheticCases={
  mean:[[50,1000,2,500,1],[40,2000,-1,1000,-2],[30,1000,1,500,1]],
  gap:[[-6,2,1,0,0],[1,-2,8,0,0],[1,0,3,-7,0]],
  hold:[['no-common-sample',1000,500],['same-size',500,500],['depth-missing',2000,1000]]
};
const ms=120000;
const policy={participants:20,minimumPairs:15,deadlineMs:ms,timeReduction:0.20,accuracyGain:0.10,
  maxCallUsd:0.02,baseline:'local',missingLatency:'censor at deadline',version:1};

function holdCause(count,large,small,book) {
  const causes=[];
  if(book) causes.push('depth-missing');
  if(!count) causes.push('no-common-sample');
  if(reviewUsd(large,false)===reviewUsd(small,false)) causes.push('same-size');
  check(causes.length===1,'Use one unambiguous displayed hold cause');
  return causes[0];
}

function buildCase(q,values,synthetic,observed) {
  check(Array.isArray(values),'Invalid case');
  let explanation,rows,answer,evidence;
  if(q==='gap') {
    check(values.length===5 && values.every(finite),'Expected five plan effects');
    const names=choices.gap, impacts=Object.fromEntries(names.map((name,i)=>[name,values[i]]));
    const delta=values.reduce((a,b)=>a+b,0);
    const largest=Math.max(...values.map(Math.abs)), winners=names.filter(k=>Math.abs(impacts[k])===largest);
    check(winners.length===1,'Largest effect must be unique');
    answer=winners[0]; evidence='impact-'+answer;
    rows=names.map(k=>({id:'impact-'+k,label:k+' · USD',value:impacts[k]}));
    const planned=synthetic?10:observed.planned;
    check(finite(planned) && (synthetic || ['takeProfit','stopLoss'].includes(observed.scenario)),'Missing observed plan');
    explanation=planGap({key:synthetic?'takeProfit':observed.scenario,net:{planned,actual:planned+delta,delta},attribution:impacts});
    check(explanation.input,'Use equivalent examples with a valid decomposition');
  } else {
    const held=q==='hold';
    const [count,large,largeMean,small,smallMean]=held ? [synthetic?(values[0]==='no-common-sample'?0:40):observed.commonCount,values[1],2,values[2],1] : values;
    if(held) check(values.length===3 && choices.hold.includes(values[0]),'Unknown hold cause');
    else check(values.length===5 && Number.isSafeInteger(count) && count>=10,'Use a shared sample with 10+ cases');
    check([large,small,largeMean,smallMean].every(finite) && large>0 && small>0 && (held?large>=small:large>small),'Invalid case amounts');
    const book=held && values[0]==='depth-missing';
    check(Number.isSafeInteger(count) && count>=0,'Unknown common sample size');
    const cases=synthetic||held?[]:observed.periods;
    if(!synthetic && !held) check(Array.isArray(cases) && cases.length===count &&
      cases.every((r,i)=>{fields(r,['entryTime','exitTime']);return Number.isSafeInteger(r.entryTime) && Number.isSafeInteger(r.exitTime) &&
        r.entryTime>=0 && r.exitTime>=r.entryTime && (!i || r.entryTime>=cases[i-1].entryTime);}) &&
      [observed.training,observed.holdout].every(v=>Number.isSafeInteger(v) && v>0), 'Missing dated evaluation coverage');
    const sim={evaluated:count,current:{count,notional:large,totalExact:String(count*largeMean)},
      comparison:{count,notional:small,totalExact:String(count*smallMean)},training:{count:observed?.training??count},holdout:{count:observed?.holdout??count},cases};
    explanation=sizeExplanation({sim,replay:synthetic,book,execution:book?{status:'pending'}:null});
    if(held) {
      const reason=holdCause(count,large,small,book);
      check(reason===values[0] && !explanation.input,'Hold cause must match displayed data');
      answer=reason;
      evidence={'depth-missing':'depth','no-common-sample':'sample','same-size':'size'}[reason];
      rows=[{id:'sample',label:'共通件数',value:count},{id:'size',label:'比較元本 USD',value:[large,small]},
        {id:'depth',label:'必要な板資料',value:book?'missing':'available'}];
    } else {
      const diff=largeMean/large-smallMean/small;
      answer=diff===0?'equal-rate':diff>0?'larger-rate':'smaller-rate';
      evidence='rates';
      const rates=[largeMean/large*10000,smallMean/small*10000].map(v=>Number(v.toFixed(2)));
      check(explanation.input && ((rates[0]===rates[1])===(diff===0)),'Mean return must be distinguishable at displayed precision');
      rows=[{id:'sample',label:'共通件数',value:count},{id:'size',label:'比較元本 USD',value:[large,small]},
        {id:'mean',label:'1回平均 USD',value:[largeMean,smallMean]},{id:'rates',label:'平均損益率 bp',value:rates}];
    }
  }
  return {q,rows,answer,evidence,explanation};
}

export function prepare(input,now=Date.now()) {
  fields(input,['participants','material','start','end','cases','responses','previous','build','caseReceipts']);
  check(['fixture','consented-beta'].includes(input.participants) && ['synthetic','deidentified-real'].includes(input.material) &&
    identifier(input.build,/^[a-f0-9]{40}$/) && Number.isSafeInteger(input.start) && Number.isSafeInteger(input.end) &&
    now<input.start && input.start<input.end,'Freeze identity, build and schedule before enrollment');
  check(input.previous==null || identifier(input.previous,/^[a-f0-9]{64}$/),'Invalid prior protocol');
  const bank=input.material==='synthetic'?syntheticCases:input.cases;
  check(input.material!=='synthetic' || input.cases==null,'Synthetic cases are built in');
  fields(bank,questions);
  const cards={};
  for(const q of questions) {
    check(Array.isArray(bank[q]) && bank[q].length===3 && new Set(bank[q].map(hash)).size===3,'Three distinct parallel cases per question');
    for(const [i,raw] of bank[q].entries()) {
      const k=q+'-'+i, observed=input.caseReceipts?.[k];
      if(input.material==='deidentified-real') {
        fields(observed,['sourceHash','planned','scenario','commonCount','training','holdout','periods']);
        check(identifier(observed.sourceHash,/^[a-f0-9]{64}$/),'Missing deidentified original card commitment');
      } else check(!observed,'Synthetic and observed materials cannot be combined');
      const c=buildCase(q,raw,input.material==='synthetic',observed), e=c.explanation;
      const supplied=input.responses?.[k];
      if(supplied) {
        fields(supplied,['requestHash','result','source','responseMs','costUsd','callId','failed']);
        check(['synthetic-fixture','validated-provider'].includes(supplied.source) &&
          (input.participants==='fixture' || supplied.source==='validated-provider') &&
          identifier(supplied.callId,/^K\d{6}$/) && (supplied.failed===undefined || typeof supplied.failed==='boolean') && e.input && supplied.requestHash===hash(e.input) &&
          (supplied.failed===true ? supplied.result==null : validExplanation(e.input,supplied.result)) && finite(supplied.responseMs) && supplied.responseMs>=0 &&
          (supplied.costUsd===null || (finite(supplied.costUsd) && supplied.costUsd>=0)),'Unverified or incompatible AI response');
      }
      cards[k]={q,rows:c.rows,answer:c.answer,evidence:c.evidence,local:e.local,
        request:e.input,sourceHash:observed?.sourceHash??null,ai:supplied && !supplied.failed?{text:e.render(supplied.result)}:null,
        call:supplied?{callId:supplied.callId,source:supplied.source,failed:supplied.failed===true,responseMs:supplied.responseMs,costUsd:supplied.costUsd}:null};
    }
  }
  fields(input.responses??{},Object.keys(cards));
  fields(input.caseReceipts??{},Object.keys(cards));
  const calls=Object.values(cards).map(c=>c.call?.callId).filter(Boolean);
  check(calls.length===new Set(calls).size,'Duplicate model call');
  const data={version:1,build:input.build,createdAt:now,participants:input.participants,material:input.material,
    start:input.start,end:input.end,previous:input.previous??null,policy,cards,prompt,options:choices,optionLabel,
    assignments:Object.fromEntries(Array.from({length:policy.participants},(_,n)=>{
      const id='P'+String(n+1).padStart(2,'0');return [id,schedule(id)];
    }))};
  return {data,commitment:hash(data)};
}
function checked(f) {
  check(f && f.commitment===hash(f.data),'Changed study commitment');
  const p=f.data;
  check(identifier(p.build,/^[a-f0-9]{40}$/) && (p.previous==null || identifier(p.previous,/^[a-f0-9]{64}$/)),'Invalid frozen identity');
  const ids=new Set();
  for(const c of Object.values(p.cards)) {
    check(c.sourceHash==null || identifier(c.sourceHash,/^[a-f0-9]{64}$/),'Invalid frozen source ID');
    if (c.call) {
      check(identifier(c.call.callId,/^K\d{6}$/) && !ids.has(c.call.callId),'Invalid frozen generation ID');
      ids.add(c.call.callId);
    }
    if(c.q==='hold') {
      const rows=Object.fromEntries(c.rows.map(r=>[r.id,r.value]));
      check(c.answer===holdCause(rows.sample,...rows.size,rows.depth==='missing'),'Ambiguous frozen answer');
    }
  }
  return p;
}
export function schedule(participant) {
  check(personId(participant),'Use a study token P01–P20');
  const n=Number(participant.slice(1))-1, order=orders[n%6], assignments=[];
  for(let round=0;round<3;round++) for(let offset=0;offset<3;offset++) {
    const q=(offset+round+n)%3;
    assignments.push({step:assignments.length+1,q:questions[q],method:methods[order[(round+q)%3]],case:questions[q]+'-'+((round+Math.floor(n/6))%3)});
  }
  return assignments;
}
export function card(frozen,participant,step) {
  check(personId(participant) && Number.isSafeInteger(step),'Invalid participant or step');
  const p=checked(frozen), entry=p.assignments[participant]?.[step-1];
  check(entry && step===entry.step,'Invalid step');
  const c=p.cards[entry.case], extra=entry.method==='local'?c.local:entry.method==='ai'?c.ai?.text ?? c.local:null;
  return {...entry,prompt:p.prompt[entry.q],choices:p.options[entry.q].map(key=>({key,label:p.optionLabel[key]})),rows:c.rows,explanation:extra??null,
    availability:entry.method==='ai'&&!c.ai?(c.request?'local-fallback-missing-response':'local-fallback-unsupported'):'ready'};
}

export function report(frozen,collection,now=Date.now()) {
  const p=checked(frozen), policy=p.policy;
  fields(collection,['commitment','roster','trials']);
  check(collection.commitment===frozen.commitment && now>=p.end && Array.isArray(collection.roster) && Array.isArray(collection.trials),'Await frozen end or check the commitment');
  const roster=new Map(), trials=new Map(), groups=[];
  for(const person of collection.roster) {
    fields(person,['id','consent','withdrawn']);
    check(personId(person.id) && Object.hasOwn(p.assignments,person.id),'Unknown roster ID');
    check(!roster.has(person.id) && person.consent===(p.participants==='consented-beta') && typeof person.withdrawn==='boolean','Invalid roster');
    roster.set(person.id,person);
  }
  for(const row of collection.trials) {
    fields(row,['participant','step','startedAt','elapsedMs','answer','evidence','evidenceMs','displayMs']);
    check(personId(row.participant) && Number.isSafeInteger(row.step),'Invalid trial participant or step');
    const key=row.participant+'/'+row.step, participant=roster.get(row.participant), entry=p.assignments[row.participant]?.[row.step-1], c=p.cards[entry?.case];
    check(participant && entry?.step===row.step && !trials.has(key) && Number.isSafeInteger(row.startedAt) &&
      row.startedAt>=p.start && row.startedAt+row.elapsedMs<=p.end && Number.isSafeInteger(row.elapsedMs) && row.elapsedMs>=0 && row.elapsedMs<=policy.deadlineMs &&
      (row.answer===null || p.options[entry.q].includes(row.answer)) && (row.evidence===null || c.rows.some(r=>r.id===row.evidence)) &&
      (row.evidence===null ? row.evidenceMs===null : Number.isSafeInteger(row.evidenceMs) && row.evidenceMs>=row.displayMs && row.evidenceMs<=row.elapsedMs) &&
      Number.isSafeInteger(row.displayMs) && row.displayMs>=0 && row.displayMs<=row.elapsedMs,'Invalid trial, timestamps or duplicate assignment');
    trials.set(key,row);
  }
  const enrolled=[...roster.values()].filter(a=>!a.withdrawn);
  for(const {id} of enrolled) {
    let last=-Infinity, gap=false;
    for(const a of p.assignments[id]) {
      const r=trials.get(id+'/'+a.step);
      if(!r) {gap=true;continue;}
      check(!gap && r.startedAt>=last,'Trials must follow their counterbalanced sequence');
      last=r.startedAt+r.elapsedMs;
    }
  }
  const decisions=[];
  for (const q of questions) {
    const paired=new Map();
    for (const method of methods) {
      let correct=0, attempted=0, reached=0, unavailable=0, wrongEvidence=0;
      const misreads={},times=[],display=[];
      const prepared=method==='ai'?Object.values(p.cards).filter(c=>c.q===q && c.call).map(c=>c.call):[];
      const presented=new Set();
      let aiPresentations=0;
      for (const {id} of enrolled) {
        const a=p.assignments[id].find(s=>s.q===q && s.method===method), c=p.cards[a.case], r=trials.get(id+'/'+a.step);
        if(method==='ai' && !c.ai) unavailable++;
        if(!r) continue;
        attempted++;
        display.push(r.displayMs);
        if(method==='ai' && c.ai && c.call) {
          presented.add(c.call.callId);
          aiPresentations++;
        }
        const right=r.answer===c.answer, found=r.evidence===c.evidence;
        if(right) correct++; else {const key=r.answer??'no-answer';misreads[key]=(misreads[key]??0)+1;}
        if(found) {reached++;times.push(r.evidenceMs);} else if(r.evidence!==null) wrongEvidence++;
        if(!paired.has(id)) paired.set(id,{});
        paired.get(id)[method]={right,latency:found?r.evidenceMs:policy.deadlineMs,available:method!=='ai'||Boolean(c.ai)};
      }
      const paid=prepared.filter(c=>c.source==='validated-provider');
      const known=items=>items.reduce((sum,c)=>sum+(c.costUsd??0),0);
      groups.push({q,method,assigned:enrolled.length,attempted,correct,correctRate:enrolled.length?correct/enrolled.length:null,reached,
        medianEvidenceMs:median(times),misreads,wrongEvidence,missing:enrolled.length-attempted,unavailable,
        medianDisplayMs:median(display),distinctGenerationCalls:prepared.length,medianGenerationMs:median(prepared.map(c=>c.responseMs)),
        presentedGenerationCalls:presented.size,aiPresentations,fallbackPresentations:method==='ai'?attempted-aiPresentations:0,
        failedGenerationCalls:prepared.filter(c=>c.failed).length,missingCost:prepared.filter(c=>c.costUsd==null).length,
        providerGenerationCalls:paid.length,knownProviderUsd:known(paid),unpricedProviderCalls:paid.filter(c=>c.costUsd==null).length,
        totalGenerationUsd:prepared.every(c=>c.costUsd!=null)?known(prepared):null,newCallsDuringPresentation:0});
    }
    const pairs=[...paired.values()].filter(a=>a.local && a.ai && a.ai.available);
    const stats=key=>({accuracy:pairs.length?pairs.filter(r=>r[key].right).length/pairs.length:null,latency:median(pairs.map(r=>r[key].latency))});
    const local=stats('local'),ai=stats('ai');
    const enough=pairs.length>=policy.minimumPairs && pairs.length===enrolled.length;
    const overBudget=Object.values(p.cards).some(c=>c.q===q && c.call && (c.call.costUsd==null || c.call.costUsd>policy.maxCallUsd));
    const better=enough && ((ai.accuracy>=local.accuracy && local.latency>0 && ai.latency<=local.latency*(1-policy.timeReduction)) ||
      ((ai.accuracy-local.accuracy)*100+1e-9>=policy.accuracyGain*100 && ai.latency<=local.latency));
    decisions.push({q,pairs:pairs.length,local,ai,aiSupported:Object.values(p.cards).some(c=>c.q===q && c.request),decision:!enough?'unmeasured-or-incomplete':overBudget?'prefer-local-cost':better?'candidate-ai':'prefer-local-no-improvement'});
  }
  return {commitment:frozen.commitment,participants:p.participants,material:p.material,previous:p.previous,
    status:!enrolled.length?'unmeasured':p.participants==='fixture'?'fixture-only':'participant-observations',enrolled:enrolled.length,groups,decisions};
}
const json=async f=>JSON.parse(await readFile(f,'utf8'));
async function cli([op,file,arg,step]) {
  if(op==='prepare') {
    const fixed=prepare(await json(arg));
    await writeFile(file,JSON.stringify(fixed,null,2)+'\n',{flag:'wx',mode:0o600});
    return {commitment:fixed.commitment};
  }
  const fixed=await json(file);
  if(op==='card') return card(fixed,arg,Number(step));
  if(op==='report') return report(fixed,await json(arg));
  throw Error('Use prepare FILE INPUT, card FILE TOKEN STEP, or report FILE RESULTS');
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  cli(process.argv.slice(2)).then(o=>console.log(JSON.stringify(o,null,2))).catch(e=>{console.error(e.message);process.exitCode=1;});
