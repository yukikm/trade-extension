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
const directionFacts = ['direction_long','direction_short','direction_uncertain','direction_wait'];
const states = ['positive','zero','negative'];
const countSlots = new Set(['holdout_count','closed_count','counterexamples','sample_count','eligible_count']);

// Mixed features declare the source of each classification. The chat sample
// count is the size of the selected public comparison, not a journal row count.
export function assistanceFieldScope(feature, slot) {
  if (feature==='size') return slot==='budget_remaining' ? 'personal' : 'public';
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
  const {slots,scope} = assistanceFeatures[feature];
  const facts = [];
  for (const key of slots) {
    const value = local?.[key];
    if (countSlots.has(key) && (!/^\d{1,30}$/.test(String(value)) ||
        (typeof value==='number' && !Number.isSafeInteger(value)))) return null;
    const sign = classify(value);
    if (!sign) return null;
    facts.push(key+'_'+sign);
  }
  if (feature === 'direction' && local.verdict !== undefined) {
    if (!directionFacts.includes('direction_' + local.verdict)) return null;
    facts.push('direction_' + local.verdict);
  }
  return {version:3,task:feature,locale,scope,facts};
}

export function assistanceSpec(input) {
  if (!exact(input,['version','task','locale','scope','facts']) || input.version !== 3 ||
      !Object.hasOwn(assistanceFeatures,input.task) || !['en','ja'].includes(input.locale)) return null;
  const feature = assistanceFeatures[input.task];
  const direction = input.task === 'direction' && Array.isArray(input.facts) && input.facts.length === 4;
  if (direction && !directionFacts.includes(input.facts[3])) return null;
  if (input.scope !== feature.scope || !Array.isArray(input.facts) || input.facts.length !== feature.slots.length + Number(direction) ||
      !feature.slots.every((slot,i)=>states.some(state=>(state!=='negative' || !countSlots.has(slot)) && input.facts[i]===slot+'_'+state))) return null;
  const focus = direction ? [input.facts[3] + '_evidence', input.facts[3] + '_counterpoint'] : feature.focus;
  return {focus,evidence:[...input.facts],required:[...input.facts],next:['view_local_evidence'],
    caveat:[feature.caveat],detail:false};
}
export function validAssistance(input, output) {
  const spec = assistanceSpec(input);
  return Boolean(spec && exact(output,['focus','evidence','caveat','next']) && spec.focus.includes(output.focus) &&
    output.next === spec.next[0] && output.caveat === spec.caveat[0] && Array.isArray(output.evidence) &&
    output.evidence.length === spec.required.length && spec.required.every(id=>output.evidence.includes(id)));
}
