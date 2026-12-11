import { ExchangeRequestError, loadPhoenixPositions, phoenixPages, phoenixState, phoenixTrades, request } from './account.js';
import { phoenixImport } from './phoenix-import.js';
import { phoenixStateDigest } from './phoenix-guard-clock.js';
import { checkPhoenixOverlap } from './phoenix-overlap.js';
import { guardPages, postingDayEvidence, receiptValuations } from './guard-postings.js';
import { decimal, textAmount } from './decimal.js';
import { historyTimestamp } from './review.js';
import { tr } from './i18n.js';

const invalid = () => { throw Error(tr('Phoenixの建玉・受払・口座残高を照合できません。',
  'Phoenix positions, cash receipts and account balances do not reconcile.')); };
const uint = n => Number.isSafeInteger(n) && n >= 0;
const symbolOK = s => typeof s === 'string' && !!s && s.trim() === s;
function amount(value) {
  if (typeof value !== 'string' || !/^-?\d{1,32}(?:\.\d{1,18})?$/.test(value)) invalid();
  return decimal(value);
}
function coordinate(t) {
  const key = [t?.slot, t?.slotIndex, t?.eventIndex];
  if (!key.every(uint)) invalid();
  return key.join('/');
}
const byCoordinate = (a,b) => a.slot - b.slot || a.slotIndex - b.slotIndex || a.eventIndex - b.eventIndex;
const byStamp = (a,b) => a.time - b.time || (a.subMs < b.subMs ? -1 : a.subMs > b.subMs ? 1 : 0);
const stamp = value => {
  if (typeof value !== 'string') invalid();
  return historyTimestamp(value);
};

// The state endpoint covers a slot and instruction index. An unindexed funding
// receipt can be covered only by a later slot, even when fills share its time.
function latestPhoenixReceipt(current, sourceAt, key) {
  if (current) {
    const prev = current.key;
    const order = key.slot - prev.slot ||
      (key.slotIndex ?? Infinity) - (prev.slotIndex ?? Infinity) ||
      (key.eventIndex ?? 0) - (prev.eventIndex ?? 0);
    if (order < 0 || (order === 0 && sourceAt <= current.sourceAt)) return current;
  }
  return {sourceAt,key};
}
function receiptClock(receipt) {
  if (!receipt) return null;
  const {sourceAt,key} = receipt;
  return {sourceAt,sequence:key.slotIndex == null ? key.slot+'/*' : coordinate(key)};
}

function tradeOverlap(account,index,p,trades) {
  return {
    venue:'phoenix', native:true, nativeId:p.positionId, account, subaccount:`PDA ${index} / ${p.subaccountIndex}`,
    symbol:p.marketSymbol, side:p.side, ...(Object.hasOwn(p, 'reversedFrom') && {reversedFrom:p.reversedFrom}),
    ...(Object.hasOwn(p, 'reversedInto') && {reversedInto:p.reversedInto}),
    events:trades.map(t => ({
      id:coordinate(t), time:t.time, subMs:t.subMs, price:textAmount(amount(t.price)),
      side:(['open','increase'].includes(t.action) === (p.side === 'long')) ? 'buy' : 'sell',
      action:({open:'新規',increase:'増玉',reduce:'部分決済',close:'決済'})[t.action],
    })),
  };
}

