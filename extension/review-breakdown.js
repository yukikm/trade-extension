import { cashPostings } from './cash-postings.js';
import { decimal, numeric, textAmount } from './decimal.js';
import { exitSettlement } from './exit-reference.js';
import { previousSettlements, hasSpotRegime } from './review.js';
import { summarizeTrades } from './similar-trades.js';

export const costKinds = ['tradeFee', 'liquidation', 'rebate', 'borrow', 'funding', 'unclassified'];

function amounts(position) {
  const {netExact, costExact} = exitSettlement(position);
  return numeric(netExact) && numeric(costExact) ? {closedAt:position.closedAt, netExact, costExact} : null;
}

export function reviewPopulation(candidates, matches, contexts, { similar, regime, reference } = {}) {
  const visible = new Set(matches);
  const rows = [], exclusions = new Map();
  let spot = 0, volume = 0, confirmed = 0;
  for (const p of candidates) {
    const market = contexts.get(p);
    if (market) spot++;
    if (market?.volumeRatio != null) volume++;
    const actual = amounts(p);
    if (actual) confirmed++;
    const reasons = [];
    if (!visible.has(p)) {
      if (similar && !hasSpotRegime(reference)) reasons.push('reference');
      if (!market) reasons.push('spot');
      else if ((similar || regime === 'volume') && market.volumeRatio == null) reasons.push('volumeMissing');
      if (!reasons.length) reasons.push('conditions');
    }
    if (!actual) reasons.push('settlement');
    if (!reasons.length) rows.push(p);
    for (const reason of reasons) {
      if (!exclusions.has(reason)) exclusions.set(reason, []);
      exclusions.get(reason).push(p);
    }
  }
  return {total:candidates.length, spot, volume, confirmed, rows, exclusions};
}

// Classify previous closes on the full account history before applying the
// last-100 window, then attribute the selected rows' own dated cash receipts.
export function groupReview(history, rows, contexts, dimension, postings) {
  const previous = dimension === 'previous' ? previousSettlements(history) : null;
  const groups = new Map(), membership = new Map();
  for (const p of rows) {
    const actual = amounts(p);
    if (!actual) continue;
    const c = contexts.get(p);
    let key;
    switch (dimension) {
      case 'symbol': key = p.symbol; break;
      case 'side': key = p.side; break;
      case 'range': key = c ? c.rangePct >= 1 ? 'wide' : 'quiet' : 'unknown'; break;
      case 'volume': key = c?.volumeRatio == null ? 'unknown' : c.volumeRatio >= 2 ? 'high' : 'normal'; break;
      case 'previous': {
        const prev = previous.get(p.id);
        const prior = prev && !prev.reason && prev.prior[0] ? amounts(prev.prior[0]) : null;
        const net = prior ? decimal(prior.netExact) : null;
        key = net == null ? 'unknown' : net > 0n ? 'win' : net < 0n ? 'loss' : 'flat';
        break;
      }
      default: key = 'all';
    }
    if (!groups.has(key)) groups.set(key, []);
    const item={position:p,actual,hasPosting:false,pendingRows:0,known:Object.fromEntries(costKinds.map(k=>[k,0n])),missing:new Set()};
    groups.get(key).push(item);
    membership.set(p.id,item);
  }
  if (!rows.length) return [];
  for (const r of postings ?? cashPostings(history)) {
    const item=membership.get(r.positionId);
    if (!item || !Object.hasOwn(item.known,r.kind)) continue;
    item.hasPosting=true;
    if (numeric(r.usdAmount) && (!r.reason || r.reason==='posting_time_unknown')) item.known[r.kind]+=decimal(r.usdAmount);
    else { item.missing.add(r.kind); item.pendingRows++; }
  }
  return [...groups].map(([key,items])=>{
    const known=Object.fromEntries(costKinds.map(k=>[k,0n])), missing=Object.fromEntries(costKinds.map(k=>[k,0]));
    const costs=[];
    for (const {position,actual,hasPosting,pendingRows,known:portions,missing:unknown} of items) {
      const attributed=Object.values(portions).reduce((a,b)=>a+b,0n);
      const residual=-decimal(actual.costExact)-attributed;
      if (!hasPosting || residual || unknown.size) {
        // A settlement without itemized components cannot establish that any
        // individual category was zero. Retain the sign of each discrepancy.
        if (!unknown.size) {
          for (const kind of costKinds) if (kind!=='unclassified') unknown.add(kind);
        }
        costs.push({id:position.id,closedAt:position.closedAt,known:textAmount(attributed),residual:textAmount(residual),
          pendingRows,knownByKind:Object.fromEntries(costKinds.filter(k=>k!=='unclassified').map(k=>[k,textAmount(portions[k])])),
          missing:[...unknown]});
      }
      portions.unclassified=residual;
      for (const k of costKinds) { known[k]+=portions[k]; if (unknown.has(k)) missing[k]++; }
    }
    const stats=summarizeTrades(items.map(item=>item.actual));
    const knownCash=Object.fromEntries(Object.entries(known).map(([k,v])=>[k,textAmount(v)]));
    return {key,count:stats.count,tailCount:stats.tailCount,...stats.exact,maxLoss:stats.losses?stats.exact.worst:'0',
      cash:Object.fromEntries(costKinds.map(k=>[k,missing[k]?null:knownCash[k]])),knownCash,missing,positionsWithGaps:costs};
  });
}
