import { priceIndex, replay, replayCosts, settlement, tradeModel } from './analysis.js';
import { bracketGrid } from './bracket-search.js';
import { decimal, displayValue, positivePrice } from './decimal.js';
import { findExit, usableReplayBar } from './replay-exit.js';

const MINUTE = 60_000, BAR = 5 * MINUTE;
const pending = { error: 'pending' };
const missing = { error: 'missingBar' };
const unavailableCost = { error: 'cost' };

function sample() {
  return {
    count: 0, wins: 0, losses: 0, total: 0n, worst: null,
    target: 0, stop: 0, time: 0, overlaps: false, lastExit: 0,
    pending: 0, missingBar: 0, ambiguous: 0, gap: 0, cost: 0,
  };
}

function add(period, outcome) {
  if (outcome.error) {
    period[outcome.error]++;
    return;
  }
  const { entryTime, exitTime, reason, net } = outcome;
  period.count++;
  period[reason]++;
  if (net > 0n) period.wins++;
  if (net < 0n) period.losses++;
  if (period.worst == null || net < period.worst) period.worst = net;
  period.total += net;
  if (entryTime < period.lastExit) period.overlaps = true;
  period.lastExit = Math.max(period.lastExit, exitTime);
}

function summary({ lastExit, ...period }) {
  const { count, total, worst, pending, missingBar, ambiguous, gap, cost } = period;
  const excluded = pending + missingBar + ambiguous + gap + cost;
  return {
    ...period, signals: count + excluded, excluded,
    winRate: count ? period.wins / count : null,
    mean: count ? displayValue(total / BigInt(count)) : null,
    total: count ? displayValue(total) : null,
    worst: count ? displayValue(worst) : null,
  };
}

// Compute once per (entry time, exit time, side), even when many different
// target/stop pairs led to the same fill. Always use actual elapsed minutes.
function settle(options, model, entry, closing) {
  if (!options.costSchedule) {
    const holdMinutes = (closing.time - entry.time) / MINUTE;
    return settlement(entry.open, closing.open, { ...model, holdMinutes }).net;
  }
  const start = entry.openExact ?? entry.open, end = closing.openExact ?? closing.open;
  if (!positivePrice(start) || !positivePrice(end) ||
      Number(start) !== Number(entry.open) || Number(end) !== Number(closing.open)) return missing;
  const costs = replayCosts(model, options, start, end, entry.time, closing.time, options.priceBasis === 'oracle');
  return costs.net == null ? unavailableCost : decimal(costs.net);
}

// Each possible actual entry open is priced once. A 5-minute delay on one
// signal can coincide with an immediate entry on a later signal.
function evaluate(entryTime, options, index, models, holds, rules) {
  const reference = options.priceBasis === 'oracle';
  const entry = index.get(entryTime);
  const valid = usableReplayBar(entry, reference);
  const outcomes = [];
  for (const model of models) {
    const prices = new Map();
    const terminal = [];
    let start = entryTime;
    for (const holdMinutes of holds) {
      const deadline = entryTime + holdMinutes * MINUTE;
      // A recent signal must age through the whole horizon, regardless of
      // whether a barrier has already fired. Do not require observed prices
      // after an actual early exit, though.
      if (deadline + BAR > options.asOf || !valid) {
        const outcome = deadline + BAR > options.asOf ? pending : missing;
        for (let i = 0; i < rules.length; i++) outcomes.push(outcome);
        continue;
      }
      for (let i = 0; i < rules.length; i++) {
        if (terminal[i]) {
          outcomes.push(terminal[i]);
          continue;
        }
        // In ascending holding periods, only inspect the new candles. An
        // unresolved bracket still uses its original entry and barriers.
        const rule = rules[i];
        const exit = findExit(index, start, deadline, entry.open, rule, model.direction, options.asOf, reference);
        let outcome = exit;
        if (!exit.error) {
          if (!prices.has(exit.time)) prices.set(exit.time, settle(options, model, entry, index.get(exit.time)));
          const net = prices.get(exit.time);
          outcome = typeof net === 'bigint' ? { entryTime, exitTime: exit.time, reason: exit.reason, net } : net;
        }
        // A missing execution candle also blocks any longer bracket path.
        // Pure time exits do not need evidence on intervening candles.
        if (rule.exitMode === 'bracket' && exit.reason !== 'time') terminal[i] = outcome;
        outcomes.push(outcome);
      }
      start = deadline;
    }
  }
  return outcomes;
}

// Compare exact mean net P&L, never totals across differently sized samples.
function compareMean(a, b) {
  if (!a.count || !b.count) return b.count - a.count;
  const diff = a.total * BigInt(b.count) - b.total * BigInt(a.count);
  return diff > 0n ? -1 : diff < 0n ? 1 : 0;
}

