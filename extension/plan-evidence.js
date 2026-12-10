// Freeze only the public inputs consumed by market replay. Private account
// evidence remains in the plan fields covered by the account-erasure policy.
import { replay } from './analysis.js';
import { replaySummary } from './replay-summary.js';
import { demoExecutionEvidence, parseExecutionEvidence } from './execution-evidence.js';
import { executionEstimate } from './execution-estimate.js';

const engine = 'market-replay/1';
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
  const step = sim.signalMode === 'similar' ? 300000 : 3600000;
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
    decisions:ranges, cases:sim.cases.map(c=>({...c})), orderSignals:sim.orderSignals };
}

const marketCache = new WeakMap(), resultCache = new WeakMap();
function packedMarket(data,asOf) {
  const existing = marketCache.get(data);
  if (existing?.asOf === asOf) return existing.packed;
  const bars = rows => rows.filter(b=>b && b.time+300000<=asOf && (b.availableAt ?? b.time+300000)<=asOf)
    .map(b=>pick(b,barFields));
  const meta = pick(data,marketFields);
  const packed = packEvidence(JSON.stringify({...meta,spot:bars(data.spot),perp:bars(data.perp)}));
  marketCache.set(data,{asOf,packed});
  return packed;
}

export async function freezePlanEvidence(data,sim,draft,asOf,inputRevision=null) {
  const terms = pick(draft,inputs);
  const base = {version:1,engine,asOf,inputRevision,inputs:terms};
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

export async function reproducePlan(plan) {
  const original = await readOriginalPlan(plan);
  if (original.state !== 'recorded') return original;
  const e = plan.reproduction;
  if (e.engine !== engine) return {...original,state:'version'};
  if (original.market.exchange && original.market.exchange !== plan.venue ||
      original.market.symbol && original.market.symbol !== plan.symbol) return {...original,state:'mismatch'};
  const {market} = original;
  const sim = replay({...e.inputs,asOf:e.asOf,spot:market.spot,perp:market.perp,priceBasis:market.priceBasis});
  const same = await hex(enc.encode(JSON.stringify(caseSnapshot(sim)))) === e.result.sha256;
  let depth = plan.execution ? 'missing' : null;
  if (same && plan.execution && (plan.executionFile || plan.execution.synthetic)) {
    try {
      if (plan.executionFile && e.executionFingerprint && e.executionFingerprint !== plan.executionFile.sha256) throw Error('fingerprint');
      const evidence = plan.executionFile
        ? parseExecutionEvidence(await unpackEvidence(plan.executionFile),plan.venue,plan.symbol)
        : demoExecutionEvidence(market);
      const saved = plan.execution;
      const value = executionEstimate(sim,{...e.inputs,notional:saved.notional,compareNotional:saved.compareNotional},evidence,
        {venue:plan.venue,symbol:plan.symbol,mode:market.mode,asOf:e.asOf},saved.screen);
      // Synthetic source labels can be localized at viewing time.
      depth = value && JSON.stringify(value.synthetic ? {...value,source:saved.source} : value) === JSON.stringify(saved) ? 'matched' : 'mismatch';
    } catch { depth = 'damaged'; }
  }
  return {...original,state:same?'matched':'mismatch',depth};
}
