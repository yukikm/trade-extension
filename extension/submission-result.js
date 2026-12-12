// A new ticket notification is a lookup key, never evidence of a fill.
// Resolve it against the exchange or a finalized transaction before writing.
import {pacificaOrderStatus} from './account.js';
import {phoenixOrderHistory} from './phoenix-order-history.js';
import {receiptTerms,watchableIntent} from './order-intent.js';
import {jupiterOrderReceipt,jupiterPlanHold,jupiterSignature,publicJupiterRpc} from './jupiter-receipt.js';
import {gmSubmission,publicGmRpc} from './gmtrade-submission.js';

export function watchablePlan(p) {
  const terms = receiptTerms(p);
  return !!terms && !p.capture && !p.entryReference && !p.gmSubmission && !p.jupiterReceipt &&
    !p.pacificaOrderRevision && !p.phoenixOrderRevision && !p.jupiterReceiptRevision && !p.gmSubmissionRevision &&
    watchableIntent(p.venue,terms,p.inputUnit);
}

// The plan may have a five-second snapshot lifetime. Check that at activation,
// then allow the exchange to index the response without renewing the snapshot.
export async function verifyResult(plan,{value,activatedAt,seenAt},options={}) {
  if (!watchablePlan(plan) || typeof value !== 'string' || !Number.isSafeInteger(activatedAt) ||
      !Number.isSafeInteger(seenAt) || activatedAt < plan.time || activatedAt >= plan.validUntil ||
      seenAt < activatedAt || seenAt > Date.now() || seenAt-plan.time >= 120000) return null;
  const deadline=AbortSignal.timeout(18000);
  const signal=options.signal ? AbortSignal.any([deadline,options.signal]) : deadline;
  if (signal.aborted) return null;
  // Recheck consent at the transport boundary. Even an uncooperative reader
  // returning after an abort must not start another page or transaction read.
  let denied=false;
  const checked=read=>async(...args)=>{
    signal.throwIfAborted();
    if (options.permitted && !await options.permitted()) {
      denied=true;
      throw Error('permission revoked');
    }
    signal.throwIfAborted();
    return read(...args);
  };
  const fetcher=checked(options.fetcher??fetch);
  const call=options.rpc??(plan.venue==='gmtrade'?publicGmRpc:publicJupiterRpc);
  const rpc=checked((method,params)=>call(method,params,signal));
  try {
    const result=await lookup(plan,value,activatedAt,seenAt,fetcher,rpc,signal);
    return signal.aborted || denied ? null : result;
  } catch (error) {
    if (signal.aborted || denied) return null;
    throw error;
  }
}

async function lookup(plan,value,activatedAt,seenAt,fetcher,rpc,signal) {
  let proof, id, at;
  if (plan.venue==='pacifica') {
    if (!/^[1-9]\d{0,19}$/.test(value)) return null;
    id=value;
    proof=await pacificaOrderStatus({...plan,entryReference:id},fetcher,signal);
    at=proof.createdAt;
  } else if (plan.venue==='phoenix') {
    // A taker signature identifies a placement only via its instruction.
    const signature=jupiterSignature(value);
    if (!signature && !/^order:\d{1,16}(?:\/\d{1,10}){3}$/.test(value)) return null;
    proof=await phoenixOrderHistory({...plan,entryReference:signature ? null : value},fetcher,signal,signature);
    id=proof.packet;
    at=proof.createdAt;
  } else if (plan.venue==='jupiter') {
    proof=await jupiterOrderReceipt(plan,value,rpc);
    if (jupiterPlanHold(plan,proof)) return null;
    at=proof.submittedAt;
  } else {
    proof=await gmSubmission(plan,value,rpc);
    at=proof.time;
  }
  if (!Number.isSafeInteger(at) || at < activatedAt || at > seenAt || proof.state==='unknown' ||
      proof.status==='unconfirmed' || signal.aborted) return null;
  return {id,proof:{...proof,source:'ticket-notice',activatedAt,checkedAt:Date.now()}};
}