// With an unavailable events page, the independently paginated trades can
// still prove when this position first existed. Its cash is unknown from that
// instant onward. They must also match the inventory and the open balance.
function missingEvents(account,index,p,trades,now) {
  const first = trades[0], last = trades.at(-1), closed = p.status === 'closed';
  if (first?.action !== 'open' || coordinate(first) !== coordinate(p.openKey) ||
      byStamp({time:first.time,subMs:first.subMs ?? ''},stamp(p.openedAt))) invalid();
  let held = 0n, entered = 0n, exited = 0n, prior;
  const sign = p.side === 'long' ? 1n : -1n;
  for (const t of trades) {
    const qty = amount(t.quantity), when = {time:t.time,subMs:t.subMs ?? ''};
    if (qty <= 0n || (prior && (byCoordinate(prior,t) >= 0 || byStamp(prior,when) > 0)) ||
        when.time + Number(Boolean(when.subMs)) > now) invalid();
    const opening = ['open','increase'].includes(t.action);
    if (opening && t.action !== (held ? 'increase' : 'open')) invalid();
    if (!opening && !['reduce','close'].includes(t.action)) invalid();
    held += (opening ? sign : -sign) * qty;
    if (held*sign < 0n || held !== amount(t.sizeAfter) || (t.action === 'close') !== !held ||
        (t.action === 'close' && t !== last)) invalid();
    if (opening) entered += qty;
    else exited += qty;
    prior = {...t,...when};
  }
  if (entered !== amount(p.entrySize) || exited !== amount(p.exitSize) || closed !== !held ||
      (closed && (coordinate(last) !== coordinate(p.closeKey) ||
       byStamp({time:last.time,subMs:last.subMs ?? ''},stamp(p.closedAt)))) ||
      (!closed && (p.closeKey != null || p.closedAt != null))) invalid();
  return {held,overlap:tradeOverlap(account,index,p,trades),lastTrade:last,
    gap:{sourceId:p.positionId,sourceType:'phoenix-missing-events',symbol:p.marketSymbol,usdAmount:null,
      postedAt:first.time,subMs:first.subMs ?? '',slot:first.slot,coordinate:first,reason:'unavailable'}};
}

