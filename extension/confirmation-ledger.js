import { dayBounds } from './daily-pnl.js';
import { evaluateRules } from './order-control.js';

const day = 86_400_000;

// Only these native order purposes include an opening leg subject to the pause rules.
export function isEntryPurpose(purpose) {
  return ['open', 'increase', 'reverse', 'open-or-increase'].includes(purpose);
}

// Older entry plans may store only the captured quantity. The newer confirmation
// format records a purpose even when the handler cannot classify the action.
export function isEntryCapture(capture) {
  return !!capture && (isEntryPurpose(capture.purpose) ||
    (capture.purpose === undefined && !capture.confirmation));
}

// The live guard reads the exchange directly. This version identifies that
// particular read, independently of later journal imports of the same trades.
export function confirmationLedger({ revision, venue, account, pdaIndex, subaccount, symbol,
  history, settings, readAt, checkedAt, validUntil }) {
  const [start, end] = dayBounds(readAt, settings.timeZone);
  const visible = r => !Number.isSafeInteger(r?.time) || r.time < checkedAt ||
    r.time === checkedAt && !String(r.subMs ?? '').replace(/0+$/, '');
  const cashflows = (history.cashflows ?? []).filter(r => visible(r) && (!Number.isSafeInteger(r?.time) || r.time >= start))
    .map(r => {
      const row={time:r?.time ?? null, amount:r?.amount ?? null};
      for (const key of ['subMs','sequence','stream','streamOrder','slot']) if (r?.[key]!=null) row[key]=r[key];
      if (!r?.cashBounds) return row;
      // Chrome messages use JSON. Preserve Jupiter's feasible intratimestamp
      // USD bounds without rounding the fixed-point integers.
      return {...row,cashBounds:Object.fromEntries(Object.entries(r.cashBounds).map(([k,v])=>[k,String(v)]))};
    });
  const closes = (history.closes ?? []).filter(r => visible(r) && (!Number.isSafeInteger(r?.time) || r.time > readAt-day))
    .map(r => ({time:r?.time ?? null,pnl:r?.pnl ?? null}));
  return {version:1,revision,venue,account,pdaIndex,subaccount,symbol,settings:{...settings},readAt,checkedAt,validUntil,
    start,end,dailyComplete:history.dailyComplete === true && Array.isArray(history.cashflows),cashflows,closes,
    closesComplete:history.closesComplete === true && Array.isArray(history.closes),
    closesCoveredFrom:Math.max(readAt-day,history.closesCoveredFrom ?? -Infinity),
    coverage:history.coverage ?? '',dailyReason:history.dailyReason ?? ''};
}

export function matchesConfirmation(ledger, plan) {
  const {capture,time} = plan;
  const rules = capture?.rules;
  return ledger?.version === 1 && typeof ledger.revision === 'string' && !!ledger.revision && rules &&
    ledger.venue === plan.venue && ledger.account === plan.account && ledger.symbol === plan.symbol &&
    ledger.pdaIndex === 0 && ledger.subaccount === 0 && (plan.subaccount ?? null) === (plan.venue === 'phoenix' ? 'PDA 0 / 0' : null) &&
    Number.isSafeInteger(ledger.readAt) && Number.isSafeInteger(ledger.checkedAt) && Number.isSafeInteger(ledger.validUntil) &&
    ledger.readAt <= ledger.checkedAt && ledger.checkedAt <= time && time < ledger.validUntil &&
    ledger.settings?.ruleRevision === (capture.ruleRevision ?? null) &&
    ['dailyBasis','dailyLimit','lossThreshold','cooldownMs','timeZone'].every(k=>ledger.settings[k] === rules[k]);
}

// A renderer may open a modal long after its first button click. Only the
// accepted response for the post allocated by that activation attests to its
// submission time. Older receipts have no such timestamp.
export function submissionTime(plan) {
  const receipt = plan.bulkReceipt;
  return plan.venue === 'bulk' && receipt?.source === 'bulk.post.v1' && !plan.ignoreBulkReceipt &&
    typeof receipt.orderId === 'string' && Number.isSafeInteger(receipt.submittedAt) &&
    receipt.submittedAt >= plan.time && receipt.submittedAt - plan.time < 15000 ? receipt.submittedAt : null;
}

// Re-run exactly the same rule engine as live on the immutable source values.
// Optional thresholds change only the simulation, never its evidence scope.
export function confirmedRules(plan, thresholds) {
  const ledger=plan.capture?.clickLedger, time=submissionTime(plan);
  if (time == null || !matchesConfirmation(ledger,{...plan,time})) return null;
  const {dailyLimit,lossThreshold,cooldownMs,timeZone,dailyBasis} = ledger.settings;
  const cashflows=ledger.cashflows.map(r => !r?.cashBounds ? r :
    {...r,cashBounds:Object.fromEntries(Object.entries(r.cashBounds).map(([k,v])=>[k,BigInt(v)]))});
  const parameters={...ledger, cashflows, timeZone, dailyBasis, dailyLimit, lossThreshold, cooldownMs,
    ...thresholds,now:time,
    dailyComplete:ledger.dailyComplete && ledger.start <= time && time < ledger.end};
  const result=evaluateRules(parameters);
  return {daily:parameters.dailyLimit ? result.shift() : null,cooldown:parameters.lossThreshold ? result.shift() : null};
}
