import { receiptTerms } from './order-intent.js';
import { publicKey, request } from './account.js';
import { decimal, textAmount } from './decimal.js';
import { historyTimestamp } from './review.js';
import { comparePhoenixTradeKeys } from './native-position-review.js';
import { phoenixPacket } from './phoenix-plan-link.js';

const uint = n => Number.isSafeInteger(n) && n >= 0;
const money = s => typeof s === 'string' && /^-?\d{1,20}(?:\.\d{1,18})?$/.test(s) ? decimal(s) : null;
const unsigned = s => { const a = money(s); return a != null && a >= 0n ? a : null; };
const coord = r => [r.slot,r.slotIndex,r.eventIndex].every(uint) ? [r.slot,r.slotIndex,r.eventIndex].join('/') : null;
const packet = r => coord(r) && uint(r.instructionIndex) ? 'order:'+ [r.slot,r.slotIndex,r.instructionIndex,r.eventIndex].join('/') : null;
const sameInstruction = (a,b) => a.slot === b.slot && a.slotIndex === b.slotIndex && a.instructionIndex === b.instructionIndex;
const sequence = s => (typeof s === 'string' && /^-?\d{1,20}$/.test(s)) || Number.isSafeInteger(s) ? String(s) : null;
const seqFields = new Set(['orderSequenceNumber']);

const unknown = () => ({state:'unknown',fills:[]});

function stamp(value) {
  if (typeof value !== 'string') return null;
  try {
    const stamp = historyTimestamp(value);
    return stamp.time <= Date.now() ? stamp : null;
  } catch { return null; }
}
const compareTime = (a,b) => a.time-b.time || (a.subMs < b.subMs ? -1 : a.subMs > b.subMs ? 1 : 0);
const instructionTypes = { market:'PlaceMarketOrder', limit:'PlaceLimitOrder' };

// OrderHistoryV2Item and IntendedOrder carry independent flags. A packet
// describing a replacement, exit, conditional or child is not an ordinary
// entry even when only the inner intent says so.
function ordinaryPlacement(row,type) {
  const intent=row.intended;
  const off=value=>value===undefined || value===false;
  if (row.instructionType!==instructionTypes[type] || row.parentOrderId!=null || row.parentOrderType!=null ||
      row.isReduceOnly!==false || row.isStopLoss!==false || intent?.isReduceOnly!==false ||
      !off(intent.isStopLoss) || !off(intent.cancelExisting) ||
      ![row,intent].every(r=>off(r.isStopLossDirection) && off(r.isConditionalOrder))) return false;
  if (!off(intent.isPostOnly) && (intent.isPostOnly!==true || type!=='limit' ||
      intent.isTakeOnly || row.fillBeforePlacement)) return false;
  if (!off(intent.isTakeOnly) && (intent.isTakeOnly!==true || row.placedOrder || row.currentOrderState)) return false;
  return type!=='limit' || intent.hasPriceLimit===undefined || intent.hasPriceLimit===true;
}

async function history(plan,pda,series,fetcher,signal) {
  const query = new URLSearchParams({trader_pda_index:String(pda),market_symbol:plan.symbol,limit:'100'});
  const path = 'https://perp-api.phoenix.trade/v1/users/'+encodeURIComponent(publicKey(plan.account))+'/'+series;
  const rows = [], cursors = new Set();
  do {
    const page = await request(fetcher,path+'?'+query,{signal},undefined,seqFields);
    if (!Array.isArray(page.data) || typeof page.hasMore !== 'boolean' || rows.length + page.data.length > 30000) return null;
    if ([page,...page.data].some(r => !r || (r.userPubkey != null && r.userPubkey !== plan.account) ||
        (r.authority != null && r.authority !== plan.account))) return null;
    rows.push(...page.data);
    if (!page.hasMore) return page.nextCursor == null ? rows : null;
    if (!page.data.length || typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor)) return null;
    cursors.add(page.nextCursor);
    query.set('cursor',page.nextCursor);
  } while (true);
}

// Read the placement coordinates from the account's own order history.
// Candidate rows are never evidence of a submitted order on their own.
export async function phoenixCandidates(plan,fetcher,signal) {
  const pda = /^PDA (\d+) \/ (\d+)$/.exec(plan.subaccount ?? '');
  if (!pda) return [];
  const rows = await history(plan,Number(pda[1]),'orders_v2',fetcher,signal);
  if (!rows) return null;
  const intent = receiptTerms(plan);
  const side = plan.side==='long'?'buy':'sell';
  return rows.flatMap(row=>{
    const time = stamp(row?.createdAt)?.time;
    if (!time || time < plan.time || row.traderPdaIndex !== Number(pda[1]) ||
        row.traderSubaccountIndex !== Number(pda[2]) || row.marketSymbol !== plan.symbol ||
        row.intended?.side !== side || !ordinaryPlacement(row,intent.orderType) ||
        !packet(row) || !(unsigned(row.intended.baseQty) > 0n) ||
        unsigned(row.intended.baseQty) !== unsigned(intent.rawQuantity) ||
        (intent.limitPrice && unsigned(row.intended.priceUsd)!==unsigned(intent.limitPrice))) return [];
    return [{id:packet(row),time,amount:row.intended.baseQty,unit:plan.symbol}];
  });
}