// The public position-events endpoint dates settled funding, including
// funding-only events. The trades endpoint supplies each trade's allocated
// fee. Its interval funding is a cross-check, never an additional receipt.
async function positionCash(account, index, p, fetcher, now, eventIds) {
  const path = '/' + encodeURIComponent(p.positionId) + '/events';
  const unavailable = error => {
    if (!(error instanceof ExchangeRequestError) || error.phoenixUserMissing) throw error;
    return [];
  };
  const [events, trades] = await Promise.all([
    phoenixPages(account, index, path, {}, fetcher, undefined, guardPages).catch(unavailable),
    phoenixTrades(account, index, p.positionId, { fetcher, scan: guardPages, position: {symbol:p.marketSymbol, subaccount:p.subaccountIndex} }).catch(unavailable),
  ]);
  // The inventory requires an opening fill. An exhausted but empty endpoint
  // supplies no boundary evidence; verify the independent endpoint instead.
  if ((!trades.length && !events.length) || p.complete !== true || !['long','short'].includes(p.side)) invalid();
  if (!events.length) return missingEvents(account,index,p,trades,now);
  let previous, held = 0n, entry = 0n, exit = 0n, peak = 0n, fees = 0n, gross = 0n, funding = 0n, intervalFunding = 0n, i = 0;
  const sign = p.side === 'long' ? 1n : -1n, receipts = [], boundaries = [];
  for (const e of events) {
    if (!symbolOK(e.eventId) || eventIds.has(e.eventId) || !uint(e.slot) ||
        (e.userPubkey != null && e.userPubkey !== account) || (e.positionId != null && e.positionId !== p.positionId) ||
        (e.subaccountIndex != null && e.subaccountIndex !== p.subaccountIndex) ||
        (e.traderPdaIndex != null && e.traderPdaIndex !== index) || (e.marketSymbol != null && e.marketSymbol !== p.marketSymbol)) invalid();
    eventIds.add(e.eventId);
    const when = stamp(e.timestamp);
    if (when.time > now || (when.time === now && when.subMs) ||
        (previous && (previous.slot > e.slot || byStamp(previous, when) > 0))) invalid();
    previous = { ...when, slot:e.slot };
    const before = amount(e.sizeBefore), after = amount(e.sizeAfter), size = amount(e.tradeSize);
    const pnl = amount(e.realizedPnl), payment = amount(e.fundingPayment);
    if (before !== held || after * sign < 0n) invalid();
    let paid = 0n, key, sourceId = e.eventId, sourceType = 'phoenix-funding';
    if (e.kind === 'funding') {
      if (!held || before !== after || size || pnl) invalid();
    } else {
      const opening = e.kind === 'open' || e.kind === 'increase';
      if (!size || size < 0n || after !== before + (opening ? sign : -sign) * size ||
          e.kind !== (opening ? before ? 'increase' : 'open' : after ? 'reduce' : 'close') ||
          (e.kind === 'open' && e !== events[0]) || (e.kind === 'close' && e !== events.at(-1)) ||
          (opening && pnl !== 0n) || amount(e.price) <= 0n) invalid();
      if (trades.length) {
        const t = trades[i++];
        if (!t || e.kind !== t.action || e.slot !== t.slot ||
            byStamp(when, { time:t.time, subMs:t.subMs ?? '' }) || amount(t.quantity) !== size ||
            amount(e.price) !== amount(t.price) || after !== amount(t.sizeAfter) ||
            (t.realizedPnl != null && amount(t.realizedPnl) !== pnl)) invalid();
        key = t;
        sourceId = coordinate(t);
        sourceType = 'phoenix-trade';
        if (i > 1 && byCoordinate(trades[i-2],t) >= 0) invalid();
        intervalFunding += amount(t.funding);
        paid = amount(t.fee);
        fees += paid;
      } else if (e.kind === 'open' || e.kind === 'close') {
        // The inventory names the boundary coordinates even without the
        // individual fills. Verify their timestamps, slots and prices here.
        const opening = e.kind === 'open';
        key = opening ? p.openKey : p.closeKey;
        coordinate(key);
        if (e.slot !== key.slot || byStamp(when,stamp(opening ? p.openedAt : p.closedAt))) invalid();
        boundaries.push({...key,...when,action:e.kind,price:e.price});
      }
      if (opening) entry += size;
      else exit += size;
      if (after * sign > peak) peak = after * sign;
    }
    held = after;
    gross += pnl;
    funding += payment;
    receipts.push({ sourceId, sourceType, symbol:p.marketSymbol, postedAt:when.time, subMs:when.subMs,
      usdAmount:textAmount(pnl + payment - paid), slot:e.slot, coordinate:key,
      components:[['realized',pnl],['funding',payment],['tradeFee',-paid]].map(([kind,amount]) => ({
        postedAt:when.time,subMs:when.subMs,kind,currency:'USDC',originalAmount:textAmount(amount),usdAmount:textAmount(amount),
        conversion:{kind:'fixed',rate:'1',source:'Phoenix USDC settlement · 1 USDC = 1 USD assumption'}
      })) });
  }
  const closed = p.status === 'closed';
  if (!trades.length) {
    if (!boundaries.length || boundaries[0].action !== 'open' ||
        closed !== (boundaries.at(-1).action === 'close') || closed !== !held ||
        (!closed && (p.closeKey != null || p.closedAt != null)) ||
        entry !== amount(p.entrySize) || exit !== amount(p.exitSize) ||
        (p.peakSize != null && peak !== amount(p.peakSize)) || gross !== amount(p.realizedPnl) ||
        funding !== amount(p.fundingPayment) || gross + funding - amount(p.fees) !== amount(p.netPnl)) invalid();
    const first = boundaries[0], final = receipts.at(-1);
    return { held, overlap:tradeOverlap(account,index,p,boundaries),
      lastTrade:final.coordinate ?? {slot:final.slot},
      gap:{sourceId:p.positionId,sourceType:'phoenix-missing-trades',symbol:p.marketSymbol,usdAmount:null,
        postedAt:first.time,subMs:first.subMs,slot:first.slot,coordinate:first,reason:'unavailable'} };
  }
  const last = trades.at(-1), first = trades[0];
  if (i !== trades.length || coordinate(first) !== coordinate(p.openKey) ||
      byStamp({time:first.time,subMs:first.subMs ?? ''}, stamp(p.openedAt)) ||
      (closed ? held !== 0n || coordinate(last) !== coordinate(p.closeKey) ||
        byStamp({time:last.time,subMs:last.subMs ?? ''}, stamp(p.closedAt)) : !held || p.closeKey != null || p.closedAt != null) ||
      entry !== amount(p.entrySize) || exit !== amount(p.exitSize) || (p.peakSize != null && peak !== amount(p.peakSize)) ||
      fees !== amount(p.fees) || gross !== amount(p.realizedPnl) || funding !== amount(p.fundingPayment) ||
      funding !== intervalFunding || gross + funding - fees !== amount(p.netPnl)) invalid();
  return {receipts, held, overlap:tradeOverlap(account,index,p,trades)};
}

