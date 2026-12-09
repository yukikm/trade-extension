import { tr } from './i18n.js';
import { planNotes } from './plan-labels.js';
import { decimal, displayValue } from './decimal.js';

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

// The declaration is local to this estimate. It is never evidence for a pause rule.
// Both scenarios assume a fresh entry now, with all modelled costs booked by exit.
export function dailyProjection({ baseline, timeZone, asOf, enteredAt = asOf, holdMinutes, current, comparison, bulk }) {
  if (baseline == null) return null;
  if (!Number.isFinite(baseline) || Math.abs(baseline) > 1e9)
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
  const reason = asOf >= cutoff ? tr(...planNotes.midnight) :
    ![current, comparison].every(Number.isFinite) ? tr(...planNotes.noCases) : null;
  if (bulk && (typeof bulk.net !== 'string' || !/^-?\d{1,32}(?:\.\d{1,18})?$/.test(bulk.net) ||
      Number(bulk.net) !== baseline || !Number.isSafeInteger(bulk.validUntil) || bulk.validUntil <= asOf ||
      bulk.validUntil > Math.min(dayEnd, enteredAt + 30_000)))
    throw Error(tr('BULKの当日損益を再取得してください。', 'Refresh the BULK daily P&L.'));
  const total = value => reason ? null : displayValue(decimal(bulk?.net ?? baseline) + decimal(value));
  return {
    baseline, timeZone, asOf, enteredAt,
    ...(bulk && { source: 'bulk', baselineExact: bulk.net }),
    validUntil: Math.min(asOf < cutoff ? cutoff : dayEnd, bulk?.validUntil ?? Infinity),
    current: total(current), comparison: total(comparison), reason,
  };
}
