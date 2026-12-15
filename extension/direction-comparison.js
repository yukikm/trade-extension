// A direction comparison always uses the same signal and fixed exit horizon.
// Keep exact USD flows until the final means, including the worst 10% of cases.
import { priceIndex, replay } from './analysis.js';
import { hasSpotRegime, spotFeatures } from './spot-regime.js';
import { decimal, textAmount } from './decimal.js';

const BAR = 300_000;
const mean = rows => rows.length ? textAmount(rows.reduce((n,v) => n + v, 0n) / BigInt(rows.length)) : null;
function stats(rows, side) {
  const values = rows.map(row => row[side]).sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
  return { mean:mean(values), worstDecileMean:mean(values.slice(0, Math.ceil(values.length / 10))) };
}
function summary(rows) {
  return { count:rows.length, long:stats(rows, 'long'), short:stats(rows, 'short'),
    gap:mean(rows.map(r => r.long - r.short)) };
}
function classify(total, periods, missing) {
  if (missing) return { verdict:'uncertain', reason:'missing' };
  if (!periods.length || periods.some(p => p.count < 2)) return { verdict:'uncertain', reason:'insufficient' };
  if (decimal(total.long.mean) < 0n && decimal(total.short.mean) < 0n)
    return { verdict:'wait', reason:'bothNegative' };
  const gaps = periods.map(p => decimal(p.gap));
  if (!decimal(total.gap)) return { verdict:'uncertain', reason:'tie' };
  if (gaps.some(g => g < 0n) && gaps.some(g => g > 0n)) return { verdict:'uncertain', reason:'reversal' };
  if (gaps.some(g => !g)) return { verdict:'uncertain', reason:'periodTie' };
  const verdict = decimal(total.gap) > 0n ? 'long' : 'short';
  if (decimal(total[verdict].mean) === 0n) return { verdict:'uncertain', reason:'breakEven' };
  return { verdict, reason:'consistent' };
}

function pair(options, frozenReference) {
  const run = side => {
    const config = {...options, side, frozenReference};
    // A side-specific cost override can never change the selected population.
    for (const key of ['carryBpsPerHour','feeBps','slippageBps','costSchedule']) {
      const value = options.directionCosts?.[side]?.[key];
      if (value != null) config[key] = value;
    }
    return replay(config);
  };
  const left = run('long'), right = run('short');
  const other = new Map(right.cases.map(row => [row.time, row]));
  const rows = [];
  for (const row of left.cases) {
    const match = other.get(row.time);
    if (!match || row.entryTime !== match.entryTime || row.exitTime !== match.exitTime ||
        row.entryPrice !== match.entryPrice || row.exitPrice !== match.exitPrice) continue;
    rows.push({time:row.time, knownAt:row.exitTime + BAR,
      long:decimal(row.cashflows.net), short:decimal(match.cashflows.net)});
  }
  return { left, right, rows };
}

// Use only decisions whose entire outcome window closed by the training
// cutoff. A missing outcome in the future cannot retroactively veto a forecast.
function evaluate(data, start, split, middle, horizon, interval) {
  const {left, right, rows} = data;
  const train = rows.filter(r => r.time >= start && r.knownAt <= split);
  const test = rows.filter(r => r.time >= split);
  const early = train.filter(r => r.time < middle);
  const late = train.filter(r => r.time >= middle);
  const completeBy = split - horizon;
  const slots = Math.max(0, Math.floor((completeBy - start) / interval) + 1);
  const missing = [left, right].some(sim =>
    sim.decisions.filter(d => d.time >= start && d.time <= completeBy && ['evaluated', 'noSignal'].includes(d.outcome)).length !== slots);
  const total = summary(train);
  const baseline = !total.count || !decimal(total.gap) ? 'uncertain' : decimal(total.gap) > 0n ? 'long' : 'short';
  const forecast = classify(total, [summary(early),summary(late)], missing).verdict;
  const result = summary(test);
  // One fixed forecast is applied to every eligible held-out case. A decision
  // not to trade has no realized trade mean, never a fabricated zero return.
  return { count:test.length, baseline, forecast,
    disagreementRate:test.length ? Number(baseline !== forecast) : null,
    abstentionRate:test.length ? Number(!result[forecast]) : null,
    baselineMean:result[baseline]?.mean ?? null, forecastMean:result[forecast]?.mean ?? null };
}

