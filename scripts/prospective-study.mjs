// Local, prospective forecast evaluation. Each file is created once. The
// aggregate contains neither study-participant tokens nor order references.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMarketSymbol } from '../extension/markets.js';

const methods = ['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade'];
const statuses = ['not-ordered', 'unfilled', 'open', 'unmatched', 'condition-changed', 'incomplete-costs', 'withdrawn', 'settled'];
const thresholds = { minimumSettlements:30, minimumParticipants:5, minimumMatchRate:0.8, discrepancySd:0.5 };
const check = (ok, message) => { if (!ok) throw Error(message); };
const finite = n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1e12;
const time = n => Number.isSafeInteger(n) && n > 0 && n <= 8.64e15;
const signature = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const exact = (r, keys) => check(r && typeof r === 'object' && !Array.isArray(r) &&
  Object.keys(r).every(k => keys.includes(k)), 'Unknown input field');
const matches = (v, pattern) => typeof v === 'string' && pattern.test(v);
const sha = v => matches(v, /^[a-f0-9]{64}$/);
const seal = data => ({ data, sha256:signature(data) });
function unseal(record) {
  check(record && sha(record.sha256) && record.sha256 === signature(record.data), 'Study commitment differs');
  return record.data;
}
const mean = rows => rows.length ? rows.reduce((sum,n) => sum+n,0)/rows.length : null;
const tailMean = rows => mean(rows.toSorted((a,b) => a-b).slice(0,Math.ceil(rows.length/10)));
const receiptFields = ['fees','funding','borrow','network'];

export function freezeProtocol(request, now=Date.now()) {
  exact(request,['source','start','end','followupEnd','conditions','build']);
  check(['synthetic','consented-beta'].includes(request.source) && matches(request.build, /^[a-f0-9]{40}$/), 'Expected dataset source and extension commit');
  check(time(now) && time(request.start) && time(request.end) && time(request.followupEnd) &&
    now < request.start && request.start < request.end && request.end < request.followupEnd, 'Freeze before observation starts');
  check(Array.isArray(request.conditions) && request.conditions.length>0 && request.conditions.length<=120,'Specify the condition strata');
  const ids = new Set();
  for (const c of request.conditions) {
    exact(c,['id','venue','symbol','side','type','size','unit','currency','holdMinutes','takeProfitBps','stopLossBps','model']);
    check(matches(c.id, /^C\d{2,3}$/) && !ids.has(c.id) && methods.includes(c.venue) &&
      isMarketSymbol(c.symbol) && ['long','short'].includes(c.side) && ['limit','market'].includes(c.type) &&
      finite(c.size) && c.size>0 && [c.symbol,'USD','USDC'].includes(c.unit) && ['USD','USDC'].includes(c.currency) &&
      Number.isSafeInteger(c.holdMinutes) && c.holdMinutes>0 && c.holdMinutes<=43200 &&
      [c.takeProfitBps,c.stopLossBps].every(n=>finite(n) && n>0) &&
      ['historical-net','historical-net-similar'].includes(c.model), 'Invalid condition or duplicate stratum');
    ids.add(c.id);
  }
  return seal({version:1, frozenAt:now, thresholds, ...request});
}

export function captureForecast(protocol, input, now=Date.now()) {
  const p=unseal(protocol);
  exact(input,['id','participant','condition','consent','state','mean','downside','cost']);
  check(time(now) && p.start<=now && now<p.end && matches(input.id, /^T\d{6}$/) && matches(input.participant, /^P\d{3}$/) &&
    matches(input.condition, /^C\d{2,3}$/) && p.conditions.some(c=>c.id===input.condition) && input.consent===(p.source==='consented-beta') &&
    ['shown','held'].includes(input.state), 'Capture requires an enrolled participant, condition and open period');
  const values=[input.mean,input.downside,input.cost];
  check(input.state==='held' ? values.every(v=>v===undefined) : values.every(finite) && input.downside<=input.mean,
    'A held prediction has no amounts; a displayed prediction needs the three original amounts');
  return seal({protocol:protocol.sha256, capturedAt:now, ...input});
}

function conditionOutcome(c, observed) {
  const keys=Object.keys(c).filter(k=>k!=='id');
  exact(observed,keys);
  return keys.every(k=>c[k]===observed[k]);
}

