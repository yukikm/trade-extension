import { tr } from './i18n.js';
import { dailyLabels, planNotes } from './plan-labels.js';
import { UNIT, decimal, numeric, textAmount } from './decimal.js';

const hour = 3600000;
export function dayBounds(now, timeZone) {
  const format = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  });
  const today = format.format(now);
  // Search for the first matching instant, then the first nonmatching instant.
  // A local date can contain 23 or 25 hours or begin after a skipped midnight.
  function boundary(first, last, lookingForToday) {
    while (last - first > 1) {
      const middle = first + Math.floor((last - first) / 2);
      if ((format.format(middle) === today) === lookingForToday) last = middle;
      else first = middle;
    }
    return last;
  }
  return [boundary(now - 48 * hour, now, true), boundary(now, now + 48 * hour, false)];
}

// Only out-of-sample, paired net receipts may supply the fresh-entry tail.
// A timing bound is needed for every row: otherwise the two sizes could end
// up ranked over a different set of same-day cash flows.
export function dailyOpeningTails(assessment, notionals) {
  if (assessment?.status !== 'eligible' || !Number.isSafeInteger(assessment.count) ||
      !Number.isSafeInteger(assessment.universe) || assessment.universe < assessment.count ||
      assessment.count < assessment.rule.minCount || !assessment.count || !numeric(assessment.rule.maxMissingPct) ||
      BigInt(assessment.universe-assessment.count)*100n*UNIT > BigInt(assessment.universe)*decimal(assessment.rule.maxMissingPct) ||
      assessment.periods?.length !== 2 || !assessment.rule.notionals.every((n,i) =>
        numeric(notionals[i]) && decimal(n) === decimal(notionals[i]))) return null;
  const rows = [];
  let universe = 0;
  for (const period of assessment.periods) {
    if (!Array.isArray(period.rows) || !Number.isSafeInteger(period.unknown) || period.unknown < 0 ||
        period.rows.length !== period.signals || period.universe !== period.signals + period.unknown) return null;
    const matched = period.rows.filter(r => !r.reasons);
    if (!matched.length || matched.length !== period.count) return null;
    universe += period.universe;
    rows.push(...matched);
  }
  if (universe !== assessment.universe || rows.length !== assessment.count || rows.some(r =>
      !Number.isSafeInteger(r.time) || !Number.isSafeInteger(r.entryTime) || r.time > r.entryTime ||
      r.net?.length !== 2 || !r.net.every(numeric) || r.cash?.length !== 2 || r.cashBy?.length !== 2 ||
      r.cash.some((c,i) => !c || !numeric(c.grossUsd) || !numeric(c.feeUsd) || decimal(c.grossUsd)+decimal(c.feeUsd) !== decimal(r.net[i])) ||
      !r.cashBy.every(t => Number.isSafeInteger(t) && t >= r.entryTime))) return null;
  const count = Math.ceil(rows.length / 10);
  return [0,1].map(i => {
    const bottom = rows.map(r => ({n:decimal(r.net[i]),row:r})).sort((a,b) =>
      a.n < b.n ? -1 : a.n > b.n ? 1 : a.row.time-b.row.time).slice(0,count);
    const amount = bottom.reduce((sum,x) => sum+x.n,0n) / BigInt(count);
    return {amount:textAmount(amount),currency:'USD',basis:'matched-settlements',count,matched:rows.length,universe,
      source:assessment.orderSource,settlementSource:assessment.rule.settlementSource,asOf:assessment.asOf,
      nativeCurrency:bottom[0].row.cash[i].currency,caseTimes:bottom.map(x=>x.row.time),
      maxDelay:bottom.reduce((max,{row}) => Math.max(max,row.cashBy[i]-row.entryTime),0)};
  });
}

// The account ledger describes past postings. It cannot prove that the next
// reduction settles no additional carrying cost or establish a future FX rate.
export function dailyOrderChanges(position, tails) {
  return [position?.current,position?.comparison].map((leg,i) => {
    const purpose = leg?.purpose ?? null;
    const opening = purpose === 'open';
    const closing = ['close','reduce','reverse'].includes(purpose);
    const quote = position?.quote ?? null;
    const reasons = [];
    if (closing && quote !== 'USD') reasons.push(tr(...dailyLabels.fx));
    if (closing) reasons.push(tr(...dailyLabels.carry));
    // A fresh-entry assessment cannot price a reduction, a reversal, an
    // increase to an existing position or an order with an unknown purpose.
    const tail = opening ? tails?.[i] : null;
    if (!tail && (!closing || purpose === 'reverse')) reasons.push(tr(...dailyLabels.sample));
    return {purpose,quote,closing:leg?.realized ?? null,closingFee:leg?.closingFee ?? null,
      carry:closing ? 'unverified-at-close' : null,conversion:closing && quote === 'USD' ? 'reported-usd' :
        closing ? 'missing-at-settlement' : null,openingTail:tail?.amount ?? null,receipt:tail ?? null,
      future:!closing || purpose === 'reverse',maxDelay:tail?.maxDelay ?? null,
      cash:tail?.amount ?? null,reason:reasons.join(' ') || null};
  });
}

