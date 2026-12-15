import { assistanceSpec, validAssistance } from '../extension/assistance-contract.js';
import { explanationSpec, validExplanation } from '../extension/explanation-contract.js';
import { ApiError } from './market-data.js';

// Standard-tier rates in micro-USD per token. Never select a model from client input.
const tiers = {
  standard: { model: 'gpt-6.1-terra', effort: 'none', timeout: 15000, maxOutput: 400, input: 1, output: 5 },
  detail: { model: 'gpt-6.2-sol', effort: 'low', timeout: 15000, maxOutput: 600, input: 2, output: 10 },
};
export const standardTier = Object.freeze(tiers.standard);
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const choice = values => ({ type: 'string', enum: values });
const choices = (values, min, max) => ({
  type: 'array', items: choice(values), minItems: min, maxItems: Math.min(values.length, max),
});

export function parseUniqueJson(source) {
  const value = JSON.parse(source);
  // JSON.parse silently keeps the last occurrence of a repeated object key.
  // Scan the already validated tokens, including escaped spellings of keys.
  const stack = [];
  let last;
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}:]/gu)) {
    if (token === '{') stack.push(new Set());
    if (token === '}') stack.pop();
    if (token === ':') {
      const key = JSON.parse(last);
      if (stack.at(-1).has(key)) throw Error();
      stack.at(-1).add(key);
    }
    last = token;
  }
  return value;
}

function modelRequest(input, spec, tier) {
  const selecting = input.task === 'strategy_select';
  const properties = selecting
    ? { focus:choice(spec.focus), next:choice(spec.next) }
    : {
        focus: choice(spec.focus),
        evidence: choices(spec.evidence, Math.max(1, spec.required.length), Math.max(4, spec.required.length)),
        caveat: choice(spec.caveat),
        next: spec.detail ? choices(spec.next, 1, 2) : choice(spec.next),
      };
  const schema = {
    type: 'object',
    properties, required: Object.keys(properties),
    additionalProperties: false,
  };
  return JSON.stringify({
    model: tier.model,
    reasoning: { effort: tier.effort },
    store: false,
    max_output_tokens: tier.maxOutput,
    instructions: selecting ? [
      'Choose one historical configuration for an unseen later evaluation, using earlier trades only.',
      'Each option identifies a different simulated combination of direction, entry timing, holding period and exit distances. Choose the matching choose_N and the single most important criterion for that choice.',
      'Rank 1 is best in each metric. Mean ranks after-cost profit per trade. Worst ranks the lowest single outcome, with a smaller loss ranking higher. Win ranks win rate. Count ranks sample size within the listed bands.',
      'Balance higher mean against a less severe worst outcome and more observations. Prefer a well-supported result over an isolated high win rate. Use a criterion where your chosen option ranks first.',
      'No later data is available. A nonpositive mean identifies no profit. This is a historical test, never a trade recommendation.',
    ].join(' ') : [
      'Plan a factual explanation for the selected comparison. Use only the provided classifications.',
      'Choose the most informative focus, rank distinct evidence by relevance, and preserve counterexamples.',
      'Choose a caveat and a matching local follow-up. Never infer motives, causes, or recommend a trade.',
      ...(input.task === 'bracket_compare' ? [
        'A fixed grid of take-profit and stop-loss distances was replayed at the same entries after costs.',
        'Selection used earlier mean net P&L only. training_net is its sign for the selection. selection_current includes ties. selection_unchanged means all matched outcomes were identical.',
        'The alternative is the training winner or, when current settings won, the training runner-up. later_net and current_net are their respective later signs (alternative vs current). All deltas compare the alternative to current on later entries. timing counts changed exit times.',
        'Prioritize a reversal of the early advantage (compare_periods), a worse downside despite a higher mean (compare_worst), or win counts masking losses (compare_wins). Otherwise use compare_exits to explain changed or identical exit timing. Target and stop triggers need not be winning and losing fills.',
        'Use open_exits for exit timing or triggers, open_periods for other comparisons. Do not select settings from later results.',
      ] : []),
      ...(spec.focus.includes('size_small') ? [
        'For a size scenario, compare only the listed options. Use the binding constraint and the budget buffer after a stop at the upper size. Preserve budget when the buffer is tight. Waiting or deferring is allowed.',
      ] : []),
      'Do not repeat IDs in an array. The evidence array MUST include every one of these IDs:',
      JSON.stringify(spec.required),
    ].join(' '),
    input: JSON.stringify(input),
    text: { format: { type: 'json_schema', name: 'explanation', strict: true, schema } },
  });
}

