import { confirmedRules, isEntryCapture, submissionTime } from './confirmation-ledger.js';
import { compareExecution } from './plan-review.js';
import { decimal, numeric, textAmount } from './decimal.js';

export function confirmationPlans(plans, scope, cutoff = Infinity) {
  return plans.filter(p => p.mode === 'live' && p.dataMode === 'live-order' && isEntryCapture(p.capture) &&
    p.account === scope.account && p.venue === scope.venue && (p.subaccount ?? null) === (scope.subaccount ?? null) &&
    Number.isSafeInteger(p.time) && (submissionTime(p) ?? p.time) <= cutoff);
}

function outcome(position, claim) {
  if (position.closedAt == null) return {reason:'open'};
  const {plan,fills,reversal} = claim;
  const entries = position.events.filter(e=>['新規','増玉'].includes(e.action));
  const mixed = entries.some(e=>!fills.includes(e));
  if (mixed || position.events.some(e=>e.entryAllocations)) {
    const allocation=compareExecution(position,plan,fills,reversal).allocation;
    return allocation && !allocation.pending.length && numeric(allocation.net) && numeric(allocation.cost)
      ? {net:allocation.net} : {reason:'allocation'};
  }
  const tradeOnly=position.native && position.venue==='gmtrade';
  const net=tradeOnly ? position.tradeNetExact : position.netExact, cost=tradeOnly ? position.tradeCostExact : position.costExact;
  return numeric(net) && numeric(cost) ? {net} : {reason:'cost'};
}

const ruleState = state => state == null ? 'disabled' : state.status;
function either(daily,cooldown) {
  const states=[daily,cooldown].map(ruleState);
  if (states.includes('active')) return 'active';
  if (states.includes('unknown')) return 'unknown';
  return states.includes('inactive') ? 'inactive' : 'disabled';
}

export function replayConfirmations(plans, linkedPlans, thresholds, cutoff = Infinity, positions = []) {
  const claims=new Map();
  for (const [position, entries] of linkedPlans) for (const [id, claim] of entries) {
    const list=claims.get(id) ?? [];
    list.push({position,claim});
    claims.set(id,list);
  }
  const scenarios={};
  for (const rule of ['daily','cooldown','either']) scenarios[rule]={assessed:0,skipped:0,held:0,disabled:0,avoided:0n,forgone:0n};
  const rows=[], matchedFills=new Set();
  for (const plan of plans) {
    if (!isEntryCapture(plan.capture)) continue;
    const candidates=claims.get(plan.id) ?? [];
    const [link]=candidates, row={plan,positions:candidates.map(c=>c.position).filter(p=>
      p.account===plan.account && p.venue===plan.venue && (p.subaccount ?? null)===(plan.subaccount ?? null))};
    const {position,claim}=link ?? {};
    const submittedAt = submissionTime(plan);
    // A planId in a file is only an assertion. Accept the verified venue
    // receipt or the journal's explicit association to a unique order ID.
    row.matched = candidates.length === 1 && !claim.reason && claim.fills.length > 0 &&
      claim.fills.every(e=>e.planId === plan.id && (e.bulkOrder || e.verifiedReference || e.confirmedOrder) && (submittedAt == null || e.orderId === plan.bulkReceipt.orderId) &&
        e.time >= (submittedAt ?? plan.time) && e.time <= cutoff);
    if (!row.matched) row.reason='unmatched';
    if (row.matched) {
      for (const e of claim.fills) matchedFills.add(e);
      if (position.closedAt != null && position.closedAt > cutoff) row.reason='open';
      else Object.assign(row,outcome(position,claim));
    }
    if (submittedAt == null || submittedAt > cutoff) row.ledgerReason='route';
    else if (!(row.rules=confirmedRules(plan,thresholds))) row.ledgerReason='ledger';
    const {daily,cooldown}=row.rules ?? {};
    row.states={daily:ruleState(daily),cooldown:ruleState(cooldown),either:either(daily,cooldown)};
    for (const [rule,scenario] of Object.entries(scenarios)) {
      const state=row.states[rule];
      if (!row.ledgerReason && state==='disabled') {scenario.disabled++;continue;}
      if (row.reason || row.ledgerReason || state==='unknown') {scenario.held++;continue;}
      scenario.assessed++;
      if (state!=='active') continue;
      scenario.skipped++;
      const net=decimal(row.net);
      if (net<0n) scenario.avoided-=net;
      else scenario.forgone+=net;
    }
    rows.push(row);
  }
  for (const result of Object.values(scenarios)) for (const k of ['avoided','forgone'])
    result[k]=result.assessed ? textAmount(result[k]) : null;
  // Orphan entries can belong to an unmatched plan above, so these are
  // coverage counts only. Never manufacture an additional order or P&L.
  const uncovered=[];
  for (const position of positions) {
    const seen=new Set();
    for (const event of position.events) {
      if (!['新規','増玉'].includes(event.action) || event.time>cutoff || matchedFills.has(event)) continue;
      const id=event.orderId ?? event.order ?? event.nativeEntryId;
      if (id && seen.has(id)) continue;
      seen.add(id);
      uncovered.push({position,event,id});
    }
  }
  return {rows,scenarios,matched:rows.filter(r=>r.matched).length,uncovered};
}
