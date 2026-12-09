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
export function dailyProjection({ baseline, timeZone, asOf, enteredAt = asOf, holdMinutes, current, comparison }) {
  if (baseline == null) return null;
  if (!Number.isFinite(baseline) || Math.abs(baseline) > 1e9)
    throw Error('当日の確定損益は±10億 USD以内で入力してください。');
  if (!Number.isSafeInteger(asOf) || ![5, 15, 30, 60].includes(holdMinutes))
    throw Error('試算の基準時刻と保有時間を確認してください。');
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 100)
    throw Error('当日損益のタイムゾーンを確認してください。');
  let bounds;
  try {
    bounds = dayBounds(asOf, timeZone);
  } catch {
    throw Error('当日損益のタイムゾーンを確認してください。');
  }
  const [start, dayEnd] = bounds;
  if (!Number.isSafeInteger(enteredAt) || enteredAt < start || enteredAt > asOf)
    throw Error('日付が変わりました。当日の確定損益を入力し直してください。');
  // The projection changes when the holding deadline first reaches midnight,
  // even if the price used to calculate the original estimate is still valid.
  const cutoff = dayEnd - holdMinutes * 60_000;
  const reason = asOf >= cutoff ? '保有期限が翌日のため保留' :
    ![current, comparison].every(Number.isFinite) ? '評価できる過去の局面がないため保留' : null;
  const total = value => reason ? null : displayValue(decimal(baseline) + decimal(value));
  return {
    baseline, timeZone, asOf, enteredAt, validUntil: asOf < cutoff ? cutoff : dayEnd,
    current: total(current), comparison: total(comparison), reason,
  };
}
