import { tr } from './i18n.js';

// UTC half-open intervals. Multiple revisions of a bar are one covered interval.
export function missingTimes(bars, times, interval) {
  const seen = new Set(bars.map(bar => bar.time));
  const gaps = [];
  for (const time of times) {
    if (seen.has(time)) continue;
    const previous = gaps.at(-1);
    if (previous?.to === time) previous.to += interval;
    else gaps.push({from:time, to:time + interval});
  }
  return gaps;
}
function missingIntervals(bars, from, until, interval) {
  const count = (until - from) / interval;
  return missingTimes(bars, Array.from({length:count}, (_, i) => from + i * interval), interval);
}
const utc = time => new Date(time).toISOString().slice(0, 16).replace('T', ' ');
export function gapLabel(gaps) {
  if (!gaps?.length) return '';
  const ranges = gaps.slice(0, 3).map(gap => utc(gap.from) + ' – ' + utc(gap.to) + ' UTC');
  if (gaps.length > ranges.length) ranges.push(tr('ほか' + (gaps.length - ranges.length) + '区間', (gaps.length - ranges.length) + ' more intervals'));
  return ranges.join(', ');
}
export function candleCoverage(spot, perp, from, until, interval) {
  const labels = [
    [tr('現物足の欠損', 'Missing spot candles'), missingIntervals(spot, from, until, interval)],
    [tr('取引所足の欠損', 'Missing exchange candles'), missingIntervals(perp, from, until, interval)],
  ];
  return labels.filter(([, gaps]) => gaps.length).map(([label, gaps]) => label + ' ' + gapLabel(gaps)).join(' · ');
}