function ranking(stats, minimum) {
  return stats.map((_, i) => i).filter(i => stats[i].count >= minimum).sort((i, j) =>
    compareMean(stats[i], stats[j]) || Number(j === 0) - Number(i === 0) ||
    stats[j].count - stats[i].count || i - j);
}

function ties(indices, stats) {
  return indices.filter(i => compareMean(stats[i], stats[indices[0]]) === 0).length;
}

// Match by the originating signal, not the (possibly delayed) fill time.
// Neither ranking is affected by this descriptive comparison.
function matchedComparison(traces) {
  return (index, period = 'all', reference = 0) => {
    if (!Number.isInteger(index) || !traces[index] || !Number.isInteger(reference) || !traces[reference] ||
        !['all', 'training', 'holdout'].includes(period)) return null;
    const current = sample(), candidate = sample();
    const first = traces[reference], other = traces[index];
    for (let i = 0; i < first.length; i++) {
      const a = first[i], b = other[i];
      if (!a || !b || (period !== 'all' && (a.period !== period || b.period !== period))) continue;
      add(current, a.fill);
      add(candidate, b.fill);
    }
    return current.count ? { count: current.count, current: summary(current), candidate: summary(candidate) } : null;
  };
}

export function searchStrategies(options, baselineSim) {
  const { asOf = Date.now() } = options;
  const settings = { ...options, asOf };
  const base = baselineSim ?? replay(settings);
  const { holdoutStart } = base.period;
  const rules = bracketGrid(settings, base.exitRule);
  const model = tradeModel(settings);
  const models = [model, tradeModel({ ...settings, side: model.side === 'long' ? 'short' : 'long' })];
  const delays = [0, 5, 15, 30];
  const holds = [...new Set([5, 15, 30, 60, model.holdMinutes])].sort((a, b) => a - b);
  const variants = models.flatMap(({ side }) => holds.flatMap(holdMinutes =>
    rules.map(rule => ({ side, holdMinutes, ...rule }))));
  const rows = delays.flatMap(delayMinutes => variants.map(row => ({ ...row, delayMinutes })));
  const all = rows.map(sample), training = rows.map(sample), holdout = rows.map(sample);
  const traces = rows.map(() => []);

  // The original replay fixes the signal *before* seeing the exit or even
  // the availability of the entry price. A short tests those same signals,
  // including ones that failed to fill with the original long (and vice versa).
  const prices = priceIndex(settings.perp, asOf);
  const index = new Map();
  for (const time of prices.keys()) index.set(time, prices.get(time, time + BAR));
  const paths = new Map();
  base.orderSignals.forEach(({ time, entryTime }, signal) => {
    for (const [d, delay] of delays.entries()) {
      const start = entryTime + delay * MINUTE;
      if (!paths.has(start)) paths.set(start, evaluate(start, settings, index, models, holds, rules));
      const fills = paths.get(start);
      for (let j = 0; j < variants.length; j++) {
        const i = d * variants.length + j, fill = fills[j];
        const period = time >= holdoutStart ? 'holdout'
          : start + variants[j].holdMinutes * MINUTE + BAR <= holdoutStart ? 'training' : 'crossing';
        add(all[i], fill);
        if (period === 'holdout') add(holdout[i], fill);
        else add(training[i], period === 'training' ? fill : pending);
        if (!fill.error) traces[i][signal] = { fill, period };
      }
    }
  });

  // The original settings always occupy row zero. Preserve grid ordering
  // for ties, even when the current holding period is not the shortest.
  const original = holds.indexOf(model.holdMinutes) * rules.length;
  for (const items of [rows, all, training, holdout, traces]) items.unshift(...items.splice(original, 1));
  const ranked = ranking(all, 0);
  const eligible = ranked.filter(i => all[i].count >= 10 && training[i].count >= 5 && holdout[i].count >= 3);
  const trainingRanked = ranking(training, 5);
  const report = {
    rows: rows.map((row, i) => ({
      ...row, all: summary(all[i]), training: summary(training[i]), holdout: summary(holdout[i]),
      crossing: all[i].count - training[i].count - holdout[i].count,
    })),
    current: 0, delays, holds, signals: base.orderSignals.length, holdoutStart,
    ranked, eligible, retrospective: eligible[0] ?? null, retrospectiveTies: ties(eligible, all),
    trainingRanked, candidate: trainingRanked[0] ?? null, ties: ties(trainingRanked, training),
  };
  return Object.defineProperty(report, 'compare', { value: matchedComparison(traces) });
}
