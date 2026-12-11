// A release can certify a route's maximum source age only after measurements
// tied to that exact route. The five real API budgets have not been measured.
// The existing 5 s local observation bound is a second, independent ceiling.
export const guardObservationMs = 5000;
export const guardRoutePolicies = Object.freeze({
  bulk: { route: 'BULK fullAccount / master fills, funding and settlements', ttlMs: null },
  pacifica: { route: 'Pacifica positions, orders / perp fills and funding', ttlMs: null },
  phoenix: { route: 'Phoenix trader state / selected PDA and subaccount receipts', ttlMs: null },
  jupiter: { route: 'Jupiter JLP increase ticket / reconciled PDA trades', ttlMs: null },
  gmtrade: { route: 'GMTrade USDC-USDC increase ticket / owner trade events', ttlMs: null },
});
export const guardPolicyVersion = 'guard-freshness-v1';
const time = n => Number.isSafeInteger(n) && n > 0;

// A latest observed receipt can prove an immutable trigger. Its timestamp
// does not date an empty list, an unlinked current position or an order book.
export function latestReceipt(rows, sourceTime, sourceOrder) {
  let latest = null;
  for (const row of rows) {
    const sourceAt = sourceTime(row);
    if (time(sourceAt) && (!latest || sourceAt > latest.sourceAt))
      latest = { sourceAt, sequence: sourceOrder(row) ?? null };
  }
  return latest;
}

export function calibratedGuardTtl(policy) {
  return Number.isSafeInteger(policy?.ttlMs) && policy.ttlMs > 0 && typeof policy.calibration === 'string' && policy.calibration
    ? policy.ttlMs : null;
}

export function assessGuardFreshness({ policy, ruleRevision, ruleVersion, history, state,
    startedAt, historyStartedAt, historyReceivedAt, stateStartedAt, receivedAt, stateReceivedAt = receivedAt, localUntil, invalidatedAt }) {
  const ttlMs = calibratedGuardTtl(policy);
  const latencyMs = time(startedAt) && time(receivedAt) && receivedAt >= startedAt ? receivedAt - startedAt : null;
  const sources = [history, state];
  let reason = null, validUntil = 0;
  if (ttlMs == null) reason = 'unmeasured_policy';
  else if (latencyMs == null || !time(historyStartedAt) || historyStartedAt > startedAt || !time(historyReceivedAt) ||
      historyReceivedAt < historyStartedAt || historyReceivedAt > receivedAt || !time(stateStartedAt) ||
      stateStartedAt < historyReceivedAt || !time(stateReceivedAt) || stateReceivedAt < stateStartedAt || stateReceivedAt > receivedAt) reason = 'clock_changed';
  else if (sources.some(s => !time(s?.sourceAt) || s.verified !== true)) reason = 'missing_source_clock';
  else if (history.sourceAt > historyReceivedAt || state.sourceAt > stateReceivedAt) reason = 'future_source';
  else if (invalidatedAt != null && sources.some(s => s.sourceAt <= invalidatedAt)) reason = 'awaiting_new_source';
  else {
    const deadline = Math.min(localUntil, historyStartedAt + ttlMs, startedAt + guardObservationMs,
      history.sourceAt + ttlMs, state.sourceAt + ttlMs);
    if (!Number.isSafeInteger(deadline) || receivedAt >= deadline) reason = 'expired';
    else validUntil = deadline;
  }
  return { policyVersion: guardPolicyVersion, route: policy?.route ?? null, ruleRevision: ruleRevision ?? null,
    ruleVersion: ruleVersion ?? null, calibration: policy?.calibration ?? null, ttlMs, history: history ?? null, state: state ?? null,
    historyStartedAt, historyReceivedAt, historyLatencyMs: historyReceivedAt >= historyStartedAt ? historyReceivedAt - historyStartedAt : null,
    stateStartedAt, stateReceivedAt, stateLatencyMs: stateReceivedAt >= stateStartedAt ? stateReceivedAt - stateStartedAt : null,
    startedAt, receivedAt, latencyMs, validUntil, reason };
}
