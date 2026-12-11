import { decimal, numeric, textAmount, UNIT } from './decimal.js';
import { convertedCost } from './cash-terms.js';

const opening = e => e.type === 'fill' && ['新規', '増玉'].includes(e.action);
const lotKey = (id, scope) => JSON.stringify([id, scope ?? null]);
const signed = (n, side) => side === 'long' ? n : -n;
const ledgerStep = 10n ** 12n;
const ledger = n => n / ledgerStep * ledgerStep;
const sum = values => values.reduce((a, b) => a + b, 0n);
function conserves(parts, expected) {
  if (!numeric(expected) || !parts.every(numeric)) return false;
  const total = decimal(expected);
  const values = parts.map(v => decimal(v));
  return values.every(v => v === 0n || v * total > 0n) && sum(values) === total;
}

// An explicit entry reference belongs to one source fill in this lifecycle.
// A partial close may identify a single plan without identifying its fill.
// Preserve both that plan's remaining quantity and the limits on each entry.
export function planAllocation(p, fills, plan) {
  if (!plan || fills.some(e => e.planId !== plan))
    return {receipts:[], pending:fills, closed:'0'};
  const own = new Set(fills);
  const lots = new Map(), held = new Set(), owners = new Map(), receipts = new Set(), pending = new Set();
  let heldQuantity = 0n;
  const bucket = owner => {
    if (!owners.has(owner)) owners.set(owner, {entry:0n, exit:0n, added:0n, closed:0n, cost:0n, gross:0n, reported:0, exits:0});
    return owners.get(owner);
  };
  let incompleteCost = false, incompleteGross = false;
  function hold(e, affected, dimension) {
    if (!affected || affected.has(plan)) pending.add(e);
    if (dimension !== 'gross') incompleteCost = true;
    if (dimension !== 'cost') incompleteGross = true;
  }
  const key = ref => lotKey(ref.fillId,ref.idScope);
  function fees(e, legs, expected) {
    const unique = new Set(legs.map(({lot})=>lot.owner));
    if (!numeric(expected)) { hold(e,unique,'cost'); return; }
    const total = decimal(expected);
    if (legs.some(({ ref }) => ref?.feeUsd != null)) {
      if (!conserves(legs.map(({ ref }) => ref?.feeUsd), expected)) {
        hold(e, unique, 'cost');
        return;
      }
      for (const { lot, ref } of legs) bucket(lot.owner).cost += decimal(ref.feeUsd);
    } else if (unique.size === 1) bucket(legs[0].lot.owner).cost += total;
    else if (total) hold(e,unique,'cost');
  }
  const rawOwners = new Set(p.events.filter(opening).map(e=>own.has(e) ? plan : e.planId ?? null));
  for (const e of p.events) {
    const refs = e.entryAllocations;
    if (opening(e)) {
      const id = lotKey(e.id,e.idScope), qty = decimal(e.quantity);
      if (lots.has(id) || (refs && e.part !== 'open')) hold(e);
      const owner = own.has(e) ? plan : e.planId === plan ? null : e.planId ?? null;
      const lot = {owner, held:qty};
      lots.set(id,lot);
      held.add(lot);
      heldQuantity += qty;
      const totals = bucket(owner);
      totals.added += qty;
      totals.entry += qty * decimal(e.price);
      fees(e, [{ lot }], e.fee);
      if (own.has(e)) receipts.add(e);
      continue;
    }
    if (e.type !== 'fill') {
      if (!refs) {
        // A delayed fee can belong to an already reduced entry.
        if (rawOwners.size !== 1 || !numeric(e.amount)) { hold(e,rawOwners,'cost'); continue; }
        const [owner] = owners.keys();
        bucket(owner).cost += decimal(e.amount);
        if (owner === plan) receipts.add(e);
        continue;
      }
      const original = e.originalCost ?? e.amount;
      if (new Set(refs.map(key)).size !== refs.length || !refs.every(ref=>lots.has(key(ref)))) { hold(e,undefined,'cost'); continue; }
      const targets = new Set(refs.map(ref=>lots.get(key(ref)).owner));
      if (!numeric(e.amount) || !conserves(refs.map(ref => ref.amount), original)) {
        hold(e,targets,'cost'); continue;
      }
      const values = refs.map(ref=>convertedCost(ref.amount,e.cash));
      if (!values.every(numeric) || sum(values.map(v=>decimal(v))) !== decimal(e.amount)) { hold(e,targets,'cost'); continue; }
      refs.forEach((ref,i)=>{
        const owner=lots.get(key(ref)).owner;
        bucket(owner).cost += decimal(values[i]);
        if (owner === plan) receipts.add(e);
      });
      continue;
    }
    if (e.planId != null && e.planId !== e.reversalCloseFor) { hold(e); continue; }
    const qty = decimal(e.quantity);
    let legs;
    if (refs) {
      legs = refs.map(ref=>({lot:lots.get(key(ref)),qty:decimal(ref.quantity),ref}));
      if (new Set(refs.map(key)).size !== refs.length || sum(legs.map(leg=>leg.qty)) !== qty ||
          legs.some(leg=>!leg.lot)) { hold(e); continue; }
    } else if (held.size && qty === heldQuantity) {
      legs = [...held].map(lot=>({lot,qty:lot.held}));
    } else {
      const activeOwners = new Set([...held].map(lot=>lot.owner));
      if (activeOwners.size !== 1 || qty > heldQuantity) { hold(e,activeOwners); continue; }
      let group = held.values().next().value;
      if (held.size > 1) {
        // The source identifies the owner, but not which of its entries was
        // reduced. Later receipts must fit both the entry and the group.
        group = {owner:group.owner, held:heldQuantity};
        for (const lot of held) lot.parent = group;
        held.clear();
        held.add(group);
      }
      legs = [{lot:group,qty}];
    }
    const deductions = new Map();
    for (const leg of legs) {
      for (let lot = leg.lot; lot; lot = lot.parent)
        deductions.set(lot,(deductions.get(lot) ?? 0n) + leg.qty);
    }
    if ([...deductions].some(([lot,quantity]) => quantity > lot.held)) { hold(e); continue; }
    for (const [lot,quantity] of deductions) {
      lot.held -= quantity;
      if (!lot.held) held.delete(lot);
    }
    heldQuantity -= qty;
    fees(e, legs, e.fee);
    const byOwner = new Map();
    for (const {lot,qty} of legs) {
      byOwner.set(lot.owner,(byOwner.get(lot.owner) ?? 0n) + qty);
    }
    const hasGross = legs.some(leg=>leg.ref?.grossUsd != null);
    if (hasGross && (!numeric(e.reportedGross) || !legs.every(leg=>numeric(leg.ref?.grossUsd)) ||
        sum(legs.map(leg=>decimal(leg.ref.grossUsd))) !== decimal(e.reportedGross))) hold(e,new Set(byOwner.keys()),'gross');
    else if (numeric(e.reportedGross)) {
      if (hasGross) for (const {lot,ref} of legs) bucket(lot.owner).gross += decimal(ref.grossUsd);
      else if (byOwner.size === 1) bucket(legs[0].lot.owner).gross += decimal(e.reportedGross);
      else hold(e,new Set(byOwner.keys()),'gross');
    }
    for (const [owner,quantity] of byOwner) {
      const totals = bucket(owner);
      totals.closed += quantity;
      totals.exit += quantity * decimal(e.price);
      totals.exits++;
      if (numeric(e.reportedGross)) totals.reported++;
      if (owner === plan) receipts.add(e);
    }
  }
  let totalCost=0n, totalGross=0n;
  for (const [owner,totals] of owners) {
    if (totals.added !== totals.closed || (totals.reported && totals.reported !== totals.exits))
      hold(p.events.at(-1),new Set([owner]),'gross');
    if (!totals.reported) totals.gross = ledger(signed(totals.exit - totals.entry, p.side) / UNIT);
    totalGross += totals.gross;
    totalCost += totals.cost;
  }
  // Unconverted costs for a different, explicitly identified owner do
  // not invalidate this plan. Unattributed account or settlement adjustments do.
  if (((!incompleteGross || p.settlementSource) && (!numeric(p.grossExact) || totalGross !== decimal(p.grossExact))) ||
      ((!incompleteCost || p.settlementSource) && (!numeric(p.costExact) || totalCost !== decimal(p.costExact))) ||
      p.cashHold === 'unallocated') hold(p.events.at(-1));
  const actual = owners.get(plan);
  return {receipts:[...receipts], pending:[...pending], closed:textAmount(actual?.closed ?? 0n),
    ...(!pending.size && actual && {exitProduct:actual.exit, net:textAmount(actual.gross - actual.cost),
      cost:textAmount(actual.cost), averageExit:textAmount(actual.exit / actual.closed)})};
}