// Only a single ordinary placement can own taker fills within an instruction.
// Resting maker fills can occur in later transactions and require the placed
// order's sequence number. A matching timestamp or transaction alone is insufficient.
export async function phoenixOrderHistory(plan,fetcher=fetch,signal=AbortSignal.timeout(20000),submission=null) {
  const scope = /^PDA (\d+) \/ (\d+)$/.exec(plan.subaccount ?? '');
  if (!['market','limit'].includes(receiptTerms(plan)?.orderType) || !scope || plan.venue !== 'phoenix' || !plan.account || !['long','short'].includes(plan.side) ||
      !['open','increase','open-or-increase'].includes(receiptTerms(plan)?.purpose) || (!plan.entryReference && !submission)) return unknown();
  const pda = Number(scope[1]), sub = Number(scope[2]);
  if (![pda,sub].every(uint)) return unknown();
  const [orders,trades] = await Promise.all([history(plan,pda,'orders_v2',fetcher,signal),history(plan,pda,'trades_v2',fetcher,signal)]);
  if (!orders || !trades) return unknown();
  const scoped = (r,key) => r?.traderPdaIndex === pda && r[key] === sub && r.marketSymbol === plan.symbol;
  const os = orders.filter(r=>scoped(r,'traderSubaccountIndex')), ts = trades.filter(r=>scoped(r,'subaccountIndex'));
  if (submission) {
    const immediate = ts.filter(t=>t.signature===submission);
    if (!immediate.length || immediate.some(t=>t.liquidity!=='taker' || !sameInstruction(t,immediate[0]))) return unknown();
    const matching = os.filter(o=>sameInstruction(o,immediate[0]));
    if (matching.length!==1 || !packet(matching[0]) ||
        ts.some(t=>sameInstruction(t,matching[0]) && t.signature!==submission)) return unknown();
    plan = {...plan, entryReference:packet(matching[0])};
  }
  const seed = ts.filter(r=>coord(r) === plan.entryReference);
  const belongs = (r,o) => r.liquidity === 'taker' ? sameInstruction(r,o) :
    r.liquidity === 'maker' && sequence(o.placedOrder?.orderSequenceNumber) !== null &&
      sequence(r.orderSequenceNumber) === sequence(o.placedOrder.orderSequenceNumber);
  const candidates = os.filter(o=>phoenixPacket(plan.entryReference) ? packet(o) === plan.entryReference :
    seed.length === 1 && belongs(seed[0],o));
  if (candidates.length !== 1) return unknown();
  const o = candidates[0], intent = o.intended, side = plan.side === 'long' ? 'buy' : 'sell';
  const created = stamp(o.createdAt);
  const limit = o.instructionType === 'PlaceLimitOrder' && intent?.priceUsd != null ? unsigned(intent.priceUsd) : null;
  if (!packet(o) || !ordinaryPlacement(o,receiptTerms(plan).orderType) ||
      intent.side !== side || unsigned(intent.baseQty) == null ||
      (o.instructionType === 'PlaceLimitOrder' && intent.priceUsd != null && !(limit > 0n)) ||
      (receiptTerms(plan).limitPrice != null && (limit == null || limit !== money(String(receiptTerms(plan).limitPrice)))) ||
      !created || created.time < plan.time ||
      (plan.inputUnit !== plan.symbol || unsigned(receiptTerms(plan).rawQuantity ?? String(plan.inputValue)) !== money(intent.baseQty)) ||
      os.filter(other=>sameInstruction(o,other)).length !== 1) return unknown();
  const submitted = money(intent.baseQty), placed = o.placedOrder, current = o.currentOrderState;
  if (submitted <= 0n || Boolean(placed)!==Boolean(current) ||
      (placed && (sequence(placed.orderSequenceNumber) === null ||
        sequence(placed.orderSequenceNumber)!==sequence(current.orderSequenceNumber) ||
        placed.side!==side || current.side!==side || os.some(other=>other!==o &&
          sequence(other.placedOrder?.orderSequenceNumber)===sequence(placed.orderSequenceNumber))))) return unknown();
  // The order packet is indexed separately from its resting placement event.
  // Maker fills must follow the latter. Immediate taker executions precede it.
  const placedAt = placed && stamp(placed.transactionTimestamp);
  if (placed && (!uint(placed.eventIndex) || !placedAt || compareTime(placedAt,created)<0)) return unknown();
  const placement = placed && {...o,eventIndex:placed.eventIndex};
  const pre = o.fillBeforePlacement, immediate = pre ? unsigned(pre.totalBaseQtyFilled) : 0n;
  const rested = current ? unsigned(current.filledBaseQty) : 0n;
  const remaining = current ? unsigned(current.remainingBaseQty) : 0n;
  const released = current ? unsigned(current.releasedBaseQty) : 0n;
  if ([immediate,rested,remaining,released].includes(null)) return unknown();
  if (current && (unsigned(placed.baseQty)!==submitted-immediate || unsigned(current.baseQty)!==submitted-immediate ||
      rested+remaining+released!==submitted-immediate)) return unknown();
  const filled = immediate + rested;
  if (filled+remaining>submitted) return unknown();
  const cancelled = submitted-filled-remaining;
  let state;
  switch (String(o.status).toLowerCase()) {
    case 'filled': if (filled===submitted && remaining===0n) state='filled'; break;
    case 'cancelled': case 'canceled': if (remaining===0n && cancelled>0n) state=filled?'partialCancel':'cancelled'; break;
    case 'active': case 'open': if (current && remaining>0n && !cancelled) state=filled?'partial':'accepted'; break;
    case 'rejected': if (!filled && !placed) state='rejected'; break;
  }
  if (!state) return unknown();
  if (current) {
    const expected = {filled:['filled'],cancelled:['cancelled','canceled'],partialCancel:['cancelled','canceled'],
      accepted:['open','active'],partial:['open','active']};
    if (!expected[state]?.includes(String(current.orderStatus).toLowerCase())) return unknown();
  }
  const ids = new Set(), fills = [];
  const signatures = new Map(), transactions = new Map(), ordered = [];
  let maker = 0n, taker = 0n;
  for (const t of ts.filter(r=>belongs(r,o))) {
    const id = coord(t), delta = money(t.baseLotsDelta), price = money(t.price), when = stamp(t.timestamp);
    if (!id || ids.has(id) || t.parentTwapId || t.userId!==o.userId || t.traderId!==o.traderId ||
        !uint(o.userId) || !uint(o.traderId) || delta == null || (side==='buy' ? delta<=0n : delta>=0n) ||
        price==null || price<=0n || (limit != null && (side==='buy' ? price>limit : price<limit)) ||
        !when || !uint(t.instructionIndex) || compareTime(when,created)<0 ||
        !['limit','market'].includes(t.tradeType)) return unknown();
    if (t.liquidity === 'maker') {
      const sameTx = t.slot === o.slot && t.slotIndex === o.slotIndex;
      if (!placement || comparePhoenixTradeKeys(t,placement)<=0 || compareTime(when,placedAt)<0 ||
          (sameTx && t.instructionIndex<=o.instructionIndex)) return unknown();
    } else if ((placed && (t.eventIndex >= placed.eventIndex || compareTime(when,placedAt)>0)) ||
        (t.instructionType != null && t.instructionType !== o.instructionType)) return unknown();
    const quantity = delta < 0n ? -delta : delta;
    if (t.liquidity==='maker') maker+=quantity;
    else taker+=quantity;
    ids.add(id);
    const fee = money(t.fees);
    if (fee == null || (t.signature != null && !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(t.signature))) return unknown();
    if (t.signature) {
      const tx = t.slot+'/'+t.slotIndex;
      if ((signatures.has(t.signature) && signatures.get(t.signature)!==tx) ||
          (transactions.has(tx) && transactions.get(tx)!==t.signature)) return unknown();
      signatures.set(t.signature,tx);
      transactions.set(tx,t.signature);
    }
    ordered.push({coord:t,when});
    fills.push({id,time:when.time,subMs:when.subMs,quantity:textAmount(quantity),price:textAmount(price),fee:textAmount(fee),signature:t.signature ?? null});
  }
  ordered.sort((a,b)=>comparePhoenixTradeKeys(a.coord,b.coord));
  if (ordered.some((row,i)=>i>0 && compareTime(row.when,ordered[i-1].when)<0)) return unknown();
  if (maker!==rested || taker!==immediate) return unknown();
  return {state,createdAt:created.time,proofVersion:2,orderType:receiptTerms(plan).orderType,packet:packet(o),unit:plan.symbol,submitted:textAmount(submitted),filled:textAmount(filled),
    remaining:textAmount(remaining),cancelled:state==='rejected'?'0':textAmount(cancelled),fills};
}
