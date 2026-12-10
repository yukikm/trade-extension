// Replay #19 receipts from the entire selected account. Evaluate an entry
// before its own atomic receipt, keeping independent same-time receipts tied.
import { cashPostings } from './cash-postings.js';
import { postingDayEvidence } from './guard-postings.js';
import { dayBounds } from './daily-pnl.js';
import { cashStreams, prefixBounds } from './guard-cash-order.js';
import { decimal, textAmount } from './decimal.js';
import { compareGmtradeEvents } from './gmtrade-order.js';
import { comparePhoenixEvents } from './phoenix-overlap.js';

const clear = {status:'clear'}, tie = {status:'tie'}, missing = {status:'missing'};
const sourceKey = (symbol,type,scope,id) => JSON.stringify([symbol,type,scope ?? null,id]);

function sourceSequence(transactions, venue) {
  if (transactions.length <= 1) return transactions;
  if (transactions.some(t => t.clicked || !t.source)) return null;
  const sources = transactions.map(t => t.source);
  if (sources.every(s => Number.isSafeInteger(s.accountSequence)) &&
      new Set(sources.map(s=>s.accountSequence)).size === sources.length)
    return transactions.sort((a,b)=>a.source.accountSequence-b.source.accountSequence);
  if (transactions.every(t => t.stream != null && t.stream === transactions[0].stream && Number.isSafeInteger(t.streamOrder)) &&
      new Set(transactions.map(t => t.streamOrder)).size === transactions.length)
    return transactions.sort((a,b) => a.streamOrder - b.streamOrder);
  if (sources.every(s => s.symbol && s.symbol === sources[0].symbol && Number.isSafeInteger(s.sourceOrder)) &&
      new Set(sources.map(s=>s.sourceOrder)).size === sources.length)
    return transactions.sort((a,b)=>a.source.sourceOrder-b.source.sourceOrder);
  if (venue === 'phoenix' && sources.every(s => s.sourceType === venue && /^\d+\/\d+\/\d+$/.test(s.sourceId))) {
    try {
      const cmp = (a,b) => comparePhoenixEvents({id:a.source.sourceId},{id:b.source.sourceId});
      const sorted = transactions.sort(cmp);
      return sorted.slice(1).every((t,i)=>cmp(sorted[i],t) < 0) ? sorted : null;
    } catch { return null; }
  }
  if (venue === 'gmtrade' && transactions.every(t => t.chain && Number.isSafeInteger(t.chain.slot))) {
    const sorted = transactions.sort((a,b)=>compareGmtradeEvents(a.chain,b.chain) ?? 0);
    // Disjoint RPC transactions within one slot do not establish a total order.
    if (sorted.slice(1).every((t,i)=>compareGmtradeEvents(sorted[i].chain,t.chain) < 0)) return sorted;
  }
  return null;
}

