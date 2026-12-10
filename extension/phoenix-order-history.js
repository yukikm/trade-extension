import { publicKey, request } from './account.js';
import { decimal, textAmount } from './decimal.js';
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

async function history(plan,pda,series,fetcher,signal) {
  const query = new URLSearchParams({trader_pda_index:String(pda),market_symbol:plan.symbol,limit:'100'});
  const path = 'https://perp-api.phoenix.trade/v1/users/'+encodeURIComponent(publicKey(plan.account))+'/'+series;
  const rows = [], cursors = new Set();
  do {
    const page = await request(fetcher,path+'?'+query,{signal},undefined,seqFields);
    if (!Array.isArray(page.data) || typeof page.hasMore !== 'boolean' || rows.length + page.data.length > 30000) return null;
    rows.push(...page.data);
    if (!page.hasMore) return page.nextCursor == null ? rows : null;
    if (!page.data.length || typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor)) return null;
    cursors.add(page.nextCursor);
    query.set('cursor',page.nextCursor);
  } while (true);
}

// Only a single ordinary placement can own taker fills within an instruction.
// Resting maker fills can occur in later transactions and require the placed
// order's sequence number. A matching timestamp or transaction alone is insufficient.
export async function phoenixOrderHistory(plan,fetcher=fetch,signal=AbortSignal.timeout(20000)) {
  const scope = /^PDA (\d+) \/ (\d+)$/.exec(plan.subaccount ?? '');
  if (!scope || plan.venue !== 'phoenix' || !plan.account || !['long','short'].includes(plan.side) ||
      !['open','increase','open-or-increase'].includes(plan.capture?.purpose) || !plan.entryReference) return unknown();
  const pda = Number(scope[1]), sub = Number(scope[2]);
  if (![pda,sub].every(uint)) return unknown();
  const [orders,trades] = await Promise.all([history(plan,pda,'orders_v2',fetcher,signal),history(plan,pda,'trades_v2',fetcher,signal)]);
  if (!orders || !trades) return unknown();
  const scoped = (r,key) => r?.traderPdaIndex === pda && r[key] === sub && r.marketSymbol === plan.symbol;
  const os = orders.filter(r=>scoped(r,'traderSubaccountIndex')), ts = trades.filter(r=>scoped(r,'subaccountIndex'));
  const seed = ts.filter(r=>coord(r) === plan.entryReference);
  const belongs = (r,o) => r.liquidity === 'taker' ? sameInstruction(r,o) :
    r.liquidity === 'maker' && sequence(o.placedOrder?.orderSequenceNumber) !== null &&
      sequence(r.orderSequenceNumber) === sequence(o.placedOrder.orderSequenceNumber);
  const candidates = os.filter(o=>phoenixPacket(plan.entryReference) ? packet(o) === plan.entryReference :
    seed.length === 1 && belongs(seed[0],o));
  if (candidates.length !== 1) return unknown();
  const o = candidates[0], intent = o.intended, side = plan.side === 'long' ? 'buy' : 'sell';
  if (!packet(o) || o.parentOrderId || o.parentOrderType || o.isConditionalOrder || o.isStopLoss !== false ||
      o.isReduceOnly !== false || !['PlaceLimitOrder','PlaceMarketOrder'].includes(o.instructionType) ||
      intent?.isReduceOnly !== false || intent.side !== side || unsigned(intent.baseQty) == null ||
      (plan.capture.limitPrice != null && (o.instructionType!=='PlaceLimitOrder' ||
        unsigned(intent.priceUsd)==null || money(intent.priceUsd)!==money(String(plan.capture.limitPrice)))) ||
      !Number.isFinite(Date.parse(o.createdAt)) || Date.parse(o.createdAt) < plan.time ||
      (plan.inputUnit !== plan.symbol || unsigned(plan.capture.rawQuantity ?? String(plan.inputValue)) !== money(intent.baseQty)) ||
      os.filter(other=>sameInstruction(o,other)).length !== 1) return unknown();
  const submitted = money(intent.baseQty), placed = o.placedOrder, current = o.currentOrderState;
  if (submitted <= 0n || Boolean(placed)!==Boolean(current) ||
      (placed && (sequence(placed.orderSequenceNumber) === null ||
        sequence(placed.orderSequenceNumber)!==sequence(current.orderSequenceNumber) ||
        placed.side!==side || current.side!==side || os.some(other=>other!==o &&
          sequence(other.placedOrder?.orderSequenceNumber)===sequence(placed.orderSequenceNumber))))) return unknown();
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
  let maker = 0n, taker = 0n;
  for (const t of ts.filter(r=>belongs(r,o))) {
    const id = coord(t), delta = money(t.baseLotsDelta), price = money(t.price), time = Date.parse(t.timestamp);
    if (!id || ids.has(id) || t.parentTwapId || t.userId!==o.userId || t.traderId!==o.traderId ||
        !uint(o.userId) || !uint(o.traderId) || delta == null || (side==='buy' ? delta<=0n : delta>=0n) ||
        price==null || price<=0n || !Number.isFinite(time) || time<Date.parse(o.createdAt) ||
        !['limit','market'].includes(t.tradeType)) return unknown();
    const quantity = delta < 0n ? -delta : delta;
    if (t.liquidity==='maker') maker+=quantity;
    else taker+=quantity;
    ids.add(id);
    const fee = money(t.fees);
    if (fee == null || (t.signature != null && !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(t.signature))) return unknown();
    fills.push({id,time,quantity:textAmount(quantity),price:textAmount(price),fee:textAmount(fee),signature:t.signature ?? null});
  }
  if (maker!==rested || taker!==immediate) return unknown();
  return {state,packet:packet(o),unit:plan.symbol,submitted:textAmount(submitted),filled:textAmount(filled),
    remaining:textAmount(remaining),cancelled:state==='rejected'?'0':textAmount(cancelled),fills};
}