export function compareDirections(options = {}) {
  const { asOf = Date.now(), side = 'long', signalSide = side, notional = 1000, holdMinutes = 15 } = options;
  const context = { asOf, signalSide, notional, holdMinutes };
  const empty = reason => ({ ...context, ...summary([]), periods:[], missing:0, verdict:'uncertain', reason,
    evaluation:{ count:0, baseline:'uncertain', forecast:'uncertain', disagreementRate:null, abstentionRate:null,
      baselineMean:null, forecastMean:null } });
  // This comparison uses spot observations to define the split and gaps.
  // A clock-only benchmark cannot be treated as a spot threshold signal.
  if (!['threshold','similar'].includes(options.signalMode ?? 'threshold') ||
      (options.exitMode ?? 'time') !== 'time' || !['long','short'].includes(signalSide))
    return empty('unsupported');
  const historical = ['long','short'].map(k => options.directionCosts?.[k]?.costSchedule ?? options.costSchedule);
  if (historical.some(Boolean) && !historical.every((s,i) => s?.side === ['long','short'][i])) return empty('missing');
  const input = {...options, ...context};
  const data = pair(input);
  const {left} = data;
  // The end of the experiment is a clock boundary. Using the last received
  // candle (or requiring a live reference) lets a holdout gap move the split.
  const similar = options.signalMode === 'similar';
  const interval = similar ? BAR : 12 * BAR;
  const offset = similar ? 0 : 4 * BAR;
  // A backfill received during evaluation cannot move training backwards.
  // Check each version at its own availability boundary, so that a later
  // revision also cannot displace an earlier, already available observation.
  const index = priceIndex(input.spot,asOf);
  const lookback = (similar ? 13 : 4) * BAR;
  let earliest = Infinity;
  for (const bar of input.spot ?? []) {
    if (!Number.isSafeInteger(bar?.time) || bar.time < 0 || bar.time % BAR) continue;
    const available = bar.availableAt ?? bar.time + BAR;
    if (!Number.isSafeInteger(available) || available < 0 || available > asOf) continue;
    const at = Math.max(bar.time + lookback, available);
    if (at < earliest && index.get(bar.time, Math.max(bar.time + BAR, available))) earliest = at;
  }
  const start = Math.ceil((earliest - offset) / interval) * interval + offset;
  const end = similar ? Math.floor(asOf / BAR) * BAR - BAR : asOf;
  const slots = Math.floor((end - start) / interval) + 1;
  if (slots < 1) return empty('insufficient');
  const split = start + Math.floor(slots * 7 / 10) * interval;
  const middle = start + Math.floor((split - start) / (2 * interval)) * interval;
  const rows = data.rows.filter(r => r.time >= start);
  const bounds = [start, middle, split, asOf];
  const periods = bounds.slice(0,3).map((from,i) => ({start:from, end:bounds[i+1],
    ...summary(rows.filter(r => r.time >= from && r.time < bounds[i+1]))}));
  // Non-matches and still-open horizons are shared by both directions.
  // Every other in-window slot must contribute a verified pair or a gap.
  const excluded = left.decisions.filter(d => d.time >= start &&
    (d.outcome === 'noSignal' || d.outcome === 'pending')).length;
  const missing = slots - excluded - rows.length;
  const total = summary(rows);
  // Similar replay normally references the most recent bar. The held-out
  // experiment must instead keep the regime known before the holdout began.
  const ref = similar && spotFeatures(priceIndex(input.spot,split), split - BAR, split);
  const experiment = !similar ? data : hasSpotRegime(ref) ? pair(input, ref) : null;
  const evaluation = experiment ? evaluate(experiment, start, split, middle, holdMinutes * 60_000 + 2 * BAR, interval)
    : empty('insufficient').evaluation;
  return { ...context, ...total, periods, missing, evaluation, ...classify(total, periods, missing) };
}
