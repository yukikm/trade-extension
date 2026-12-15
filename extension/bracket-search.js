import { replay } from './analysis.js';
import { decimal, displayValue, numeric, UNIT } from './decimal.js';

const BAR = 300_000;

// Fix the search space before looking at any outcomes. Quarter multiples
// keep decimal inputs such as 0.7% on the same boundaries as manual replay.
function widths(value, fallback) {
  const base = numeric(value) && value > 0 && value < 100 && decimal(value) > 0n
    ? decimal(value) : decimal(fallback);
  const choices = new Map();
  for (const quarters of [4, 2, 6, 1, 8]) {
    const width = base * BigInt(quarters) / 4n;
    const pct = displayValue(width);
    if (width > 0n && width < 100n * UNIT && pct < 100 && !choices.has(pct))
      choices.set(pct, Math.abs(quarters - 4));
  }
  return choices;
}

export function bracketGrid(options, rule) {
  const targets = widths(rule.targetPct ?? options.targetPct, 2);
  const stops = widths(rule.stopPct ?? options.stopPct, 1);
  const pairs = [];
  for (const [targetPct, dt] of targets) {
    for (const [stopPct, ds] of stops) {
      pairs.push({ rule: { exitMode: 'bracket', targetPct, stopPct }, distance: dt + ds });
    }
  }
  // A stable order resolves equal training totals without consulting later
  // prices. Prefer the current rule, then the smallest relative adjustments.
  const rules = pairs.sort((a, b) => a.distance - b.distance).map(pair => pair.rule);
  if (rule.exitMode === 'time') rules.unshift({ exitMode: 'time', targetPct: null, stopPct: null });
  return rules;
}

function compact(row) {
  return { net: decimal(row.cashflows.net), exitTime: row.exitTime, reason: row.exitReason };
}

function summarize(cases, index) {
  const count = cases.length;
  let total = 0n, worst = null, wins = 0, losses = 0, changed = 0;
  const exits = { target: 0, stop: 0, time: 0 };
  for (const { outcomes } of cases) {
    const { net, exitTime, reason } = outcomes[index];
    total += net;
    if (worst === null || net < worst) worst = net;
    if (net > 0n) wins++;
    if (net < 0n) losses++;
    if (exitTime !== outcomes[0].exitTime) changed++;
    exits[reason]++;
  }
  return {
    count, wins, losses, winRate: count ? wins / count : null, ...exits, changed,
    total: count ? displayValue(total) : null,
    mean: count ? displayValue(total / BigInt(count)) : null,
    worst: count ? displayValue(worst) : null,
  };
}

function rank(rules, cases) {
  const totals = rules.map((_, i) => cases.reduce((sum, row) => sum + row.outcomes[i].net, 0n));
  const ranked = rules.map((_, i) => i).sort((i, j) => totals[i] === totals[j] ? i - j : totals[i] > totals[j] ? -1 : 1);
  const best = cases.length ? ranked[0] : null;
  const ties = cases.length ? totals.filter(net => net === totals[best]).length : 0;
  return { ranked, best, ties };
}

// baselineSim, if supplied, is the result of replay(options) already on
// screen. The search is local and independent of the second order size.
export function searchBrackets(options, baselineSim) {
  const { asOf = Date.now() } = options;
  const settings = { ...options, asOf };
  const base = baselineSim ?? replay(settings);
  const rules = bracketGrid(settings, base.exitRule);
  const { holdoutStart } = base.period;
  let cohort = base.cases.map(row => ({
    time: row.time, entryTime: row.entryTime, lastExit: row.exitTime, outcomes: [compact(row)],
  }));
  // Use the ordinary replay engine for every path, including historical
  // costs, next-open fills and unavailable/ambiguous candles. Discard an
  // entry for *all* rows if even one rule cannot resolve it.
  for (const rule of rules.slice(1)) {
    if (!cohort.length) break;
    const sim = replay({ ...settings, ...rule });
    const byEntry = new Map(sim.cases.map(row => [row.entryTime, row]));
    cohort = cohort.filter(item => {
      const row = byEntry.get(item.entryTime);
      if (!row) return false;
      item.lastExit = Math.max(item.lastExit, row.exitTime);
      item.outcomes.push(compact(row));
      return true;
    });
  }

  // A signal just before the boundary can settle on different sides of it
  // under different rules. Keep it in the descriptive total only.
  const training = cohort.filter(row => row.lastExit + BAR <= holdoutStart);
  const holdout = cohort.filter(row => row.time >= holdoutStart);
  const { ranked, best: candidate, ties } = rank(rules, training);
  // Descriptive only. The retrospective winner saw the later trades, so
  // it must never enter the decision to select a rule for validation.
  const { best: retrospective, ties: retrospectiveTies } = rank(rules, cohort);
  const rows = rules.map((rule, i) => ({
    ...rule, all: summarize(cohort, i), training: summarize(training, i), holdout: summarize(holdout, i),
  }));
  const common = cohort.length;
  const unchanged = cohort.every(({ outcomes }) => outcomes.every(row => row.net === outcomes[0].net));
  const status = common < 10 || training.length < 5 || holdout.length < 3 ? 'insufficient'
    : unchanged ? 'unchanged' : candidate === 0 ? 'current' : 'candidate';
  const overlaps = cohort.some((row, i) => i > 0 && row.entryTime < cohort[i - 1].lastExit);
  return {
    rows, current: 0, candidate, ranked, ties, retrospective, retrospectiveTies, status,
    evaluated: base.evaluated, common,
    excluded: base.evaluated - common, crossing: common - training.length - holdout.length,
    overlaps, holdoutStart,
  };
}
