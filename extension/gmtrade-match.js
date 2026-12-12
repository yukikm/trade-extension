import { receiptTerms } from './order-intent.js';
import { decimal, numeric } from './decimal.js';

const amount = value => numeric(value) ? decimal(value,{exact:true}) : null;
const solAtoms = 1000000000n;

// The RPC returns one block timestamp per successful transaction. Separate
// slots may share a second, but later instructions cannot go back in time.
function orderedReceipt(receipt) {
  if (!Array.isArray(receipt?.fills) || !Number.isSafeInteger(receipt.time) || !Number.isSafeInteger(receipt.slot) ||
      (['partialCanceled','canceled'].includes(receipt.status) && !receipt.terminal)) return false;
  let {time,slot,submit:signature} = receipt;
  const records = receipt.terminal ? [...receipt.fills,receipt.terminal] : receipt.fills;
  for (const record of records) {
    if (!Number.isSafeInteger(record?.time) || !Number.isSafeInteger(record.slot) ||
        record.time<time || record.slot<slot ||
        (record.slot===slot && (record.signature!==signature || record.time!==time))) return false;
    ({time,slot,signature} = record);
  }
  return true;
}

// CreateOrderV2 requests USD, not a token quantity. For a saved estimate
// in SOL only a complete set of fills can confirm the planned quantity.
// A limit check applies to every fill, never an average execution price.
export function matchesGmEstimate(plan,receipt) {
  if (!orderedReceipt(receipt)) return false;
  if (plan.capture) return true;
  const terms = receiptTerms(plan);
  const wanted = amount(terms?.rawQuantity), requested = amount(receipt?.requested);
  if (!(wanted>0n) || !(requested>0n) || wanted!==amount(plan.inputValue) ||
      !['market','limit'].includes(terms.orderType) || receipt.kind!==({market:3,limit:6}[terms.orderType]) ||
      !Array.isArray(receipt.fills)) return false;
  const usd = plan.inputUnit==='USD';
  if (usd ? requested!==wanted : plan.inputUnit!=='SOL' || plan.symbol!=='SOL' || receipt.status!=='filled') return false;
  const limit = terms.orderType==='limit' ? amount(terms.limitPrice) : null;
  if (terms.orderType==='limit' && (!(limit>0n) || plan.symbol!=='SOL' || !receipt.fills.length)) return false;
  if (!receipt.fills.length) return usd && !['filled','partial','partialCanceled'].includes(receipt.status);
  if (receipt.incomplete) return false;
  let total = 0n, quantity = 0n;
  for (const fill of receipt.fills) {
    const before = amount(fill.before), after = amount(fill.after), delta = amount(fill.amount);
    if (before===null || after===null || !(delta>0n) || after-before!==delta) return false;
    total += delta;
    if (!usd || limit) {
      const size = amount(fill.economics?.quantitySol), price = amount(fill.economics?.executionUsd);
      const perAtom = amount(fill.price);
      if (!(size>0n) || !(price>0n) || !(perAtom>0n) || size*solAtoms!==amount(fill.atoms) ||
          price!==perAtom*solAtoms || (limit && (plan.side==='long' ? price>limit : price<limit))) return false;
      quantity += size;
    }
  }
  return total===amount(receipt.filled) && requested-total===amount(receipt.remaining) &&
    (receipt.status==='filled' ? total===requested : total<requested && ['partial','partialCanceled'].includes(receipt.status)) &&
    (usd || quantity===wanted);
}

// A finalized Store transaction only identifies its UTC second. A click in
// that second cannot prove an order, but it can still make another link ambiguous.
export function gmSubmissionConflict(plan, plans, receipt = plan.gmSubmission) {
  if (plan.venue !== 'gmtrade' || !receipt) return false;
  return plans.some(other => other.id !== plan.id && other.venue === 'gmtrade' && (
    other.gmSubmission?.submit === receipt.submit || other.gmSubmission?.order === receipt.order ||
    (other.account === plan.account && (other.entryReference === receipt.order ||
      (!other.entryReference && !other.gmSubmission && receiptTerms(other)?.purpose === 'open-or-increase' &&
       other.symbol === plan.symbol && other.side === plan.side &&
       other.time <= receipt.time + 999 && receipt.time - other.time <= 15 * 60_000)))));
}
