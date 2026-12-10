import { decimal, numeric, textAmount } from './decimal.js';
import { postings, mergeReversals } from './guard-replay-postings.js';
import { convertedCost, receiptTerms } from './cash-terms.js';
import { sourceEventKey } from './review.js';
import { nativeCashPostings } from './native-cash-postings.js';

const signedReceipt = cost => numeric(cost) ? textAmount(-decimal(cost)) : null;
const utcDay = time => new Date(time).toISOString().slice(0, 10);

function payment(event, positionId) {
  const fill = event.type === 'fill';
  const original = event.originalCost ?? (fill ? event.fee : event.amount);
  const terms = receiptTerms(event, original);
  const legCost = fill ? event.fee : event.amount;
  const usd = positionId ? legCost : convertedCost(original, terms);
  const kind = fill ? (numeric(original) && decimal(original) < 0n ? 'rebate' : 'tradeFee') : event.type;
  return { kind, symbol: event.symbol ?? null, sourceId: event.id, sourceType: event.type, idScope: event.idScope ?? null,
    field: event.receiptField ?? (fill ? 'fee' : 'amount'), postedAt: event.time, subMs: event.subMs ?? '',
    sourceOrder: event.sourceOrder ?? null, part: event.part ?? null,
    ...(event.venue === 'pacifica' && event.importSource === 'exchange' && /^\d+$/.test(event.id) &&
      {orderByHistoryId:true}),
    originalAmount: signedReceipt(original), currency: terms.currency, decimals: terms.decimals,
    conversion: terms.conversion, usdAmount: signedReceipt(usd), positionId,
    ...(event.receiptRaw != null && { sourceAmount: event.receiptRaw }),
    ...(usd == null ? { reason: 'unconverted' } : event.coverageHold ? { reason: 'coverage' } : {}) };
}

export function cashPostings(positions, accountPayments = []) {
  const entries = [], rawReceipts = new Map(), postedWholeFees = new Set();
  function recordPayment(row, event) {
    entries.push(row);
    if (event.importSource !== 'exchange' || !numeric(event.receiptRaw)) return;
    const key = JSON.stringify([event.venue, event.account, event.subaccount, event.symbol, event.type, event.idScope, event.id]);
    if (!rawReceipts.has(key)) rawReceipts.set(key, { original: decimal(event.receiptRaw) *
      (event.venue === 'pacifica' && event.type === 'fill' ? -1n : 1n), parts: [] });
    rawReceipts.get(key).parts.push(row);
  }
  for (const event of accountPayments) recordPayment(payment(event, null), event);
  const book = positions.filter(p => !p.native).flatMap(p => postings(p));
  // Reconcile the settlement-level fee against both ends of a reversal;
  // individual fee postings below retain the exact allocated portions.
  mergeReversals(book);
  const conflicts = new Set(book.filter(row => row.conflict).map(row => row.position.id));
  for (const { position, event, grossAmount, allocatedFee } of book) {
    const fee = payment(event, position.id);
    if (allocatedFee != null) {
      fee.originalAmount = fee.usdAmount = textAmount(-allocatedFee);
      fee.allocationSource = 'BULK closed positions';
    }
    if (event.accountFee) {
      const key = sourceEventKey(event);
      if (!postedWholeFees.has(key)) {
        const receipt = payment({ ...event, part: null, originalCost: event.accountFee.original }, null);
        receipt.allocationReason = 'precision';
        recordPayment(receipt, event);
        postedWholeFees.add(key);
      }
    } else recordPayment(fee, event);
    if (event.type === 'fill' && ['決済','部分決済'].includes(event.action)) {
      const amount = grossAmount == null ? null : textAmount(grossAmount);
      const terms = receiptTerms({ ...event, cash: undefined }, amount);
      entries.push({ ...fee, kind: 'realized', field: event.reportedGross != null ? 'pnl' : 'price × closing quantity',
        sourceAmount: undefined, originalAmount: amount, currency: terms.currency, decimals: terms.decimals,
        conversion: terms.conversion, usdAmount: amount, reason: amount == null ? 'basis' : undefined,
        basisSource: position.events[0].id, settlementSource: position.settlementSource ?? null });
    }
    if (conflicts.has(position.id)) fee.reason = 'settlement';
  }
  for (const { original, parts } of rawReceipts.values()) {
    // BULK's normalized USD ledger rounds to 18 decimals. Keep the adapter's
    // original precision and assign any atom-level remainder to the opening.
    const combined = parts.reduce((sum, r) => sum + decimal(r.originalAmount), 0n);
    const remainder = parts.find(r => r.part === 'open') ?? parts[0];
    remainder.originalAmount = textAmount(decimal(remainder.originalAmount) + original - combined);
    for (const r of parts) {
      const raw = String(r.sourceAmount).toLowerCase().split('e');
      r.decimals = Math.max(0, (raw[0].split('.')[1]?.length ?? 0) - Number(raw[1] ?? 0));
    }
  }
  for (const p of positions) if (p.native) for (const row of nativeCashPostings(p))
    entries.push({ symbol: p.symbol, intervalStart: p.openedAt, intervalEnd: p.closedAt, ...row, positionId: p.id });
  return entries;
}

// Each original receipt can have several components and allocated portions.
// Zero or nonzero components of one source row are simultaneous, not a tie.
export function cashDays(entries) {
  const days = new Map(), unknownDates = [];
  for (const row of entries) {
    if (row.postedAt == null) { unknownDates.push(row); continue; }
    const day = utcDay(row.postedAt);
    if (!days.has(day)) days.set(day, { total: 0n, complete: true, times: new Map() });
    const bucket = days.get(day);
    if (row.usdAmount == null || row.reason) bucket.complete = false;
    if (row.usdAmount == null) continue;
    bucket.total += decimal(row.usdAmount);
    if (decimal(row.usdAmount) === 0n) continue;
    const stamp = row.postedAt + '/' + (row.subMs ?? '');
    if (!bucket.times.has(stamp)) bucket.times.set(stamp, new Map());
    const sources = bucket.times.get(stamp);
    const source = JSON.stringify([row.symbol, row.sourceType, row.idScope, row.sourceId]);
    const item = sources.get(source) ?? { total: 0n, order: row.sourceOrder, market: row.symbol };
    item.total += decimal(row.usdAmount);
    sources.set(source, item);
  }
  const gaps = unknownDates.filter(r => r.usdAmount == null || decimal(r.usdAmount) !== 0n || r.reason)
    .map(r => [r.intervalStart ?? -Infinity, r.intervalEnd ?? Infinity]).sort((a,b) => a[0] - b[0]);
  let index = 0, lastGapEnd = -Infinity;
  return [...days].sort(([a],[b]) => a.localeCompare(b)).map(([day, bucket]) => {
    const start = Date.parse(day), end = start + 86400000;
    while (index < gaps.length && gaps[index][0] < end) lastGapEnd = Math.max(lastGapEnd, gaps[index++][1]);
    if (lastGapEnd >= start) bucket.complete = false;
    let orderUnknown = false;
    for (const group of bucket.times.values()) {
      const moving = [...group.values()].filter(r => r.total !== 0n);
      if (moving.some(r => r.total > 0n) && moving.some(r => r.total < 0n) &&
          (new Set(moving.map(r => r.market)).size > 1 || moving.some(r => !Number.isSafeInteger(r.order)) ||
           new Set(moving.map(r => r.order)).size !== moving.length))
        orderUnknown = true;
    }
    return { day, complete: bucket.complete, amount: bucket.complete ? textAmount(bucket.total) : null,
      ...(orderUnknown && { orderUnknown: true }) };
  });
}
