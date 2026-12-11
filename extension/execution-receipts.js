// Normalized, user-supplied market-order receipts. A terminal order supplies
// cumulative size; individual executions and a final USD statement must agree.
import { decimal, UNIT } from './decimal.js';
import { quoteCurrency } from './historical-costs.js';
import { tr } from './i18n.js';

const BAR = 300_000;
const stamp = n => Number.isSafeInteger(n) && n >= 0;
const bad = () => { throw Error(tr('注文・約定・費用の識別子、時刻、数量または終端記録を照合できません。',
  'Order, fill or cost IDs, dates, quantities or terminal records do not reconcile.')); };
const fields = (row,keys) => row && typeof row==='object' && !Array.isArray(row) &&
  Object.keys(row).length===keys.length && keys.every(k=>Object.hasOwn(row,k));
const id = s => typeof s === 'string' && /^[A-Za-z0-9_./:-]{1,128}$/.test(s);
const amount = (s,signed=false) => {
  if (typeof s !== 'string' || !/^-?\d{1,25}(?:\.\d{1,15})?$/.test(s) || (!signed && s[0]==='-')) bad();
  return decimal(s);
};

function receiptFx(rows, venue, now) {
  const currency = quoteCurrency(venue);
  if (!Array.isArray(rows) || rows.length > 20_000 || (currency === 'USD' && rows.length)) bad();
  const rates = new Map();
  for (const row of rows) {
    if (!fields(row,['at','observedAt','currency','usdPerUnit','source']) || row.currency !== currency ||
        !stamp(row.at) || !stamp(row.observedAt) || row.at > row.observedAt || row.observedAt > now ||
        rates.has(row.at) || typeof row.source !== 'string' || !row.source.trim() || row.source.length > 100) bad();
    const rate = amount(row.usdPerUnit);
    if (rate <= 0n) bad();
    rates.set(row.at,{rate,observedAt:row.observedAt});
  }
  return (at, asOf) => {
    if (currency === 'USD') return UNIT;
    const fixing = rates.get(at);
    return fixing && fixing.observedAt <= asOf ? fixing.rate : null;
  };
}

