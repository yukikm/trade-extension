// This is the complete wire vocabulary. Each slot accepts exactly one fact.
// Canonical order prevents contradictory facts, duplicates and free-form data.
const signs = prefix => ['negative', 'positive', 'flat'].map(sign => prefix + '_' + sign);
const bands = prefix => [prefix + '_10_29', prefix + '_30_plus'];
const directions = prefix => ['up', 'down', 'flat'].map(sign => prefix + '_' + sign);
const sizes = prefix => ['larger', 'smaller', 'similar'].map(size => prefix + '_' + size);
const changes = prefix => ['more', 'fewer', 'same'].map(change => prefix + '_' + change);
const differences = prefix => ['higher', 'lower', 'same'].map(change => prefix + '_' + change);
const component = '(size|entry|exit|cost|residual)';
const largest = new RegExp('^' + component + '_largest_(positive|negative)$');
const second = new RegExp('^' + component + '_(positive|negative)$');
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const matches = (facts, ...slots) => facts.length === slots.length &&
  slots.every((values, i) => values.includes(facts[i]));

// Each early-period finalist is identified only by its position. Equal
// metrics share a rank. E.g. two first places leave third place next.
function strategySpec(facts) {
  if (facts.length % 3) return null;
  const options = [];
  for (let i = 0; i < facts.length; i += 3) {
    const mean = /^option_([1-4])_mean_(positive|flat|negative)_rank_([1-4])$/.exec(facts[i]);
    const quality = /^option_([1-4])_win_rank_([1-4])_worst_rank_([1-4])$/.exec(facts[i + 1]);
    const sample = /^option_([1-4])_count_(5_9|10_29|30_plus)_rank_([1-4])$/.exec(facts[i + 2]);
    if (![mean, quality, sample].every(field => Number(field?.[1]) === options.length + 1)) return null;
    options.push({
      sign:mean[2], mean:Number(mean[3]), win:Number(quality[2]), worst:Number(quality[3]),
      band:['5_9', '10_29', '30_plus'].indexOf(sample[2]), count:Number(sample[3]),
    });
  }
  if (options[0].mean !== 1) return null;
  for (const option of options) {
    if (option.sign !== options[0].sign || (option.sign === 'flat' && option.mean !== 1)) return null;
    for (const key of ['mean','win','worst','count']) {
      if (option[key] !== 1 + options.filter(other => other[key] < option[key]).length) return null;
    }
    if (options.some(other => other.band > option.band && other.count >= option.count)) return null;
  }
  const required = facts.filter((_, i) => i % 3 === 0);
  return {
    focus:options.map((_, i) => 'choose_' + (i + 1)), required, evidence:required,
    next:['prioritize_mean', 'prioritize_win_rate', 'prioritize_downside', 'prioritize_coverage'],
    caveat:['training_only'], detail:false,
  };
}

