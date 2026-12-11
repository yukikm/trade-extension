// Only these locally computed comparisons can leave the extension. Each slot
// can encode one classification. Provider output never contains amounts or actions.
import { decimal, numeric } from './decimal.js';

export const assistanceFeatures = Object.freeze({
  direction:{scope:'public', slots:['long_net','short_net','holdout_count'], focus:['compare_sides','consider_waiting'], caveat:'conditional_sample'},
  size:{scope:'mixed', slots:['budget_remaining','candidate_net','candidate_loss'], focus:['compare_candidate','consider_waiting'], caveat:'user_budget'},
  behavior:{scope:'personal', slots:['waiting_delta','size_delta','closed_count'], focus:['compare_behavior','ask_user'], caveat:'motivation_unknown'},
  news:{scope:'public', slots:['publication_lead','price_change','counterexamples'], focus:['compare_timing','consider_counterexamples'], caveat:'association_only'},
  chat:{scope:'mixed', slots:['plan_delta','history_net','sample_count'], focus:['compare_plan','compare_history'], caveat:'selected_evidence_only'},
  pause:{scope:'personal', slots:['daily_remaining','waiting_remaining','eligible_count'], focus:['review_rule','ask_user'], caveat:'user_rule_only'},
});

export const assistancePermission = feature => 'perp-atlas/assistance/v1/' + feature;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(k=>Object.hasOwn(value,k));
// The conclusion and reason are a single classification. Accept pre-reason
// clients, but never let a supplied reason change the allowed conclusion.
const directionReasons = {
  long:['consistent'], short:['consistent'], wait:['bothNegative'],
  uncertain:['missing','insufficient','tie','reversal','periodTie','breakEven','unsupported'],
};
const directionFacts = new Map();
for (const [verdict,reasons] of Object.entries(directionReasons)) {
  const prefix='direction_'+verdict;
  directionFacts.set(prefix,prefix);
  for (const reason of reasons) directionFacts.set(prefix+'_'+reason,prefix);
}
const sizeLimits = ['limit_budget','limit_liquidity'];
const sizeBuffers = ['upper_buffer_none','upper_buffer_below_10pct','upper_buffer_at_least_10pct'];
const sizeSlots = ['budget_remaining','fee_input','small_loss'];
export function assistanceSlots(input) {
  return input.task === 'size' && input.facts.length === 6 ? sizeSlots : assistanceFeatures[input.task].slots;
}
const states = ['positive','zero','negative'];
const countSlots = new Set(['holdout_count','closed_count','counterexamples','sample_count','eligible_count']);

// Mixed features declare the source of each classification. The chat sample
// count is the size of the selected public comparison, not a journal row count.
export function assistanceFieldScope(feature, slot) {
  if (feature==='size') return ['budget_remaining','small_loss','size_choices','size_limit','upper_buffer'].includes(slot) ? 'personal' : 'public';
  if (feature==='chat') return slot==='sample_count' ? 'public' : 'personal';
  return assistanceFeatures[feature].scope;
}
function classify(value) {
  if (!numeric(value) || !/^-?\d{1,30}(?:\.\d{1,30})?$/.test(String(value))) return null;
  const n = decimal(value);
  return n < 0n ? 'negative' : n > 0n ? 'positive' : 'zero';
}

export function assistanceInput(feature, local, locale) {
  if (!Object.hasOwn(assistanceFeatures,feature) || !['en','ja'].includes(locale)) return null;
  const {scope} = assistanceFeatures[feature];
  const candidates = feature === 'size' && local?.candidateCount !== undefined;
  const slots = candidates ? sizeSlots : assistanceFeatures[feature].slots;
  const facts = [];
  for (const key of slots) {
    const value = local?.[key];
    if (countSlots.has(key) && (!/^\d{1,30}$/.test(String(value)) ||
        (typeof value==='number' && !Number.isSafeInteger(value)))) return null;
    const sign = classify(value);
    if (!sign) return null;
    facts.push(key+'_'+sign);
  }
  if (feature==='direction' && (local.verdict!==undefined || local.reason!==undefined)) {
    const {verdict,reason}=local;
    if (typeof verdict!=='string' || !Object.hasOwn(directionReasons,verdict) ||
        (reason!==undefined && !directionReasons[verdict].includes(reason))) return null;
    facts.push('direction_'+verdict+(reason===undefined ? '' : '_'+reason));
  }
  if (candidates) {
    if (![1,2].includes(local.candidateCount) || typeof local.limitReason !== 'string' ||
        typeof local.upperBuffer !== 'string' || !sizeLimits.includes('limit_'+local.limitReason) ||
        !sizeBuffers.includes('upper_buffer_'+local.upperBuffer)) return null;
    facts.push(local.candidateCount === 2 ? 'size_small_large' : 'size_small_only',
      'limit_'+local.limitReason,'upper_buffer_'+local.upperBuffer);
  }
  return {version:3,task:feature,locale,scope,facts};
}

export function assistanceSpec(input) {
  if (!exact(input,['version','task','locale','scope','facts']) || input.version !== 3 ||
      !Object.hasOwn(assistanceFeatures,input.task) || !['en','ja'].includes(input.locale)) return null;
  const feature = assistanceFeatures[input.task];
  if (input.task === 'size' && Array.isArray(input.facts) && input.facts.length === 6) {
    const [budget, fee, loss, options, limit, buffer] = input.facts;
    if (input.scope !== 'mixed' || budget !== 'budget_remaining_positive' ||
        !['fee_input_zero','fee_input_positive'].includes(fee) || loss !== 'small_loss_positive' ||
        !['size_small_only','size_small_large'].includes(options) ||
        !sizeLimits.includes(limit) || !sizeBuffers.includes(buffer)) return null;
    return {focus:['size_small',...(options==='size_small_large'?['size_large']:[]),'size_wait','size_pending'],
      required:[...input.facts],evidence:[...input.facts],next:['view_local_evidence'],caveat:['user_budget'],detail:false};
  }
  const direction = input.task === 'direction' && Array.isArray(input.facts) && input.facts.length === 4;
  const conclusion = direction && directionFacts.get(input.facts[3]);
  if (direction && !conclusion) return null;
  if (input.scope !== feature.scope || !Array.isArray(input.facts) || input.facts.length !== feature.slots.length + Number(direction) ||
      !feature.slots.every((slot,i)=>states.some(state=>(state!=='negative' || !countSlots.has(slot)) && input.facts[i]===slot+'_'+state))) return null;
  const focus = direction ? [conclusion + '_evidence', conclusion + '_counterpoint'] : feature.focus;
  return {focus,evidence:[...input.facts],required:[...input.facts],next:['view_local_evidence'],
    caveat:[feature.caveat],detail:false};
}
export function validAssistance(input, output) {
  const spec = assistanceSpec(input);
  return Boolean(spec && exact(output,['focus','evidence','caveat','next']) && spec.focus.includes(output.focus) &&
    output.next === spec.next[0] && output.caveat === spec.caveat[0] && Array.isArray(output.evidence) &&
    output.evidence.length === spec.required.length && spec.required.every(id=>output.evidence.includes(id)));
}
