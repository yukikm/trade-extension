import { receiptTerms } from './order-intent.js';
import { decimal, positive } from './decimal.js';
import { eligibleJupiterPlan, jupiterPlanHold, jupiterSignature, jupiterSubmissionWindow } from './jupiter-receipt.js';

const scoped = (p, id) => JSON.stringify([p.account, p.subaccount ?? null, id]);
// Solana block time is published in whole seconds. Include a click in that
// second when ruling out rivals, even if it cannot independently prove an order.
export function competingJupiterPlan(plan, other, receipt=plan.jupiterReceipt) {
  if (other.id === plan.id || !eligibleJupiterPlan(other) || other.account !== plan.account ||
      other.symbol !== plan.symbol || other.side !== plan.side ||
      (receiptTerms(other).orderType && receiptTerms(plan).orderType && receiptTerms(other).orderType !== receiptTerms(plan).orderType)) return false;
  const sent = receipt?.submittedAt;
  if (Number.isSafeInteger(sent) ? other.time > sent + 999 || sent - other.time >= jupiterSubmissionWindow :
      Math.abs(other.time - plan.time) >= jupiterSubmissionWindow) return false;
  // On-chain size deltas are USD. Different token inputs cannot be excluded
  // by guessing their USD values from a live quote.
  if (other.inputUnit !== 'USD') return true;
  const amount = receipt?.requested ?? (plan.inputUnit === 'USD' ? receiptTerms(plan).rawQuantity : null);
  return !positive(amount) || !positive(receiptTerms(other).rawQuantity) ||
    decimal(amount) === decimal(receiptTerms(other).rawQuantity);
}

export function jupiterReceiptConflicts(plans) {
  const seen = new Map(),
    conflicts = new Set();
  for (const p of plans) {
    if (!eligibleJupiterPlan(p)) continue;
    const r = p.jupiterReceipt;
    if (r) for (const candidate of plans) {
      if (!competingJupiterPlan(p,candidate,r)) continue;
      conflicts.add(p.id);
      conflicts.add(candidate.id);
    }
    for (const id of new Set(
      [p.entryReference, r?.submit, r?.request, ...(r?.fills ?? []).map((f) => f.id)].filter(Boolean),
    )) {
      const key = scoped(p, id),
        other = seen.get(key);
      if (other && other !== p.id) {
        conflicts.add(other);
        conflicts.add(p.id);
      }
      seen.set(key, p.id);
    }
  }
  return conflicts;
}

// Only derive links on a fresh projection of the independently imported API ledger.
export function applyJupiterReceipts(positions, plans, file) {
  const bad = jupiterReceiptConflicts(plans),
    index = new Map(),
    taken = new Set((file.orderLinks ?? []).map((l) => l.planId));
  for (const p of [...positions.closed, ...positions.open])
    for (const e of p.events) {
      if (e.planId) taken.add(e.planId);
      if (p.venue !== 'jupiter' || !p.native || p.subaccount != null || p.importSource === 'file') continue;
      const key = scoped(p, e.id);
      index.set(key, index.has(key) ? null : { p, e });
    }
  for (const plan of plans) {
    const r = plan.jupiterReceipt;
    if (
      !eligibleJupiterPlan(plan) ||
      taken.has(plan.id) ||
      bad.has(plan.id) ||
      plan.entryReference ||
      !['partial', 'filled', 'partialCanceled'].includes(r?.status) ||
      !r.fills?.length || jupiterPlanHold(plan,r)
    )
      continue;
    let common;
    const matched = [];
    for (const f of r.fills) {
      const row = index.get(scoped(plan, f.id));
      if (!row) break;
      const { p, e } = row;
      if (
        (common && common !== p) ||
        p.positionId !== r.position ||
        p.side !== plan.side ||
        p.symbol !== plan.symbol ||
        e.planId ||
        !jupiterSignature(f.id) ||
        e.nativeEntryId !== f.id ||
        e.type !== 'usdFill' ||
        !['新規', '増玉'].includes(e.action) ||
        e.time !== f.time ||
        e.time < plan.time ||
        !positive(f.size) ||
        !positive(f.price) ||
        decimal(e.sizeUsd) !== decimal(f.size) ||
        decimal(e.price) !== decimal(f.price)
      )
        break;
      common = p;
      matched.push(e);
    }
    if (
      matched.length !== r.fills.length ||
      new Set(matched).size !== matched.length ||
      (receiptTerms(plan).purpose === 'open' && matched[0].action !== '新規') ||
      (receiptTerms(plan).purpose === 'increase' && matched[0].action !== '増玉')
    )
      continue;
    for (const e of matched) {
      e.planId = plan.id;
      e.jupiterSubmit = r.submit;
    }
  }
}