export function explanationSpec(input) {
  if (!exact(input, ['version', 'task', 'locale', 'scope', 'basis', 'facts', 'limits']) ||
      input.version !== 2 || !['ja', 'en'].includes(input.locale)) return null;
  const { task, scope, basis, facts, limits } = input;
  if (!Array.isArray(facts) || !facts.length || facts.length > 12 || !Array.isArray(limits) ||
      limits.length !== 1 || ![...facts, ...limits].every(x => typeof x === 'string' && x.length < 40) ||
      new Set(facts).size !== facts.length) return null;
  const [limit] = limits;
  const spec = (focus, required, next, detail = false) => ({
    focus, required, evidence: [...facts], caveat: [limit], next, detail,
  });
  if (task === 'strategy_select' && scope === 'public' && basis === 'early_period' && limit === 'training_only')
    return strategySpec(facts);
  if (task === 'bracket_compare' && scope === 'public' && basis === 'matched_entries' &&
      ['held_out', 'overlapping_periods'].includes(limit) &&
      matches(facts, ['selection_candidate', 'selection_current', 'selection_unchanged'],
        signs('training_net'), signs('later_net'), signs('current_net'), differences('later_mean'),
        changes('later_wins'), differences('later_worst'), ['timing_none', 'timing_some', 'timing_all'],
        changes('target'), changes('stop'), changes('time'), ['later_3_9', ...bands('later')])) {
    // All holdout deltas compare the same alternative against the user's settings.
    const [selection, , alternative, current, mean, wins, worst, timing] = facts;
    const sign = fact => fact.endsWith('_positive') ? 1 : fact.endsWith('_negative') ? -1 : 0;
    const direction = sign(alternative) - sign(current);
    if ((direction || !sign(current)) &&
        mean !== (direction > 0 ? 'later_mean_higher' : direction < 0 ? 'later_mean_lower' : 'later_mean_same')) return null;
    const equal = mean === 'later_mean_same' && wins === 'later_wins_same' && worst === 'later_worst_same';
    if (!equal && (timing === 'timing_none' || selection === 'selection_unchanged')) return null;
    // Every shared trade exits exactly once. More triggers of one kind
    // must be offset by fewer of another kind.
    const exits = facts.slice(8, 11);
    if (exits.some(x => x.endsWith('_more')) !== exits.some(x => x.endsWith('_fewer'))) return null;
    const focus = ['compare_periods', 'compare_exits'];
    if (wins !== 'later_wins_same' || mean !== 'later_mean_same') focus.push('compare_wins');
    if (worst !== 'later_worst_same') focus.push('compare_worst');
    return spec(focus, [alternative, current], ['open_periods', 'open_exits']);
  }
  if (task === 'size_compare' && scope === 'public' && basis === 'common_sample' &&
      ['hypothetical', 'overlapping_periods'].includes(limit) &&
      matches(facts, ['common_sample'], signs('larger_mean'), signs('smaller_mean'),
        ['rate_equal', 'rate_differs'], ['costs_included', 'costs_partial'])) {
    // Positive notionals preserve the sign, even for rates below display precision.
    const larger = facts[1].slice('larger_mean_'.length);
    const smaller = facts[2].slice('smaller_mean_'.length);
    if (facts[3] === 'rate_equal' ? larger !== smaller : larger === 'flat' && smaller === 'flat') return null;
    return spec(['compare_means', 'compare_rates'], facts.slice(1, 4), ['open_costs', 'open_sample']);
  }
  if (task === 'market_context' && scope === 'public' && basis === 'closed_candle' && limit === 'one_candle' &&
      matches(facts, directions('spot'), directions('perp'), ['volume_above', 'volume_below', 'volume_equal'])) {
    return spec(['compare_returns', 'compare_volume'], facts, ['open_returns', 'open_volume']);
  }
  if (task === 'history_compare' && scope === 'mixed' && basis === 'similar_setups' &&
      limit === 'different_populations' && matches(facts, signs('actual'), signs('simulated'),
        bands('actual'), ['variable_size'], ['fixed_size'], ['same_cost_scope', 'different_cost_scope'])) {
    return spec(['compare_results', 'compare_basis'], facts.slice(0, 2), ['open_trades', 'open_sample']);
  }
  if (scope !== 'personal') return null;
  if (task === 'plan_gap' && ['take_profit', 'stop_loss'].includes(basis) &&
      limit === 'single_closed_position' && facts.length === 4) {
    const [net, primary, secondary, rest] = facts;
    const a = largest.exec(primary), b = second.exec(secondary);
    if (!a || !b || a[1] === b[1] || !['net_below_plan', 'net_above_plan'].includes(net) ||
        !['other_effects_zero', 'other_effects_present', 'offsetting_effects'].includes(rest)) return null;
    const below = net === 'net_below_plan';
    if (rest !== 'offsetting_effects' && (a[2] !== b[2] || below !== (a[2] === 'negative'))) return null;
    return spec([below ? 'explain_shortfall' : 'explain_excess', 'compare_effects'], facts,
      ['open_' + a[1] + '_and_' + b[1]]);
  }
  if (task === 'pause_replay' && basis === 'fixed_history' && limit === 'later_trades_fixed' &&
      matches(facts, bands('skipped'), ['losses_avoided'], ['profits_missed'],
        ['net_better', 'net_worse', 'net_flat'], ['settlement_basis', 'cash_basis'])) {
    return spec(['compare_skipped', 'compare_net'], facts.slice(1, 4), ['open_profits', 'open_losses']);
  }
  if (task === 'history_compare' && basis === 'loss_streak' &&
      limit === (facts[3] === 'period_reversal' ? 'periods_disagree' : 'observed_only') &&
      matches(facts, bands('after'), bands('control'), sizes('loss'),
        ['period_reversal', 'period_consistent', 'period_unknown'], sizes('median'),
        ...(facts.length === 6 ? [['comparable_size']] : []))) {
    const focus = ['compare_losses', 'compare_median'], next = ['open_median'];
    if (facts[3] !== 'period_unknown') {
      focus.push('compare_periods');
      next.push('open_periods');
    }
    if (facts.includes('comparable_size')) next.push('open_size_band');
    return spec(focus, facts.slice(2, 5), next, true);
  }
  return null;
}

function subset(values, allowed, max) {
  return Array.isArray(values) && values.length > 0 && values.length <= max &&
    new Set(values).size === values.length && values.every(value => allowed.includes(value));
}

export function validExplanation(input, output) {
  const spec = explanationSpec(input);
  return Boolean(spec && exact(output, ['focus', 'evidence', 'caveat', 'next']) &&
    spec.focus.includes(output.focus) && spec.caveat.includes(output.caveat) &&
    subset(output.evidence, spec.evidence, 4) && spec.required.every(id => output.evidence.includes(id)) &&
    (spec.detail ? subset(output.next, spec.next, 2) : spec.next.includes(output.next)));
}

export function exampleRequests() {
  const example = (task, scope, basis, facts, limit) =>
    ({ version: 2, task, locale: 'ja', scope, basis, facts, limits: [limit] });
  return [
    example('size_compare', 'public', 'common_sample', ['common_sample', 'larger_mean_negative',
      'smaller_mean_negative', 'rate_equal', 'costs_included'], 'overlapping_periods'),
    example('plan_gap', 'personal', 'take_profit', ['net_below_plan', 'exit_largest_negative',
      'cost_negative', 'other_effects_zero'], 'single_closed_position'),
    example('market_context', 'public', 'closed_candle', ['spot_up', 'perp_down', 'volume_above'], 'one_candle'),
    example('history_compare', 'mixed', 'similar_setups', ['actual_positive', 'simulated_negative',
      'actual_10_29', 'variable_size', 'fixed_size', 'different_cost_scope'], 'different_populations'),
    example('pause_replay', 'personal', 'fixed_history', ['skipped_10_29', 'losses_avoided',
      'profits_missed', 'net_worse', 'cash_basis'], 'later_trades_fixed'),
    example('history_compare', 'personal', 'loss_streak', ['after_10_29', 'control_30_plus',
      'loss_larger', 'period_reversal', 'median_similar', 'comparable_size'], 'periods_disagree'),
  ];
}
