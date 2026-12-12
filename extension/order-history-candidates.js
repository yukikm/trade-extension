// The selected plan never leaves the extension. Only public addresses and
// the venue's own pagination / instrument parameters go to its history API.
import {loadJupiterTrades, pacificaOrders, pacificaOrderStatus, publicKey} from './account.js';
import {phoenixCandidates, phoenixOrderHistory} from './phoenix-order-history.js';
import {decimal} from './decimal.js';
import {poolFillCandidate, samePoolFill} from './pool-fill-reference.js';
import {receiptTerms} from './order-intent.js';
import {validReference} from './verified-references.js';
import {tr} from './i18n.js';

const amount = s => typeof s==='string' && /^\d{1,20}(?:\.\d{1,18})?$/.test(s) ? decimal(s) : null;
const incomplete = () => { throw Error(tr('注文履歴が不完全または重複しています。再取得してください。',
  'Order history is incomplete or duplicated. Load it again.')); };
export const gmHistoryOrigin = 'https://gmx-solana-sqd.squids.live/*';

async function findGmEntries(plan,fetcher,signal) {
  const {gmtradeOwnerPage} = await import('./gmtrade.js');
  const groups = new Map();
  let before = null;
  // A page boundary can fall between two fills of the same order.
  for (let i=0; i<300; i++) {
    const page = await gmtradeOwnerPage(plan.account,{fetcher,signal,before});
    for (const row of page.events) {
      // The single-event reference matcher cannot prove split fills. Those
      // require the existing finalized submission / order verification path.
      if (groups.has(row.order)) { groups.set(row.order,null); continue; }
      groups.set(row.order,poolFillCandidate(plan,row));
    }
    if (!page.next) return [...groups.values()].filter(Boolean);
    before = page.next;
  }
  incomplete();
}

export async function orderHistoryCandidates(plan, fetcher=fetch, signal=AbortSignal.timeout(30000)) {
  const terms = receiptTerms(plan);
  if (!['open','increase','open-or-increase'].includes(terms?.purpose) || plan.entryReference ||
      plan.gmSubmission || plan.jupiterReceipt || !['market','limit'].includes(terms.orderType) ||
      !Number.isSafeInteger(plan.time) || plan.time<=0 || publicKey(plan.account)!==plan.account) return [];
  const read = async (url, init={}) => {
    const res = await fetcher(url,{...init,signal:init.signal?AbortSignal.any([init.signal,signal]):signal});
    if (res.status===206 || res.headers?.has('content-range')) incomplete();
    return res;
  };
  let candidates;
  if (plan.venue==='pacifica') {
    if (plan.inputUnit!==plan.symbol || (plan.subaccount??0)!==0) return [];
    const rows = await pacificaOrders(plan.account,read,signal);
    candidates = rows.flatMap(row=>{
      if (!row || row.order_type !== terms.orderType || row.symbol !== plan.symbol ||
          row.side !== (plan.side==='long'?'bid':'ask') || row.reduce_only !== false ||
          (row.account!=null && row.account!==plan.account) || (row.subaccount??0)!==0 ||
          !(amount(row.initial_amount)>0n) || amount(row.initial_amount)!==amount(terms.rawQuantity) ||
          (terms.limitPrice && amount(row.price)!==amount(terms.limitPrice))) return [];
      return [{id:String(row.order_id),time:row.created_at,amount:row.initial_amount,unit:plan.symbol}];
    });
  } else if (plan.venue==='phoenix') {
    candidates = await phoenixCandidates(plan,read,signal);
  } else if (plan.venue==='jupiter' && plan.subaccount==null) {
    // These are fills, never submission signatures or collateral transfers.
    const rows = await loadJupiterTrades(plan.account,{fetcher:read});
    const seen = new Set(), repeated = new Set();
    for (const row of rows) {
      if (seen.has(row.txHash)) repeated.add(row.txHash);
      seen.add(row.txHash);
    }
    candidates = rows.filter(row=>!repeated.has(row.txHash)).map(row=>poolFillCandidate(plan,row)).filter(Boolean);
  } else if (plan.venue==='gmtrade' && plan.subaccount==null) {
    candidates = await findGmEntries(plan,read,signal);
  } else return [];
  if (!candidates) incomplete();
  const ids = new Set(), now=Date.now();
  return candidates.filter(row=>{
    if (!validReference(plan,row.id) || !Number.isSafeInteger(row.time) || row.time<plan.time || row.time>now) return false;
    if (ids.has(row.id)) incomplete();
    ids.add(row.id);
    return true;
  }).sort((a,b)=>a.time-b.time);
}

// Re-read the specific order and its fills on confirmation. Never persist a
// suggestion from the earlier search based only on time, size or direction.
export async function confirmCandidate(plan,candidate,getHistory,fetcher=fetch,signal=AbortSignal.timeout(30000)) {
  const selected = {...plan,entryReference:candidate.id};
  if (!validReference(plan,candidate.id)) incomplete();
  const read = async (url,init={})=>{
    const response = await fetcher(url,init);
    if (response.status===206 || response.headers?.has('content-range')) incomplete();
    return response;
  };
  if (plan.venue==='pacifica') {
    const report=await pacificaOrderStatus(selected,read,signal,getHistory);
    if (report.state==='unknown' || report.createdAt!==candidate.time ||
        decimal(report.initial)!==decimal(candidate.amount)) incomplete();
    return {id:candidate.id,report};
  }
  if (plan.venue==='phoenix') {
    const report=await phoenixOrderHistory(selected,read,signal);
    if (report.state==='unknown' || report.packet!==candidate.id || report.createdAt!==candidate.time ||
        decimal(report.submitted)!==decimal(candidate.amount)) incomplete();
    return {id:candidate.id,report};
  }
  const rows = await orderHistoryCandidates(plan,fetcher,signal);
  const report = rows.find(row=>samePoolFill(candidate,row));
  if (!report) incomplete();
  return {id:candidate.id,report};
}