async function inventory(account, index, subaccount, fetcher, start) {
  let all;
  try {
    all = await phoenixPages(account, index, '', {}, fetcher, undefined, guardPages);
  } catch (error) {
    if (!error.phoenixUserMissing) throw error;
    const state = await phoenixState(account, index, fetcher);
    if (state.capabilities?.state === 'uninitialized' && state.subaccounts.length === 0) return [];
    throw error;
  }
  const seen = new Set(), relevant = [];
  for (const p of all) {
    if (p.userPubkey !== account || p.traderPdaIndex !== index || !uint(p.subaccountIndex) ||
        !['open','closed'].includes(p.status) || !symbolOK(p.positionId) || ['.','..'].includes(p.positionId) ||
        !symbolOK(p.marketSymbol) || seen.has(p.positionId)) invalid();
    seen.add(p.positionId);
    if (p.subaccountIndex === subaccount && (p.status === 'open' || stamp(p.closedAt).time >= start)) relevant.push(p);
  }
  return relevant.sort((a,b) => byCoordinate(a.openKey,b.openKey) || a.positionId.localeCompare(b.positionId));
}

async function openBalances(account, index, subaccount, fetcher, witnessed) {
  const state = await phoenixState(account, index, fetcher);
  const point = {slot:state.slot,slotIndex:state.slotIndex,stateDigest:await phoenixStateDigest(state,index)};
  witnessed.push(point);
  const snapshot = {...point,balances:new Map()};
  if (state.capabilities?.state === 'uninitialized' && state.subaccounts.length === 0) return snapshot;
  const matches = state.subaccounts.filter(s => s.subaccountIndex === subaccount);
  if (state.capabilities?.state !== 'active' || matches.length !== 1 || !Array.isArray(matches[0].positions) ||
      (matches[0].traderPdaIndex != null && matches[0].traderPdaIndex !== index)) invalid();
  const positions = matches[0].positions, {balances} = snapshot;
  const markets = positions.length
    ? await request(fetcher, 'https://perp-api.phoenix.trade/v1/view/exchange/markets') : [];
  for (const p of positions) {
    if (!symbolOK(p.symbol) || balances.has(p.symbol) || (p.traderPdaIndex != null && p.traderPdaIndex !== index) ||
        (p.subaccountIndex != null && p.subaccountIndex !== subaccount)) invalid();
    const candidates = markets.filter(m => m.symbol === p.symbol), places = candidates[0]?.baseLotsDecimals;
    if (candidates.length !== 1 || !uint(places) || places > 18 ||
        !(typeof p.basePositionLots === 'string' || Number.isSafeInteger(p.basePositionLots)) ||
        !/^-?\d{1,20}$/.test(p.basePositionLots)) invalid();
    const units = amount(String(p.basePositionLots)) / 10n ** BigInt(places);
    if (p.basePositionUnits != null && units !== amount(p.basePositionUnits)) invalid();
    balances.set(p.symbol, units);
  }
  return snapshot;
}

function sameBalances(a,b) {
  for (const symbol of new Set([...a.keys(), ...b.keys()])) if ((a.get(symbol) ?? 0n) !== (b.get(symbol) ?? 0n)) return false;
  return true;
}