export function readOrderReceipts(records, now, venue, rates = []) {
  if (!Array.isArray(records) || !records.length || records.length>10_000) bad();
  const fxAt = receiptFx(rates, venue, now);
  const orders=new Map(), ids=new Set();
  function unique(kind,s) {
    if (!id(s) || ids.has(kind+'/'+s)) bad();
    ids.add(kind+'/'+s);
  }
  for (const r of records) {
    if (!fields(r,['orderId','type','side','signalAt','submittedAt','deadline','terminalAt','observedAt','exitAt','referencePrice',
      'quantity','executedQuantity','status','entryFills','exitOrderId','exitFills','costs']) || r.type!=='market' || !['buy','sell'].includes(r.side) ||
        ![r.signalAt,r.submittedAt,r.deadline,r.terminalAt,r.observedAt,r.exitAt].every(stamp) ||
        r.signalAt>=r.submittedAt || r.submittedAt>r.terminalAt || r.terminalAt>r.deadline ||
        r.deadline>=r.exitAt || r.exitAt>r.observedAt || r.observedAt>now) bad();
    unique('order',r.orderId);
    const requested=amount(r.quantity), executed=amount(r.executedQuantity), reference=amount(r.referencePrice);
    if (!requested || !reference || executed>requested || !['filled','cancelled','expired'].includes(r.status) ||
        (executed===requested)!==(r.status==='filled') || (r.status==='expired' && r.terminalAt!==r.deadline)) bad();
    const fillIntervals = new Set();
    const fillTotals=(fills,entry) => {
      if (!Array.isArray(fills)) bad();
      let quantity=0n,value=0n;
      for (const f of fills) {
        if (!fields(f,['id','orderId','side','time','quantity','price']) || f.orderId !== (entry?r.orderId:r.exitOrderId) || !stamp(f.time) ||
            (entry ? f.time<r.submittedAt || f.time>r.terminalAt : f.time!==r.exitAt) ||
            f.side!==(entry?r.side:r.side==='buy'?'sell':'buy')) bad();
        unique('fill',f.id);
        const q=amount(f.quantity),price=amount(f.price);
        if (!q || !price) bad();
        fillIntervals.add(f.time - f.time % BAR);
        quantity+=q; value+=q*price/UNIT;
      }
      return {quantity,value};
    };
    if (executed) unique('order',r.exitOrderId);
    else if (r.exitOrderId!==null) bad();
    const entry=fillTotals(r.entryFills,true), exit=fillTotals(r.exitFills,false);
    if (entry.quantity!==executed || exit.quantity!==executed) bad();
    const gross=r.side==='buy'?exit.value-entry.value:entry.value-exit.value;
    const exitFx = executed ? fxAt(r.exitAt,r.observedAt) : UNIT;
    let net=null;
    if (r.costs!==null) {
      const costs=r.costs;
      if (!fields(costs,['id','orderId','exitOrderId','through','currency','complete','signedTotalUsd','postings']) || costs.orderId!==r.orderId || costs.exitOrderId!==r.exitOrderId || costs.currency!=='USD' ||
          costs.complete!==true || !stamp(costs.through) || costs.through!==(executed?r.exitAt:r.terminalAt) ||
          !Array.isArray(costs.postings)) bad();
      unique('statement',costs.id);
      const openedAt = r.entryFills.reduce((earliest, fill) => Math.min(earliest, fill.time), Infinity);
      let cash=0n;
      for (const row of costs.postings) {
        if (!fields(row,['id','time','kind','signedUsd']) || !stamp(row.time) || row.time<r.submittedAt || row.time>costs.through ||
            !['fee','rebate','funding','borrow'].includes(row.kind)) bad();
        unique('posting',row.id);
        if (['funding','borrow'].includes(row.kind) && row.time < openedAt) bad();
        const signed=amount(row.signedUsd,true);
        if ((['fee','borrow'].includes(row.kind) && signed>0n) || (row.kind==='rebate' && signed<0n)) bad();
        cash+=signed;
      }
      if (cash!==amount(costs.signedTotalUsd,true)) bad();
      if (exitFx !== null) net=gross * exitFx / UNIT + cash;
    }
    const nativeSize = requested * reference / UNIT;
    const key = JSON.stringify([r.signalAt,r.submittedAt,r.exitAt,r.side]);
    if (!orders.has(key)) orders.set(key,{entryFx:fxAt(r.submittedAt,r.submittedAt),bySize:new Map()});
    const {bySize} = orders.get(key);
    if (bySize.has(nativeSize)) bad();
    bySize.set(nativeSize,{fillIntervals:[...fillIntervals],reference,observedAt:r.observedAt,net,
      missingFx:exitFx === null,settledAt:executed?r.exitAt:r.terminalAt,
      state:!executed?'unfilled':executed<requested?'partial':'filled'});
  }
  return orders;
}

export function receiptOutcome(orders,signal,model,size,asOf,zeroTradeBars) {
  const key=JSON.stringify([signal.time,signal.entryTime,signal.exitTime,model.buy?'buy':'sell']);
  const group = orders.get(key);
  if (!group || signal.entryPrice == null) return {error:'missing'};
  const reference = decimal(signal.entryPriceExact ?? signal.entryPrice);
  const visible = row => row.observedAt <= asOf && row.reference === reference;
  if (group.entryFx === null)
    return {error:[...group.bySize.values()].some(visible) ? 'fx' : 'missing'};
  // The requested USD size must match exactly, even below the last native decimal.
  const native = size * UNIT;
  const r = native % group.entryFx === 0n && group.bySize.get(native / group.entryFx);
  if (!r || !visible(r)) return {error:'missing'};
  if (zeroTradeBars?.size && r.fillIntervals.some(time => zeroTradeBars.has(time))) return {error:'volumeConflict'};
  if (r.missingFx) return {state:r.state,error:'fx'};
  return r.net==null ? {state:r.state,error:'unknownCost'} : r;
}
