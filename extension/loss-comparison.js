import { decimal, numeric, textAmount, UNIT } from './decimal.js';
import { accountKey, summarizeTrades } from './similar-trades.js';
import { compareStreaks } from './streaks.js';
import { currentLanguage } from './i18n.js';

// Separate the market and fee basis even if two imports use the same ticker.
// A GMTrade pool's trade-only net must never be used as an account balance.
export const lossScope = p => JSON.stringify([
  accountKey(p), p.market ?? p.symbol, p.side, p.settlementSource ?? null,
]);

function normalize(p) {
  const tradeOnly = p.native && p.venue === 'gmtrade';
  const costExact = tradeOnly ? p.tradeCostExact : p.costExact;
  const netExact = numeric(costExact) ? (tradeOnly ? p.tradeNetExact : p.netExact) : null;
  return { ...p, netExact, costExact };
}

function stats(rows) {
  const result = summarizeTrades(rows);
  const losses = rows.map(p => decimal(p.netExact)).filter(v => v < 0n)
    .sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const middle = Math.floor(losses.length / 2);
  result.exact.lossMedian = !losses.length ? null : textAmount(losses.length % 2 ? losses[middle]
    : (losses[middle - 1] + losses[middle]) / 2n);
  return result;
}

function compare(after, control) {
  // Compare magnitudes. A more negative net means a larger loss.
  if (after == null || control == null) return null;
  const delta = decimal(control) - decimal(after);
  return delta > UNIT / 100n ? 'larger' : delta < -UNIT / 100n ? 'smaller' : 'similar';
}

function aggregate(after, control) {
  const a = stats(after), b = stats(control);
  return { after: a, control: b, trend: compare(a.exact.lossMean, b.exact.lossMean),
    median: compare(a.exact.lossMedian, b.exact.lossMedian) };
}

// Bucket the sum of verified entry notionals in USD. Do not infer a Jupiter
// token quantity from a USD position change or a GMTrade index price.
function bandFor(position) {
  let amount = 0n;
  for (const e of position.events ?? []) {
    if (!['新規', '増玉'].includes(e.action)) continue;
    if (e.type === 'usdFill' && numeric(e.sizeUsd)) amount += decimal(e.sizeUsd) * UNIT;
    else if (e.type === 'gmtrade' && numeric(e.afterUsd) && numeric(e.beforeUsd))
      amount += (decimal(e.afterUsd) - decimal(e.beforeUsd)) * UNIT;
    else if (e.type === 'fill' && numeric(e.quantity) && numeric(e.price))
      amount += decimal(e.quantity) * decimal(e.price);
    else return null;
  }
  if (amount <= 0n) return null;
  const dollars = amount / (UNIT * UNIT);
  return dollars === 0n ? 0n : 1n << BigInt(dollars.toString(2).length - 1);
}

// Pick by coverage, never by the size or direction of the difference.
function commonBand(after, control) {
  const bands = new Map();
  for (const [group, rows] of Object.entries({ after, control })) for (const p of rows) {
    const floor = bandFor(p);
    if (floor == null) continue;
    if (!bands.has(floor)) bands.set(floor, { after: [], control: [], floor });
    bands.get(floor)[group].push(p);
  }
  const coverage = band => Math.min(band.after.length, band.control.length);
  const band = [...bands.values()].filter(b => coverage(b) > 0)
    .sort((a, b) => coverage(b) - coverage(a) || (a.floor < b.floor ? -1 : 1))[0];
  return band && { min: String(band.floor), max: String(band.floor * 2n || 1n),
    ...aggregate(band.after, band.control) };
}

export function lossComparison({ positions, sample = positions, depth = 2, scope = sample.length ? lossScope(sample[0]) : null }) {
  const history = positions.filter(p => lossScope(p) === scope).map(normalize);
  const targets = sample.filter(p => lossScope(p) === scope).map(normalize);
  const { groups, excluded, reasons } = compareStreaks({ positions: history, sample: targets, depth });
  const after = groups.loss.rows.map(r => r.position);
  const control = [...groups.win.rows, ...groups.other.rows].map(r => r.position);
  const overall = aggregate(after, control);
  const dates = [...after, ...control].map(p => p.closedAt).sort((a, b) => a - b);
  const start = dates[0], end = dates.at(-1);
  const midpoint = dates.length ? start + Math.floor((end - start) / 2) : null;
  const periods = [p => p.closedAt <= midpoint, p => p.closedAt > midpoint].map(
    test => aggregate(after.filter(test), control.filter(test))
  );
  const known = periods.every(p => p.trend !== null);
  const reversal = [overall, ...periods].some(p => p.trend === 'larger') &&
    [overall, ...periods].some(p => p.trend === 'smaller');
  const band = commonBand(after, control);
  // The first few entries naturally have no lookback. Missing settlement data
  // and ambiguous order, however, can bias the comparison even in large samples.
  const incomplete = excluded + reasons.missing + reasons.tie;
  const result = { overall, start, end, midpoint, periods, band, reversal, excluded: excluded + groups.held.rows.length,
    incomplete, input: null };
  if (incomplete || Math.min(overall.after.losses, overall.control.losses) < 10) return result;
  const bucket = n => n < 30 ? '10_29' : '30_plus';
  result.input = {
    version: 2, locale: currentLanguage(), scope: 'personal', task: 'history_compare', basis: 'loss_streak',
    facts: [
      'after_' + bucket(overall.after.count), 'control_' + bucket(overall.control.count),
      'loss_' + overall.trend, reversal ? 'period_reversal' : known ? 'period_consistent' : 'period_unknown',
      'median_' + overall.median,
      ...(band && Math.min(band.after.losses, band.control.losses) >= 10 ? ['comparable_size'] : []),
    ],
    limits: [reversal ? 'periods_disagree' : 'observed_only'],
  };
  return result;
}