async function posted(account, index, subaccount, fetcher, now, start, closed, latest, witnessed) {
  const read = async (url, options) => {
    const response = await fetcher(url, options);
    if (response.status === 206 || response.headers?.has('content-range')) invalid();
    return response;
  };
  const [first, balances] = await Promise.all([inventory(account,index,subaccount,read,start),openBalances(account,index,subaccount,read,witnessed)]);
  const closedIds = new Set(first.filter(p => p.status === 'closed').map(p => p.positionId));
  if (closedIds.size !== closed.length || closed.some(p => !closedIds.has(p.id))) invalid();
  const receipts = [], gaps = [], overlaps = [], expected = new Map(), eventIds = new Set();
  const observed = [];
  for (const p of first) {
    const row = await positionCash(account,index,p,read,now,eventIds);
    if (expected.has(p.marketSymbol)) invalid();
    overlaps.push(row.overlap);
    if (row.gap) {
      gaps.push(row.gap.postedAt < start ? {...row.gap,postedAt:start,subMs:'',slot:undefined,coordinate:undefined} : row.gap);
      observed.push(row.lastTrade);
    }
    for (const r of row.receipts ?? []) {
      observed.push(r.coordinate ?? {slot:r.slot});
      receipts.push(r);
    }
    if (p.status === 'open') {
      expected.set(p.marketSymbol,row.held);
    }
  }
  checkPhoenixOverlap(overlaps);
  const [last, after] = await Promise.all([inventory(account,index,subaccount,read,start),openBalances(account,index,subaccount,read,witnessed)]);
  if (JSON.stringify(first) !== JSON.stringify(last) || !sameBalances(expected,balances.balances) ||
      !sameBalances(expected,after.balances) || after.slot < balances.slot ||
      (after.slot === balances.slot && (after.slotIndex < balances.slotIndex ||
       (after.slotIndex === balances.slotIndex && after.stateDigest !== balances.stateDigest)))) invalid();
  // A zero balance at an older slot says nothing about the intervening fills.
  // Funding-only events without an in-slot index require a later snapshot slot.
  if ([balances,after].some(s => observed.some(e => s.slot < e.slot ||
      (s.slot === e.slot && (!uint(e.slotIndex) || s.slotIndex < e.slotIndex))))) invalid();
  // Trades have a full chain coordinate; funding-only receipts have just a
  // slot. Keep the order of the indexed receipts without assigning funding an
  // index. Reversal legs at one coordinate represent one atomic payment.
  const postings = [...receipts,...gaps];
  const indexed = postings.filter(r => r.coordinate).sort((a,b) => byCoordinate(a.coordinate,b.coordinate));
  let sequence = 0;
  for (const [i,r] of indexed.entries()) {
    if (i && byCoordinate(indexed[i-1].coordinate,r.coordinate)) sequence++;
    r.accountSequence = sequence;
  }
  const evidence = postingDayEvidence(postings,start,now);
  for (const row of receipts) latest = latestPhoenixReceipt(latest,row.postedAt,row.coordinate ?? {slot:row.slot});
  evidence.historySource = receiptClock(latest);
  evidence.valuations = receiptValuations(receipts.flatMap(r => r.components ?? []),start,now);
  if (gaps.length) {
    const compare = (a,b) => byStamp(a,b) || a.slot - b.slot || a.sequence - b.sequence;
    const firstGap = gaps.map(gap => ({
      time:gap.postedAt,subMs:gap.subMs,slot:gap.slot ?? -1,sequence:gap.accountSequence ?? -1,
    })).sort(compare)[0];
    // An unindexed funding receipt cannot establish a prefix ahead of a gap
    // in its own slot. An earlier slot can do so without any in-slot index.
    const beforeGap = evidence.cashflows.some(flow => flow.amount != null && compare({
      time:flow.time,subMs:flow.subMs ?? '',slot:flow.slot ?? Infinity,sequence:flow.sequence ?? Infinity,
    },firstGap) < 0);
    if (!beforeGap) return {...evidence,dailyComplete:false};
  }
  return evidence;
}

