// Freeze only the public inputs consumed by market replay. Private account
// evidence remains in the plan fields covered by the account-erasure policy.
import { tr } from './i18n.js';
import { replay } from './analysis.js';
import { replayInterval } from './replay-signal.js';
import { replaySummary } from './replay-summary.js';
import { demoExecutionEvidence, parseExecutionEvidence } from './execution-evidence.js';
import { assessBundle, parseAssessmentBundle } from './holdout-assessment.js';
import { archiveCostSchedule, parseCostSchedule } from './historical-costs.js';
import { restoreRecordedBooks } from './public-book-archive.js';
import { executionEstimate } from './execution-estimate.js';

const engine = 'market-replay/2';
const holdoutEngine = 'holdout-assessment/2';
const barFields = ['time','availableAt','revision','availabilityBasis','isFinal','open','high','low','close','openExact','closeExact','volume','volumeExact'];
const inputs = ['side','notional','compareNotional','holdMinutes','feeBps','slippageBps','carryBpsPerHour','signalMode','thresholdPct','exitMode','targetPct','stopPct'];
const marketFields = ['exchange','symbol','mode','intervalMs','priceBasis','spotSource','perpSource','retrievedAt','fetchedAt','spotFetchedAt','perpFetchedAt','until','availabilityBasis'];
const pick = (o,keys) => Object.fromEntries(keys.filter(k=>o?.[k] !== undefined).map(k=>[k,o[k]]));
const enc = new TextEncoder();
async function hex(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}
export async function packEvidence(text) {
  const bytes = enc.encode(text);
  const packed = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  let binary = '';
  for (let offset=0; offset<packed.length; offset+=8192) binary += String.fromCharCode(...packed.subarray(offset,offset+8192));
  return { sha256:await hex(bytes), gzip:btoa(binary) };
}
export async function unpackEvidence(part) {
  const packed = Uint8Array.from(atob(part.gzip),c=>c.charCodeAt(0));
  const bytes = await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  if (await hex(bytes) !== part.sha256) throw Error('fingerprint');
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}

function caseSnapshot(sim) {
  // Compact gaps, including wholly absent candles, by decision time. A
  // years-long hole in a sparse archive must not allocate a row for each slot.
  const step = replayInterval(sim.signalMode);
  const ranges = [];
  function add(first,last,reason) {
    if (last < first) return;
    const previous = ranges.at(-1);
    if (previous?.reason === reason && previous.last+step === first) previous.last = last;
    else ranges.push({first,last,reason});
  }
  let next = sim.period.start;
  for (const row of sim.decisions) {
    add(next,row.time-step,'missingSpot');
    add(row.time,row.time,row.outcome);
    next = row.time+step;
  }
  if (sim.slots) add(next,sim.period.end,'missingSpot');
  return { ...replaySummary(sim), signalMode:sim.signalMode, reference:sim.reference,
    current:sim.current, comparison:sim.comparison, training:sim.training, holdout:sim.holdout,
    ...(sim.costEvidence && {costEvidence:sim.costEvidence}),
    decisions:ranges, cases:sim.cases.map(c=>({...c})), orderSignals:sim.orderSignals };
}

const marketCache = new WeakMap(), resultCache = new WeakMap();
function packedMarket(data,asOf) {
  const existing = marketCache.get(data);
  if (existing?.asOf === asOf) return existing.packed;
  const bars = rows => rows.filter(b=>b && b.time+300000<=asOf && (b.availableAt ?? b.time+300000)<=asOf)
    .map(b=>pick(b,barFields));
  const meta = pick(data,marketFields);
  const packed = packEvidence(JSON.stringify({...meta,spot:bars(data.spot ?? []),perp:bars(data.perp)}));
  marketCache.set(data,{asOf,packed});
  return packed;
}

export async function freezePlanEvidence(data,sim,draft,asOf,inputRevision=null,schedule=null) {
  const terms = pick(draft,inputs);
  const base = {version:1,engine,asOf,inputRevision,inputs:terms};
  if (schedule) {
    // The plan already retains the canonical cost rows for the ordinary
    // details view. Fingerprint those rows once; invalid inputs remain held.
    const archive = archiveCostSchedule(schedule);
    if (archive) base.costFingerprint = await hex(enc.encode(JSON.stringify(archive)));
    else base.invalidCosts = pick(schedule,['source','scope']);
  }
  if (!data || !sim) return {...base,state:'no-history'};
  let savedResult = resultCache.get(sim);
  if (!savedResult) {
    savedResult = packEvidence(JSON.stringify(caseSnapshot(sim)));
    resultCache.set(sim,savedResult);
  }
  const [market,result] = await Promise.all([packedMarket(data,asOf),savedResult]);
  return {...base,state:'recorded', market,result};
}

