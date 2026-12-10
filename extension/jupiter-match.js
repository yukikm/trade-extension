import { decimal, positive } from './decimal.js';
import { eligibleJupiterPlan, jupiterSignature } from './jupiter-receipt.js';

const scoped = (p, id) => JSON.stringify([p.account, p.subaccount ?? null, id]);
export function jupiterReceiptConflicts(plans) {
  const seen = new Map(),
    conflicts = new Set();
  for (const p of plans) {
    if (!eligibleJupiterPlan(p)) continue;
    const r = p.jupiterReceipt;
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
      !r.fills?.length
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
      (plan.capture.purpose === 'open' && matched[0].action !== '新規') ||
      (plan.capture.purpose === 'increase' && matched[0].action !== '増玉')
    )
      continue;
    for (const e of matched) {
      e.planId = plan.id;
      e.jupiterSubmit = r.submit;
    }
  }
}