export async function phoenixGuardHistory(account, index, subaccount, fetcher, now, start, basis) {
  let missingPage = false;
  const rows = await loadPhoenixPositions(account,index,{ fetcher, scan:{...guardPages,onUnavailablePage:()=>{ missingPage = true; }} });
  const selected = rows.filter(r => r.subaccount === subaccount && r.closed >= Math.min(now-86400000, start ?? Infinity));
  const observed = r => r.closed + Number(!!r.closedSubMs) <= now;
  const losses = selected.filter(r => r.complete && observed(r) && r.closed >= now-86400000 && decimal(r.net) < 0n);
  const today = start == null ? [] : selected.filter(r => r.closed >= start);
  const targets = new Set(losses);
  if (basis !== 'posted-cashflows') for (const p of today) if (p.complete && observed(p)) targets.add(p);
  // A profitable or break-even close also changes the account. Verify the
  // newest one even when only the loss cooldown is enabled. An incomplete
  // summary can require a newer state, but cannot date a fresh observation.
  let frontier = null, ordered = true;
  for (const row of selected) {
    const key = row.closeKey;
    if (!observed(row) || !uint(key?.slot) || !uint(key.slotIndex) || !uint(key.eventIndex)) ordered = false;
    else if (!frontier || byCoordinate(key,frontier.closeKey)>0) frontier = row;
  }
  if (frontier?.complete) targets.add(frontier);
  const { positions } = await phoenixImport(account,index,[...targets],{ fetcher,liveCooldown:true,scan:guardPages });
  const byId = new Map(positions.map(p => [p.nativeId,p]));
  const coherent = r => r.complete && observed(r) && decimal(r.gross) - decimal(r.totalFees) + decimal(r.funding) === decimal(r.net);
  // The verified close key already covers every fill in this lifecycle.
  let lastClose = null;
  for (const row of targets) {
    if (byId.has(row.id)) lastClose = latestPhoenixReceipt(lastClose,row.closed,row.closeKey);
  }
  const historySource = receiptClock(lastClose);
  const result = { historySource, stateCoverageKnown:ordered, latestCloseKey:frontier?.closeKey,
    closes:positions.map(p => ({ time:p.closedAt + Number(!!p.closedAfterMs),pnl:p.netExact })),
    closesComplete:!missingPage && losses.every(p => byId.has(p.id)) && selected.every(coherent),
    cashflows:[], dailyComplete:false,
    coverage:tr('Phoenixの指定サブ口座の全市場を照合（1 USDC＝1 USDの仮定）。','Phoenix markets in the selected subaccount, assuming 1 USDC = 1 USD.'),
    dailyReason:tr('Phoenixの全市場の建玉・約定・受払の連続性を確認できません。','Phoenix position, fill or cash history is incomplete.') };
  if (start == null || missingPage) return result;
  if (basis === 'posted-cashflows') {
    const witnessed = [];
    let day;
    try {
      day = {dailyReason:undefined,...await posted(account,index,subaccount,fetcher,now,start,today,lastClose,witnessed)};
    } catch (error) {
      day = {dailyReason:error.message};
    }
    // Even an incomplete cash reconciliation can observe a newer state or two
    // conflicting versions of one state. Keep that bound for the order read.
    witnessed.sort((a,b) => b.slot-a.slot || b.slotIndex-a.slotIndex);
    const latest = witnessed[0];
    if (latest && witnessed.some(p => p.slot === latest.slot && p.slotIndex === latest.slotIndex && p.stateDigest !== latest.stateDigest))
      latest.conflicted = true;
    return {...result,...day,balanceSnapshot:latest};
  }
  if (!today.every(r => coherent(r) && byId.has(r.id))) return result;
  const cashflows = today.toReversed().map((r,i,ordered) => {
    const prev = ordered[i-1];
    const tied = prev && prev.closed === r.closed && prev.closedSubMs === r.closedSubMs &&
      byId.get(prev.id).events.at(-1).id === byId.get(r.id).events.at(-1).id;
    return {time:r.closed,amount:byId.get(r.id).netExact,sequence:tied ? null : i};
  });
  return { ...result,dailyComplete:true,cashflows,dailyReason:undefined };
}