export function evaluate(protocol, records, outcomes, now=Date.now()) {
  const p=unseal(protocol);
  check(time(now) && now>=p.followupEnd && Array.isArray(records) && Array.isArray(outcomes),'Await end of follow-up');
  const plans=new Map(), participantWithdrawals=new Set(), results=new Map(), claims=new Map();
  for (const record of records) {
    const r=unseal(record);
    check(r.protocol===protocol.sha256 && !plans.has(r.id),'Duplicate forecast or foreign protocol');
    const {protocol:unused,capturedAt,...input}=r;
    captureForecast(protocol,input,capturedAt);
    plans.set(r.id,r);
  }
  for (const out of outcomes) {
    exact(out,['id','forecastHash','state','orderRef','positionRef','submittedAt','closedAt','observed','evidence','gross',...receiptFields]);
    const r=plans.get(out.id);
    check(matches(out.id, /^T\d{6}$/) && r && !results.has(out.id) && out.forecastHash===signature(r) && statuses.includes(out.state),'Duplicate outcome or unknown forecast');
    results.set(out.id,out);
    if(out.state==='withdrawn') participantWithdrawals.add(r.participant);
  }
  // One withdrawal covers all records for the participant, regardless of file order.
  for (const out of results.values()) {
    if (participantWithdrawals.has(plans.get(out.id).participant)) continue;
    if(out.state==='settled') {
      check(matches(out.orderRef, /^O\d{6}$/) && matches(out.positionRef, /^R\d{6}$/),'Use anonymous source references');
      // Reusing a position or order makes every remaining affected allocation uncertain.
      for (const ref of [out.orderRef,out.positionRef]) claims.set(ref,(claims.get(ref)??0)+1);
    } else check(Object.keys(out).every(k=>['id','forecastHash','state'].includes(k)),'Only settled outcomes carry amounts or evidence');
  }
  const groups=new Map();
  for (const c of p.conditions) for (const sign of ['positive','negative','flat','held']) {
    groups.set(c.id+'/'+sign,{condition:c.id,sign,enrolled:0,people:new Set(),eligible:0,matched:[],excluded:{}});
  }
  for (const r of plans.values()) {
    if(participantWithdrawals.has(r.participant)) continue;
    const sign=r.state==='held'?'held':r.mean>0?'positive':r.mean<0?'negative':'flat';
    const key=r.condition+'/'+sign;
    const g=groups.get(key), out=results.get(r.id);
    g.enrolled++;
    let state=out?.state ?? 'no-followup';
    if(r.state==='held') state='held';
    else g.eligible++;
    if(state==='settled') {
      const c=p.conditions.find(c=>c.id===r.condition);
      if(claims.get(out.orderRef)!==1 || claims.get(out.positionRef)!==1 || out.evidence!=='unique-direct-exchange-ledger') state='unmatched';
      else if(!time(out.submittedAt) || !time(out.closedAt) || !(r.capturedAt<out.submittedAt && out.submittedAt<p.end &&
        out.submittedAt<=out.closedAt && out.closedAt<=p.followupEnd)) state='outside-window';
      else if(!conditionOutcome(c,out.observed)) state='condition-changed';
      else if(!finite(out.gross) || !receiptFields.every(k=>finite(out[k]))) state='incomplete-costs';
      else {
        const cost=receiptFields.reduce((sum,k)=>sum+out[k],0);
        g.matched.push({net:out.gross-cost,cost,r});
        g.people.add(r.participant);
      }
    }
    if(state!=='settled') g.excluded[state]=(g.excluded[state]??0)+1;
  }
  const rows=Array.from(groups.values(),g=>{
    const n=g.matched.length, values=g.matched.map(r=>r.net), net=mean(values), downside=tailMean(values);
    const sd=n<2?null:Math.sqrt(values.reduce((sum,v)=>sum+(v-net)**2,0)/(n-1));
    const errors=g.matched.map(i=>i.net-i.r.mean), costErrors=g.matched.map(i=>i.cost-i.r.cost);
    const rate=g.eligible?n/g.eligible:null;
    const enough=n>=p.thresholds.minimumSettlements && g.people.size>=p.thresholds.minimumParticipants && rate>=p.thresholds.minimumMatchRate;
    const assess=n>0 && (p.source==='synthetic' || g.people.size>=p.thresholds.minimumParticipants);
    const predictedDownside=mean(g.matched.map(i=>i.r.downside));
    const discrepancy=n?Math.max(Math.abs(mean(errors)),Math.abs(mean(costErrors)),Math.abs(downside-predictedDownside)):null;
    return {condition:g.condition,sign:g.sign,registered:g.enrolled,shown:g.eligible,settled:n,settledParticipants:g.people.size,
      rate,excluded:g.excluded, metrics:assess?{meanNet:net,meanCost:mean(g.matched.map(i=>i.cost)),sampleSd:sd,
        worstDecileMean:downside,meanNetError:mean(errors),meanCostError:mean(costErrors),downsideError:downside-predictedDownside}:null,
      calibration:!enough?'insufficient':discrepancy>sd*p.thresholds.discrepancySd?'review':'retain'};
  });
  const bias=p.conditions.map(c=>{
    const [positive,negative]=['positive','negative'].map(sign=>rows.find(g=>g.condition===c.id && g.sign===sign));
    const difference=positive.rate==null || negative.rate==null?null:positive.rate-negative.rate;
    return {condition:c.id,positiveMinusNegativeMatchRate:difference,bothSignsObserved:Boolean(positive.shown && negative.shown)};
  });
  return {version:p.version,source:p.source,protocol:protocol.sha256,thresholds:p.thresholds,bias,
    withdrawnParticipants:participantWithdrawals.size,registered:rows.reduce((n,g)=>n+g.registered,0),
    result:p.source==='synthetic'?'fixture-only':rows.some(g=>g.settled)?'observed':'unverified',groups:rows};
}

const json = async file=>JSON.parse(await readFile(file,'utf8'));
const create = (file,value)=>writeFile(file,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
async function main([operation,dir,input]) {
  check(dir && ['init','capture','report'].includes(operation),'Usage: node scripts/prospective-study.mjs init|capture|report PRIVATE_DIR INPUT.json');
  const source=await json(input);
  if(operation==='init') {
    const fixed=freezeProtocol(source);
    await mkdir(dir,{mode:0o700});
    await create(join(dir,'protocol.json'),fixed);
    return {commitment:fixed.sha256};
  }
  const protocol=await json(join(dir,'protocol.json'));
  if(operation==='capture') {
    const r=captureForecast(protocol,source);
    await create(join(dir,r.data.id+'.json'),r);
    return {id:r.data.id,commitment:r.sha256};
  }
  const files=(await readdir(dir)).filter(f=>/^T\d{6}\.json$/.test(f));
  return evaluate(protocol,await Promise.all(files.map(f=>json(join(dir,f)))),source);
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then(r=>console.log(JSON.stringify(r,null,2))).catch(e=>{console.error(e.message);process.exitCode=1;});
