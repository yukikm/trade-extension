import { decimal, numeric, textAmount } from './decimal.js';
import { closedBy, fileLane, hasSpotRegime, matchesSpotRegime } from './review.js';
import { spotReferenceAsset } from './review-markets.js';

export const accountKey = (p) => JSON.stringify([p.venue, p.account, p.subaccount ?? null, ...(p.native ? ['native'] : []), ...fileLane(p)]);
const average = (total, count) => count ? textAmount(total / BigInt(count)) : null;

// Only the ledger's settled amounts are comparable. The rounded display values
// cannot replace missing evidence, and netExact already includes signed costs.
export function summarizeTrades(rows) {
  const nets = [];
  let cost = 0n, gains = 0n, losses = 0n, winCount = 0, lossCount = 0;
  for (const p of rows) {
    if (!Number.isSafeInteger(p.closedAt) || !numeric(p.netExact) || !numeric(p.costExact)) continue;
    const net = decimal(p.netExact);
    cost += decimal(p.costExact);
    nets.push(net);
    if (net > 0n) {
      gains += net;
      winCount++;
    } else if (net < 0n) {
      losses += net;
      lossCount++;
    }
  }
  nets.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const count = nets.length;
  const tailCount = Math.ceil(count / 10);
  const tail = nets.slice(0, tailCount).reduce((a, b) => a + b, 0n);
  // Store the fixed-point amounts alongside the numeric metrics so the
  // journal and saved previews can round directly to cents just once.
  const exact = {
    total: count ? textAmount(gains + losses) : null,
    cost: count ? textAmount(cost) : null,
    mean: average(gains + losses, count),
    winMean: average(gains, winCount),
    lossMean: average(losses, lossCount),
    tailMean: average(tail, tailCount),
    worst: count ? textAmount(nets[0]) : null,
  };
  return {
    count,
    wins: winCount,
    losses: lossCount,
    flat: count - winCount - lossCount,
    tailCount,
    ...Object.fromEntries(Object.entries(exact).map(([k, v]) => [k, v == null ? null : Number(v)])),
    exact,
  };
}

// Match the journal's order of operations. The 100-position limit is per
// account, after applying the closing cutoff but before side and asset filters.
// Both reference and context come from spotContext at their respective times.
export function similarTrades({ closed, group, selection, context, range = '100' }) {
  const { cutoff, side, reference, symbol = 'SOL' } = selection ?? {};
  const validCutoff = Number.isSafeInteger(cutoff);
  const historical = validCutoff ? closed.filter((p) =>
    accountKey(p) === group && Number.isSafeInteger(p.openedAt) && closedBy(p, cutoff) && p.openedAt <= p.closedAt
  ).sort((a, b) => b.closedAt - a.closedAt) : [];
  const scoped = range === 'all' ? historical : historical.slice(0, 100);
  const eligible = scoped.filter((p) => spotReferenceAsset(p) === symbol && (!side || p.side === side));
  let available = 0;
  const rows = eligible.filter((p) => {
    const entry = context(p);
    if (hasSpotRegime(entry)) available++;
    return matchesSpotRegime(reference, entry);
  });
  const stats = summarizeTrades(rows);
  return {
    eligibleRows: eligible,
    rows,
    stats,
    coverage: {
      historical: historical.length,
      scoped: scoped.length,
      eligible: eligible.length,
      available,
      missing: eligible.length - available,
      matched: rows.length,
      incomplete: rows.length - stats.count,
      referenceReady: validCutoff && hasSpotRegime(reference),
    },
  };
}
