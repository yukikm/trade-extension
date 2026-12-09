import { tr } from './i18n.js';
import { decimal, numeric, textAmount } from './decimal.js';
import { previousSettlements } from './review.js';
import { summarizeTrades } from './similar-trades.js';

export const streakDepths = [2, 3, 4, 5];

function classify(prior) {
  if (prior.every(p => decimal(p.netExact) > 0n)) return 'win';
  if (prior.every(p => decimal(p.netExact) < 0n)) return 'loss';
  return 'other';
}

// Remove one group at a time, without replaying or reclassifying later orders.
// Include held rows in the unchanged baseline. Their own results are known.
function skipGroup(group, total) {
  if (!group.rows.length) return null;
  let gains = 0n, losses = 0n;
  for (const { position } of group.rows) {
    const net = decimal(position.netExact);
    if (net > 0n) gains += net;
    else losses -= net;
  }
  return {
    forgone: textAmount(gains),
    avoided: textAmount(losses),
    difference: textAmount(losses - gains),
    remaining: textAmount(total + losses - gains),
  };
}

// Classify the selected positions against the full journal visible at the
// review cutoff. A symbol, direction or range filter only narrows the sample.
export function compareStreaks({ positions, sample = positions, depth = 2 }) {
  if (!streakDepths.includes(depth)) throw new RangeError(tr('連続回数は2〜5回から選んでください。', 'Choose a streak length from 2 to 5.'));
  const history = previousSettlements(positions, depth);
  const groups = { win: { rows: [] }, loss: { rows: [] }, other: { rows: [] }, held: { rows: [] } };
  const reasons = { short: 0, tie: 0, missing: 0 };
  let total = 0n, count = 0;
  for (const position of sample) {
    if (!Number.isSafeInteger(position.closedAt) || !numeric(position.netExact) || !numeric(position.costExact)) continue;
    const { prior, reason } = history.get(position.id) ?? { prior: [], reason: 'short' };
    const hold = reason ?? (prior.some(p => !numeric(p.netExact)) ? 'missing' : null);
    if (hold) reasons[hold]++;
    const key = hold ? 'held' : classify(prior);
    groups[key].rows.push({ position, prior, reason: hold });
    total += decimal(position.netExact);
    count++;
  }
  for (const group of Object.values(groups)) {
    group.stats = summarizeTrades(group.rows.map(row => row.position));
  }
  for (const key of ['win', 'loss']) groups[key].skip = skipGroup(groups[key], total);
  return {
    groups, reasons, count, excluded: sample.length - count,
    assessed: count - groups.held.rows.length,
    total: count ? textAmount(total) : null,
  };
}