function readExplanation(payload, input, validate) {
  const invalid = new ApiError(503, 'invalid_explanation');
  if (payload?.status !== 'completed' || payload.error || payload.incomplete_details || !Array.isArray(payload.output))
    throw invalid;
  const messages = payload.output.filter(item => item?.type !== 'reasoning');
  const message = messages[0];
  if (messages.length !== 1 || message?.type !== 'message' || message.role !== 'assistant' ||
      message.status !== 'completed' || !Array.isArray(message.content) || message.content.length !== 1 ||
      message.content[0]?.type !== 'output_text' || typeof message.content[0].text !== 'string') throw invalid;
  try {
    const value = parseUniqueJson(message.content[0].text);
    if (input.task === 'strategy_select') {
      // The model picks the option and the reason only. Supply immutable
      // training evidence here and validate the full client contract below.
      if (!value || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'focus') ||
          !Object.hasOwn(value, 'next')) throw invalid;
      const spec = explanationSpec(input);
      value.evidence = spec.required;
      value.caveat = spec.caveat[0];
    }
    if (validate(input, value)) return value;
  } catch { /* Reject malformed output without exposing it. */ }
  throw invalid;
}

function prepare(input, spec, validate) {
  const name = spec.detail ? 'detail' : 'standard';
  const tier = tiers[name];
  return { name, tier, body: modelRequest(input, spec, tier), input, validate };
}

// Only the closed comparison vocabulary is public. Assistance and the
// authenticated API keep their feature checks and quota reservations.
export function publicComparison(config, input, signal) {
  const spec = explanationSpec(input);
  if (!spec) throw new ApiError(400, 'invalid_request');
  const plan = prepare(input, spec, validExplanation);
  const abort = AbortSignal.any([signal, AbortSignal.timeout(plan.tier.timeout)]);
  return requestCompletion(config, plan, abort, () => {});
}

export async function explain(config, usage, session, requestId, input, signal, assistance = false) {
  if (typeof requestId !== 'string' || !uuid.test(requestId)) throw new ApiError(400, 'invalid_request');
  const spec = assistance ? assistanceSpec(input) : explanationSpec(input);
  if (!spec) throw new ApiError(400, 'invalid_request');
  if (assistance && !(config.assistanceFeatures ?? '').split(',').map(value=>value.trim()).includes(input.task))
    throw new ApiError(403,'feature_disabled');
  const plan = prepare(input, spec, assistance ? validAssistance : validExplanation);
  const { name, tier, body } = plan;
  // A byte per input token is conservative for the bounded ASCII schema and
  // request. Include additional framing allowance and the full output cap.
  const ceiling = (new TextEncoder().encode(body).length + 1024) * tier.input + tier.maxOutput * tier.output;
  const timeout = AbortSignal.timeout(tier.timeout);
  const abort = AbortSignal.any([signal, timeout, session.controller.signal]);
  abort.throwIfAborted();
  const settle = usage.reserve(session.user, requestId, name, ceiling);
  return requestCompletion(config, plan, abort, settle);
}

// Metered callers reserve their own quotas before invoking this transport.
// A missing usage record keeps the full reservation.
export async function requestCompletion(config, { body, tier, input, validate }, abort, settle) {
  let actual;
  try {
    abort.throwIfAborted();
    const response = await config.fetcher('https://api.openai.com/v1/responses', {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.modelKey },
      signal: abort,
      body,
    });
    if (response.status === 429) throw new ApiError(429, 'rate_limited');
    if (!response.ok) throw new ApiError(503, 'source_unavailable');
    // Reject contradictory completion or usage fields before trusting either.
    const source = await response.text();
    let payload;
    try { payload = parseUniqueJson(source); }
    catch { throw new ApiError(503, 'invalid_explanation'); }
    const { input_tokens: sent, output_tokens: received } = payload?.usage ?? {};
    if (Number.isSafeInteger(sent) && sent >= 0 && Number.isSafeInteger(received) && received >= 0)
      actual = sent * tier.input + received * tier.output;
    abort.throwIfAborted();
    return readExplanation(payload, input, validate);
  } finally {
    settle(actual);
  }
}