// The declaration is local to this estimate. It is never evidence for a pause rule.
// Both scenarios assume a fresh entry now, with all modelled costs booked by exit.
export function dailyProjection({ baseline, timeZone, asOf, enteredAt = asOf, holdMinutes, bulk, evidence, venue, account, changes, scopeMismatch = false }) {
  if (baseline == null) return null;
  if (!Number.isFinite(baseline) || (!bulk && !evidence && Math.abs(baseline) > 1e9))
    throw Error(tr('当日の確定損益は±10億 USD以内で入力してください。', 'Enter realized daily P&L between −1 billion and +1 billion USD.'));
  if (!Number.isSafeInteger(asOf) || ![5, 15, 30, 60].includes(holdMinutes))
    throw Error(tr('試算の基準時刻と保有時間を確認してください。', 'Check the reference time and holding period.'));
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 100)
    throw Error(tr('当日損益のタイムゾーンを確認してください。', 'Check the time zone for daily P&L.'));
  let bounds;
  try {
    bounds = dayBounds(asOf, timeZone);
  } catch {
    throw Error(tr('当日損益のタイムゾーンを確認してください。', 'Check the time zone for daily P&L.'));
  }
  const [start, dayEnd] = bounds;
  if (!Number.isSafeInteger(enteredAt) || enteredAt < start || enteredAt > asOf)
    throw Error(tr('日付が変わりました。当日の確定損益を入力し直してください。', 'A new day has started. Enter today’s realized P&L again.'));
  // The projection changes when the holding deadline first reaches midnight,
  // even if the price used to calculate the original estimate is still valid.

  const verified = evidence ?? bulk;
  if (evidence && (evidence.venue !== venue || evidence.account !== account || evidence.basis !== 'posted-cashflows' ||
      evidence.status !== 'verified' || evidence.timeZone !== timeZone || evidence.start !== start ||
      evidence.end !== dayEnd || evidence.asOf !== enteredAt || typeof evidence.source !== 'string' || !evidence.source ||
      ![evidence.pdaIndex, evidence.subaccount].every(i => Number.isInteger(i) && i >= 0 && i <= 255) ||
      (venue !== 'phoenix' && (evidence.pdaIndex || evidence.subaccount))))
    throw Error(tr('当日損益の口座・日付・照会元を確認してください。', 'Check the account, local day and source of daily P&L.'));
  if (verified && (typeof verified.net !== 'string' || !/^-?\d{1,38}(?:\.\d{1,30})?$/.test(verified.net) ||
      Number(verified.net) !== baseline || !Number.isSafeInteger(verified.validUntil) || verified.validUntil <= asOf ||
      verified.validUntil > Math.min(dayEnd, enteredAt + 30_000)))
    throw Error(tr('当日損益を再取得してください。', 'Refresh the daily P&L.'));
  const scopeReason = tr(...dailyLabels.scope);
  const incomplete = tr(...dailyLabels.incomplete);
  const legs = changes ?? dailyOrderChanges(null,null);
  const cutoffs = legs.map(leg => dayEnd - (leg.maxDelay ?? holdMinutes * 60_000));
  const reasons = legs.map((leg,i) => scopeMismatch ? scopeReason : leg.future && asOf >= cutoffs[i] ? tr(...planNotes.midnight) :
    leg.cash == null ? (leg.reason || incomplete) : null);
  const totals = legs.map((leg, i) => reasons[i] ? null : textAmount(decimal(verified?.net ?? baseline) + decimal(leg.cash)));
  const currency = legs.find(l=>l.receipt)?.receipt.nativeCurrency;
  const projectionNote = currency === 'USDC' ? tr(...dailyLabels.settled) : null;
  return {
    projectionNote, baseline, timeZone, asOf, enteredAt, start, end:dayEnd,
    ...(verified && { source:evidence?.venue ?? 'bulk', baselineExact:verified.net }),
    ...(evidence && { currency:'USD',valuations:evidence.valuations ?? [],valuationNote:evidence.valuations?.some(r => r.kind === 'fixed') ?
      tr(...dailyLabels.fixed) : null, account, pdaIndex:evidence.pdaIndex, subaccount:evidence.subaccount, basis:evidence.basis,
      coverage:evidence.source, checkedAt:enteredAt }),
    validUntil: Math.min(dayEnd,...cutoffs.filter((cutoff,i) => legs[i].future && asOf < cutoff), verified?.validUntil ?? Infinity),
    ...(changes && {changes}),
    current: totals[0] == null ? null : Number(totals[0]), comparison: totals[1] == null ? null : Number(totals[1]),
    currentExact:totals[0], comparisonExact:totals[1], currentReason:reasons[0], comparisonReason:reasons[1],
    reason: [...new Set(reasons.filter(Boolean))].join(' ') || null,
  };
}
