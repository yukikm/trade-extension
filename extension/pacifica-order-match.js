import { decimal } from './decimal.js';
import { receiptTerms } from './order-intent.js';

const amount = value => typeof value === 'string' && /^\d{1,32}(?:\.\d{1,18})?$/.test(value) ? decimal(value) : null;

// Use the same scope, execution window and directional limit for a fresh
// orders/history lookup and for later imports checked against its saved row.
export function pacificaFillTotal(fills, {unit,side,createdAt,updatedAt,limitPrice}) {
  const limit = amount(limitPrice);
  if (limitPrice != null && !(limit > 0n)) return null;
  const ids = new Set();
  let total = 0n;
  for (const fill of fills) {
    const qty = amount(fill.quantity), price = amount(fill.price);
    if (ids.has(fill.id) || (fill.subaccount ?? 0) !== 0 || fill.symbol !== unit || fill.side !== side ||
        !Number.isSafeInteger(fill.time) || fill.time < createdAt || fill.time > updatedAt || !(qty > 0n) ||
        (limit != null && (!(price > 0n) || (side === 'buy' ? price > limit : price < limit)))) return null;
    ids.add(fill.id);
    total += qty;
  }
  return total;
}

export function matchesPacificaOrder(plan, fills) {
  const proof = plan.entryReferenceEvidence;
  // A legacy typed ID on a captured click has no saved order response.
  // Estimates can be linked only through a rechecked history selection.
  if (!proof) return !Object.hasOwn(plan,'entryReferenceEvidence') && Boolean(plan.capture);
  const terms = receiptTerms(plan);
  if (proof.association !== 'registered' || proof.orderId !== plan.entryReference || proof.unit !== plan.symbol ||
      !Number.isSafeInteger(proof.createdAt) || proof.createdAt < plan.time ||
      !Number.isSafeInteger(proof.updatedAt) || proof.updatedAt < proof.createdAt ||
      !Number.isSafeInteger(plan.entryReferenceRegisteredAt) || proof.updatedAt > plan.entryReferenceRegisteredAt ||
      !['market','limit'].includes(terms?.orderType) ||
      (terms.orderType === 'limit' && !plan.capture && !(amount(terms.limitPrice) > 0n)) ||
      (terms.limitPrice != null && amount(terms.limitPrice) !== amount(proof.limitPrice)) ||
      (terms.orderType === 'market' && proof.limitPrice != null)) return false;
  const initial = amount(proof.initial), filled = amount(proof.filled);
  const cancelled = amount(proof.cancelled), remaining = amount(proof.remaining);
  if (!(initial > 0n) || initial !== amount(terms.rawQuantity) || !(filled > 0n) ||
      cancelled == null || remaining == null || filled + cancelled + remaining !== initial) return false;
  if (!(proof.state === 'filled' && filled === initial ||
        proof.state === 'partialCancel' && cancelled > 0n && remaining === 0n ||
        proof.state === 'partial' && remaining > 0n)) return false;
  return pacificaFillTotal(fills,{...proof,side:plan.side === 'long' ? 'buy' : 'sell'}) === filled;
}
