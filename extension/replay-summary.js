import { decimal, textAmount } from './decimal.js';

function exactMean(stats) {
  return stats.count ? textAmount(decimal(stats.totalExact) / BigInt(stats.count)) : null;
}

// Keep the unrounded means for the period gap without copying individual fills.
export function replaySummary(sim) {
  const periodStats = (current, comparison) => {
    return {
      count: current.count,
      mean: current.mean,
      comparisonMean: comparison.mean,
      exact: { mean: exactMean(current), comparisonMean: exactMean(comparison) },
    };
  };
  return {
    period: sim.period,
    slots: sim.slots,
    signals: sim.signals,
    evaluated: sim.evaluated,
    missingSpot: sim.missingSpot,
    missingPerp: sim.missingPerp,
    pending: sim.pending,
    exclusions: sim.exclusions,
    split: {
      earlier: periodStats(sim.training, sim.trainingComparison),
      later: periodStats(sim.holdout, sim.holdoutComparison),
    },
  };
}

export function periodGap({ earlier, later }, key) {
  if (!earlier.count || !later.count) return null;
  const difference = decimal(later.exact[key]) - decimal(earlier.exact[key]);
  return textAmount(difference < 0n ? -difference : difference);
}
