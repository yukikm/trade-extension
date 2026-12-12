import { decimal } from './decimal.js';

// Only explicitly saved, account-scoped pre-trade estimates qualify. Never
// infer the order type or the owner later from a fill, the URL or a timestamp.
export function orderIntent(snapshot, draft, record) {
  const {venue, symbol, inputUnit, inputValue, side} = record;
  const {size, ticket, fieldSide} = draft ?? {};
  const net = venue === 'pacifica' || venue === 'phoenix';
  if ((!net && !['jupiter','gmtrade'].includes(venue)) || !snapshot?.complete ||
      snapshot.account !== record.account || !record.account || snapshot.symbol !== symbol ||
      snapshot.venue !== venue || snapshot.pdaIndex !== 0 || snapshot.subaccount !== 0 ||
      !Array.isArray(snapshot.positions) || !Array.isArray(snapshot.orders) || snapshot.orders.length ||
      fieldSide !== side || !['long','short'].includes(side) ||
      !['market','limit'].includes(ticket?.orderType) ||
      (ticket.orderType === 'limit') !== Boolean(record.limitEntry) ||
      !['USD',symbol].includes(inputUnit) || (net && inputUnit !== symbol) ||
      size?.kind !== (venue === 'jupiter' ? 'displayed' : inputUnit === 'USD' ? 'usd' : 'base') ||
      typeof size.raw !== 'string' || !/^\d{1,20}(?:\.\d{1,18})?$/.test(size.raw) ||
      !Number.isFinite(inputValue) || inputValue <= 0 || decimal(size.raw) !== decimal(inputValue)) return;
  const intent = {orderType:ticket.orderType, rawQuantity:size.raw};
  if (record.limitEntry) {
    const price = draft.entryExact;
    if (typeof price !== 'string' || !/^\d{1,20}(?:\.\d{1,18})?$/.test(price) ||
        !Number.isFinite(record.entryPrice) || record.entryPrice <= 0 || decimal(price)!==decimal(record.entryPrice)) return;
    intent.limitPrice = price;
  }
  if (net) {
    if (snapshot.mode !== 'net' || ticket.operation !== 'net' || snapshot.positions.length > 1 ||
        snapshot.positions.some(p=>p.side !== side || p.unit !== symbol)) return;
    intent.purpose = snapshot.positions.length ? 'increase' : 'open';
  } else {
    if (ticket.operation !== 'open' || ticket.leg !== side || snapshot.mode !== 'hedge' ||
        snapshot.positions.filter(p=>p.side===side).length > 1) return;
    intent.purpose = 'open-or-increase';
  }
  return intent;
}

// A favorable execution cannot prove the signed limit. GMTrade's creation
// record currently has no verified trigger price, so keep limits manual.
export function watchableIntent(venue, terms, unit) {
  return ['pacifica','phoenix','jupiter','gmtrade'].includes(venue) &&
    ['open','increase','open-or-increase'].includes(terms?.purpose) &&
    (venue !== 'gmtrade' || unit === 'USD' || unit === 'SOL') &&
    (terms.orderType === 'market' ||
      (venue !== 'gmtrade' && terms.orderType === 'limit' && !!terms.limitPrice)) &&
    (venue !== 'jupiter' || unit === 'USD' || !!terms.requestedUsd);
}

// Manual estimates and captured clicks share only the information needed
// for checking a receipt. No synthetic click, decision or submission time.
export function receiptTerms(p) {
  if (p?.capture) return p.capture;
  if (p?.mode === 'live' && p.dataMode === 'live-order' && p.account &&
      p.observation?.account === p.account && Number.isSafeInteger(p.savedAt) && p.savedAt === p.time &&
      p.observation.fetchedAt <= p.savedAt && p.savedAt < p.validUntil &&
      (p.subaccount ?? null) === (p.venue === 'phoenix' ? 'PDA 0 / 0' : null)) return p.orderIntent;
}

// Called inside the same IndexedDB transaction as the write. Do not resolve a
// simultaneous plan by taking the nearest timestamp or the first response.
export function competingReference(plan,other,id,proof) {
  if (other.id===plan.id || other.venue!==plan.venue || other.account!==plan.account ||
      (other.subaccount??null)!==(plan.subaccount??null)) return false;
  if (other.entryReference===id || (plan.venue==='phoenix' &&
      proof.fills.some(f=>other.entryReference===f.id || other.phoenixOrder?.fills?.some(g=>g.id===f.id)))) return true;
  return other.symbol===plan.symbol && other.side===plan.side && !!receiptTerms(other) &&
    other.time<=proof.createdAt && proof.createdAt-other.time<120000;
}
