import { evidenceWindow, parseInstant, reviewSpan, selectEvidence, validReview } from './fundamentals.js';
import { isMarketSymbol } from './markets.js';

const hour = 3_600_000, day = 24 * hour, bar = 300_000;
const exact = (value, keys) => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const count = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;

// Only the extension sees these points. Neither endpoint accepts a row array.
export function validTrendPoints(points, stats, now = Date.now()) {
  return Array.isArray(points) && points.length === stats.total.count && points.length >= 2 && points.length <= 50 &&
    points.every((p, i) => exact(p, ['time','asset','side','action']) && isMarketSymbol(p.asset) &&
      Number.isSafeInteger(p.time) && p.time >= Date.UTC(2020, 0, 1) + bar && p.time <= now &&
      (!i || points[i - 1].time >= p.time) && validReview({kind:'trade', side:p.side, action:p.action}));
}

function moves() {
  return {withMove:0, againstMove:0, flat:0, favorable:0, adverse:0, unchanged:0,
    alignedLaterFavorable:0, alignedLaterAdverse:0, opposedLaterFavorable:0, opposedLaterAdverse:0};
}

// The server and worker accept only the same bounded count fields. Prior
// and later coverage may differ, particularly for very recent executions.
export function validTrendContext(value, stats) {
  if (!exact(value, ['covered','priorNews','laterNews','entries','exits']) ||
      !count(value.covered, stats.total.count) || !value.covered ||
      !count(value.priorNews, value.covered) || !count(value.laterNews, value.covered)) return false;
  function valid(group, max) {
    const limit = Math.min(max, value.covered);
    return exact(group, Object.keys(moves())) && Object.values(group).every(n => count(n, limit)) &&
      group.withMove + group.againstMove + group.flat <= limit &&
      group.favorable + group.adverse + group.unchanged <= limit &&
      group.alignedLaterFavorable + group.alignedLaterAdverse <= group.withMove &&
      group.opposedLaterFavorable + group.opposedLaterAdverse <= group.againstMove &&
      group.alignedLaterFavorable + group.opposedLaterFavorable <= group.favorable &&
      group.alignedLaterAdverse + group.opposedLaterAdverse <= group.adverse;
  }
  return valid(value.entries, stats.open.count + stats.add.count) &&
    valid(value.exits, stats.close.count + stats.reduce.count);
}

// Reuse a single verified search for neighboring trades. Prefer windows
// covering the most rows, breaking ties in favor of more recent activity.
// Leave room within each side of the search for a full day of news.
function windows(points) {
  const groups = [];
  let rest = points;
  while (rest.length && groups.length < 3) {
    let best;
    for (const {asset,time} of rest) {
      const end = time - time % bar;
      const {query} = evidenceWindow({asset, start:end - bar, end, time});
      const rows = rest.filter(p => p.asset === asset && Math.abs(p.time - query.bucketEnd) <= reviewSpan - day);
      if (!best || rows.length > best.rows.length) best = {query:{...query, reviewVersion:1}, rows};
    }
    groups.push(best);
    rest = rest.filter(p => !best.rows.includes(p));
  }
  return groups;
}

// Compare two observations on the same side of the fill. A price change
// spanning the unfinished fill bar cannot be attributed to either period.
function movement(prices, end, side, later) {
  const near = later ? prices.find(row => row.at >= end + bar) : prices.findLast(row => row.at <= end);
  if (!near || Math.abs(near.at - (later ? end + bar : end)) > hour) return;
  const target = near.at + (later ? hour : -hour);
  let far;
  for (const row of prices) {
    const distance = Math.abs(row.at - target);
    if (distance <= hour / 3 && (!far || distance < Math.abs(far.at - target))) far = row;
  }
  if (!far) return;
  const change = later ? far.priceUsd - near.priceUsd : near.priceUsd - far.priceUsd;
  return Math.sign(side === 'long' ? change : -change);
}

function observe(result, snapshot, prices, {time, asset, side, action}) {
  const end = time - time % bar, start = end - bar;
  const selection = selectEvidence({asset, time, start, end, review:{kind:'trade', side, action}}, snapshot, {start,end});
  // Use the same eligible pre-fill and retrospective sources as the
  // individual review. Display-only news never contributes to AI evidence.
  const prior = selection.articles.some(a => parseInstant(a.versionAvailableAt).time >= end - day) ||
    selection.archive?.some(a => Date.parse(a.publishedAt) >= end - day);
  const later = selection.retrospective?.articles.some(a => parseInstant(a.versionAvailableAt).time <= end + day) ||
    selection.retrospective?.archive.some(a => Date.parse(a.availableAt) <= end + day);
  if (prior) result.priorNews++;
  if (later) result.laterNews++;
  let observed = prior || later;
  if (side && action) {
    const group = ['open','add'].includes(action) ? result.entries : result.exits;
    const before = movement(prices, end, side, false), after = movement(prices, end, side, true);
    if (before !== undefined) group[before > 0 ? 'withMove' : before < 0 ? 'againstMove' : 'flat']++;
    if (after !== undefined) group[after > 0 ? 'favorable' : after < 0 ? 'adverse' : 'unchanged']++;
    if (before && after)
      group[(before > 0 ? 'aligned' : 'opposed') + (after > 0 ? 'LaterFavorable' : 'LaterAdverse')]++;
    observed ||= before !== undefined || after !== undefined;
  }
  if (observed) result.covered++;
}

export async function collectTrendContext(points, read, signal) {
  signal.throwIfAborted();
  const result = {covered:0, priorNews:0, laterNews:0, entries:moves(), exits:moves()};
  const searches = windows(points);
  const snapshots = await Promise.all(searches.map(({query}) => read(query).catch(() => null)));
  signal.throwIfAborted();
  snapshots.forEach((snapshot, index) => {
    if (!snapshot?.tradeReview || snapshot.asset !== searches[index].query.asset) return;
    const prices = [...snapshot.coinGeckoWeek ?? [], ...snapshot.coinGecko ?? [], ...snapshot.coinGeckoAfter ?? []];
    for (const point of searches[index].rows) observe(result, snapshot, prices, point);
  });
  return result.covered ? result : undefined;
}
