// A finalized Store transaction only identifies its UTC second. A click in
// that second cannot prove an order, but it can still make another link ambiguous.
export function gmSubmissionConflict(plan, plans, receipt = plan.gmSubmission) {
  if (plan.venue !== 'gmtrade' || !receipt) return false;
  return plans.some(other => other.id !== plan.id && other.venue === 'gmtrade' && (
    other.gmSubmission?.submit === receipt.submit || other.gmSubmission?.order === receipt.order ||
    (other.account === plan.account && (other.entryReference === receipt.order ||
      (!other.entryReference && !other.gmSubmission && other.capture?.purpose === 'open-or-increase' &&
       other.symbol === plan.symbol && other.side === plan.side &&
       other.time <= receipt.time + 999 && receipt.time - other.time <= 15 * 60_000)))));
}