function replayDay(day, venue, chains, limit) {
  const {dailyComplete,cashflows} = postingDayEvidence(day.receipts,day.start,day.end,{sources:true});
  const stamps = new Map();
  function transaction(time, subMs, key) {
    const when = JSON.stringify([time,subMs]);
    if (!stamps.has(when)) stamps.set(when,{time,subMs,rows:new Map()});
    const rows = stamps.get(when).rows;
    if (!rows.has(key)) rows.set(key,{amount:0n,checks:[],chain:chains.get(key)});
    return rows.get(key);
  }
  for (const flow of cashflows) {
    const key = sourceKey(flow.symbol,flow.sourceType,flow.idScope,flow.sourceId);
    const tx = transaction(flow.time,flow.subMs ?? '',key);
    tx.source = flow;
    tx.stream = flow.stream;
    tx.streamOrder = flow.streamOrder;
    tx.amount = flow.amount == null ? null : decimal(flow.amount);
  }
  for (const {check,position} of day.checks) {
    const {event,clicked,fillEvent} = check;
    const fill = fillEvent ?? event;
    const source = {symbol:position.symbol,sourceType:position.native ? venue : fill.type,idScope:fill.idScope,sourceId:fill.id,sourceOrder:fill.sourceOrder};
    const sameInstant = event.time === fill.time && (event.subMs ?? '') === (fill.subMs ?? '');
    const key = (!clicked || sameInstant) && fill.id != null ? sourceKey(source.symbol,source.sourceType,source.idScope,source.sourceId) : check;
    const tx = transaction(event.time,event.subMs ?? '',key);
    tx.checks.push(check);
    tx.source ??= source;
    tx.clicked ||= !!clicked;
    if (clicked) tx.stream = null;
  }
  let balance = 0n, state = dailyComplete ? clear : missing;
  for (const stamp of [...stamps.values()].sort((a,b)=>a.time-b.time || a.subMs.localeCompare(b.subMs))) {
    const rows = [...stamp.rows.values()], ordered = sourceSequence(rows,venue);
    const hit = () => ({status:'hit',time:stamp.time,subMs:stamp.subMs,amount:textAmount(balance)});
    if (ordered) {
      for (const tx of ordered) {
        for (const check of tx.checks) check.daily = state;
        if (state === missing || state.status === 'hit') continue;
        if (tx.amount == null) state = missing;
        else {
          balance += tx.amount;
          if (balance <= -limit) state = hit();
        }
      }
      continue;
    }
    const gaps = rows.filter(r=>r.amount == null).length;
    if (state === missing || state.status === 'hit' || gaps) {
      const negative = rows.reduce((sum,tx) => sum + (tx.amount < 0n ? tx.amount : 0n),0n);
      for (const tx of rows) {
        const couldHit = gaps > Number(tx.amount == null) || balance + negative - (tx.amount < 0n ? tx.amount : 0n) <= -limit;
        for (const check of tx.checks) check.daily = state === clear && couldHit ? tie : state;
      }
      if (gaps && state.status !== 'hit') state = missing;
      continue;
    }
    const bounds = prefixBounds(cashStreams(rows),balance+limit);
    // The arrival time is established even if the first crossing amount
    // depends on the interleaving.
    const crossing = {status:'hit',time:stamp.time,subMs:stamp.subMs,amount:null};
    for (const tx of rows) {
      for (const check of tx.checks) check.daily = tx.mustHitBefore ? crossing : tx.canHitBefore && state === clear ? tie : state;
    }
    if (balance + bounds.best <= -limit) state = crossing;
    else if (balance + bounds.worst <= -limit) state = tie;
    balance += bounds.total;
  }
}

export function applyPostedReplay(records, payments, results, limit, calendar, zone) {
  const days = new Map(), chains = new Map();
  for (const position of records) {
    if (position.native && position.venue === 'gmtrade') for (const e of position.events)
      chains.set(sourceKey(position.symbol,position.venue,null,e.id),e);
    for (const check of results.get(position) ?? []) {
      const day = calendar.format(check.event.time);
      if (!days.has(day)) {
        const [start,end] = dayBounds(check.event.time,zone);
        days.set(day,{start,end,checks:[],receipts:[]});
      }
      days.get(day).checks.push({check,position});
    }
  }
  if (!days.size) return;
  const orderedDays = [...days.values()].sort((a,b)=>a.start-b.start);
  for (const row of cashPostings(records,payments)) {
    if (row.postedAt != null) {
      if (Number.isSafeInteger(row.postedAt)) days.get(calendar.format(row.postedAt))?.receipts.push(row);
    } else {
      const claim = row.reason === 'unverified_claim';
      const start = claim ? row.observedAt ?? row.intervalStart : row.intervalStart;
      const end = claim ? null : row.intervalEnd;
      // Preserve the earliest possible instant on every affected local day.
      // A receipt without a posting time cannot inherit a source's fill order.
      let low = 0, high = orderedDays.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (orderedDays[mid].end <= (start ?? -Infinity)) low = mid + 1;
        else high = mid;
      }
      for (let i = low; i < orderedDays.length; i++) {
        const day = orderedDays[i];
        if ((end ?? Infinity) < day.start) break;
        day.receipts.push({...row,intervalStart:start,intervalEnd:end,sourceType:'unverified-time',sourceOrder:null,accountSequence:null});
      }
    }
  }
  for (const day of days.values()) replayDay(day,records[0].venue,chains,limit);
}
