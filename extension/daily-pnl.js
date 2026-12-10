import { tr } from './i18n.js';
import { planNotes } from './plan-labels.js';
import { decimal, numeric, textAmount } from './decimal.js';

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

// The realized portion includes only the new closing fee. Prior entry fees and
// settled funding already belong to the daily balance. Only added exposure
// takes a new historical round trip (including its own entry and exit costs).
export function dailyOrderChanges(position, replaySizes) {
  const legs = [position.current, position.comparison];
  const open = legs.map(leg => numeric(leg.openingNotional) && decimal(leg.openingNotional) > 0n ? leg.openingNotional : null);
  const tails = open.some(Boolean) ? replaySizes(...open) : [];
  return legs.map((leg, i) => {
    const settled = numeric(leg.realized) && numeric(leg.added);
    const tail = open[i] ? tails[i] : null;
    const cash = settled && (decimal(leg.added) === 0n || numeric(tail))
      ? textAmount(decimal(leg.realized) + (tail == null ? 0n : decimal(tail))) : null;
    return { purpose:leg.purpose ?? null, closing:leg.realized ?? null, openingTail:tail ?? null,
      future:!settled || decimal(leg.added) !== 0n, cash };
  });
}

// The declaration is local to this estimate. It is never evidence for a pause rule.
// Both scenarios assume a fresh entry now, with all modelled costs booked by exit.
export function dailyProjection({ baseline, timeZone, asOf, enteredAt = asOf, holdMinutes, current, comparison, bulk, evidence, venue, account, changes, scopeMismatch = false }) {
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
  const cutoff = dayEnd - holdMinutes * 60_000;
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
  const missing = tr(...planNotes.noCases);
  const scopeReason = tr('日次額と注文の口座・サブ口座が一致しません。', 'Daily P&L and order account or subaccount differ.');
  const incomplete = tr('注文で新たに確定する損益・費用または下位平均が不明です。', 'The incremental realized P&L, fees or downside sample is unverified.');
  const legs = changes ?? [current, comparison].map(value => ({
    cash: [current, comparison].every(Number.isFinite) ? value : null, future:true
  }));
  const reasons = legs.map(leg => scopeMismatch ? scopeReason : leg.future && asOf >= cutoff ? tr(...planNotes.midnight) :
    leg.cash == null ? (changes ? incomplete : missing) : null);
  const totals = legs.map((leg, i) => reasons[i] ? null : textAmount(decimal(verified?.net ?? baseline) + decimal(leg.cash)));
  return {
    baseline, timeZone, asOf, enteredAt, start, end:dayEnd,
    ...(verified && { source:evidence?.venue ?? 'bulk', baselineExact:verified.net }),
    ...(evidence && { account, pdaIndex:evidence.pdaIndex, subaccount:evidence.subaccount, basis:evidence.basis,
      coverage:evidence.source, checkedAt:enteredAt }),
    validUntil: Math.min(legs.some(l=>l.future) && asOf < cutoff ? cutoff : dayEnd, verified?.validUntil ?? Infinity),
    ...(changes && {changes}),
    current: totals[0] == null ? null : Number(totals[0]), comparison: totals[1] == null ? null : Number(totals[1]),
    currentExact:totals[0], comparisonExact:totals[1], currentReason:reasons[0], comparisonReason:reasons[1],
    reason: [...new Set(reasons.filter(Boolean))].join(' ') || null,
  };
}
