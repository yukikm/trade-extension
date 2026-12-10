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
    if (!groups.has(key)) groups.set(key, {positions:[], cash:Object.fromEntries(costKinds.map(k => [k, 0n]))});
    const g = groups.get(key);
    g.positions.push(actual);
    membership.set(p.id,g);
  }
  if (!rows.length) return [];
  for (const r of postings ?? cashPostings(history)) {
    const g = membership.get(r.positionId);
    if (g && Object.hasOwn(g.cash, r.kind) && numeric(r.usdAmount) && (!r.reason || r.reason === 'posting_time_unknown')) {
      g.cash[r.kind] += decimal(r.usdAmount);
    }
  }
  return [...groups].map(([key, {positions,cash}]) => {
    const stats = summarizeTrades(positions);
    // A verified settlement total can survive without every component being
    // attributable. Keep the residual explicit so categories reconcile.
    cash.unclassified = -decimal(stats.exact.cost) - Object.values(cash).reduce((a,b) => a+b,0n);
    return {key,count:stats.count,tailCount:stats.tailCount,...stats.exact,
      maxLoss:stats.losses ? stats.exact.worst : '0',
      cash:Object.fromEntries(Object.entries(cash).map(([k,v]) => [k,textAmount(v)]))};
  });
}