export async function readOriginalPlan(plan) {
  if (!plan) return {state:'deleted'};
  const e = plan.reproduction;
  if (!e) return {state:plan.status === 'no-estimate' ? 'no-estimate' : 'legacy'};
  if (e.version !== 1) return {state:'version'};
  if (e.state !== 'recorded') return {state:e.state === 'no-estimate' ? 'no-estimate' : 'no-history'};
  try {
    const [market,result] = await Promise.all([unpackEvidence(e.market),unpackEvidence(e.result)]);
    return {state:'recorded',market:JSON.parse(market),original:JSON.parse(result),inputs:e.inputs};
  } catch { return {state:'damaged'}; }
}

const assessmentFields = ['venue','symbol','mode','side','orderType','signalMode','exitMode','holdMinutes','thresholdPct','notional','compareNotional','asOf'];

export async function freezeAssessment(source, original, context) {
  const changed = () => Object.assign(new Error(tr('評価資料が更新されました。現在の結果を確認してください。','Evaluation data changed. Review the current results.')),
    {name:'AssessmentChangedError'});
  if (!source?.text || source.digest !== original.digest) throw changed();
  const bundle = await packEvidence(source.text);
  if (bundle.sha256 !== original.digest) throw changed();
  const archive = {engine:holdoutEngine,bundle,registration:source.registration ?? null,context:pick(context,assessmentFields)};
  const replayed = assessBundle({...parseAssessmentBundle(source.text),digest:bundle.sha256,registration:archive.registration},archive.context);
  if (JSON.stringify(replayed) !== JSON.stringify(original)) throw changed();
  return archive;
}

async function replayAssessment(plan) {
  if (!plan?.assessment) return null;
  const archive = plan.assessmentArchive;
  if (!archive) return {state:'missing'};
  if (archive.engine !== holdoutEngine) return {state:'version'};
  try {
    const text = await unpackEvidence(archive.bundle);
    if (archive.bundle.sha256 !== plan.assessment.digest || archive.context.venue !== plan.venue ||
        archive.context.symbol !== plan.symbol) return {state:'mismatch'};
    const outcome = assessBundle({...parseAssessmentBundle(text),registration:archive.registration,digest:archive.bundle.sha256},archive.context);
    return {state:JSON.stringify(outcome) === JSON.stringify(plan.assessment) ? 'matched' : 'mismatch',text};
  } catch { return {state:'damaged'}; }
}

export async function reproducePlan(plan) {
  const original = {...await readOriginalPlan(plan), assessment:await replayAssessment(plan)};
  if (original.state !== 'recorded') return original;
  const e = plan.reproduction;
  if (![engine,'market-replay/1'].includes(e.engine)) return {...original,state:'version'};
  if (original.market.exchange && original.market.exchange !== plan.venue ||
      original.market.symbol && original.market.symbol !== plan.symbol) return {...original,state:'mismatch'};
  const {market} = original;
  let costSchedule = e.invalidCosts ?? null;
  if (e.costFingerprint || plan.costSchedule) {
    try {
      const encoded = JSON.stringify(plan.costSchedule);
      if (!e.costFingerprint || await hex(enc.encode(encoded)) !== e.costFingerprint) return {...original,state:'damaged'};
      costSchedule = parseCostSchedule(encoded);
    } catch { return {...original,state:'damaged'}; }
  }
  const sim = replay({...e.inputs,venue:plan.venue,symbol:plan.symbol,costSchedule,asOf:e.asOf,spot:market.spot,perp:market.perp,priceBasis:market.priceBasis});
  const same = await hex(enc.encode(JSON.stringify(caseSnapshot(sim)))) === e.result.sha256;
  let depth = plan.execution ? 'missing' : null;
  if (same && plan.execution && (plan.executionFile || plan.execution.synthetic)) {
    try {
      if (plan.executionFile && e.executionFingerprint && e.executionFingerprint !== plan.executionFile.sha256) throw Error('fingerprint');
      const saved = plan.execution;
      let evidence;
      if (plan.executionFile) {
        const text = await unpackEvidence(plan.executionFile);
        if (saved.automatic && !e.executionFingerprint) throw Error('missing recording fingerprint');
        evidence = saved.automatic ? restoreRecordedBooks(text,plan.venue,plan.symbol,e.asOf) :
          parseExecutionEvidence(text,plan.venue,plan.symbol);
      } else evidence = demoExecutionEvidence(market);
      const value = executionEstimate(sim,{...e.inputs,notional:saved.notional,compareNotional:saved.compareNotional},evidence,
        {venue:plan.venue,symbol:plan.symbol,mode:market.mode,asOf:e.asOf,costSchedule},saved.screen);
      // Earlier manual/order estimates predate the explicit cost-basis field.
      if (e.engine === 'market-replay/1' && saved.costBasis == null && value) delete value.costBasis;
      // Synthetic source labels can be localized at viewing time.
      depth = value && JSON.stringify(value.synthetic ? {...value,source:saved.source} : value) === JSON.stringify(saved) ? 'matched' : 'mismatch';
    } catch { depth = 'damaged'; }
  }
  return {...original,state:same?'matched':'mismatch',depth};
}
