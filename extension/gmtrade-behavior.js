import { decimal, numeric, textAmount } from './decimal.js';
import { compareGmtradeEvents } from './gmtrade-order.js';
import { gmtradeSettlement, gmtradeSymbol } from './gmtrade-settlement.js';

const network = new Set(['indexer','rpc']);
export const gmtradeBehaviorScope = p => JSON.stringify([
  p.account,p.subaccount,p.events?.[0]?.store,p.market,p.symbol,p.side,
  network.has(p.historySource) ? 'trade-events' : 'unverified-source',
]);

// This comparison uses only the four USD charges recorded on TradeEvents by
// final close. A later funding receipt cannot revise an earlier entry decision.
function describe(p) {
  const events = p.events ?? [], first = events[0], last = events.at(-1);
  const row = {position:p, first, last, openedAt:p.openedAt, closedAt:p.closedAt, net:null, size:null};
  if (!network.has(p.historySource)) return {...row,reason:'source'};
  if (p.symbol !== gmtradeSymbol(p.market) || !first || !last || p.account !== first.user ||
      p.side !== first.side || p.market !== first.market || p.openedAt !== first.time || p.closedAt !== last.time)
    return {...row,reason:'amount'};
  if (first.action === '新規' && numeric(first.beforeUsd) && decimal(first.beforeUsd) === 0n &&
      numeric(first.afterUsd) && decimal(first.afterUsd) > 0n) row.size = first.afterUsd;
  if (events.some(e => e.fees?.claimLong?.atoms !== '0' || e.fees?.claimShort?.atoms !== '0'))
    return {...row,reason:'cost'};
  const settlement = gmtradeSettlement(events,p.historySource);
  // A decrease can collect a different quantity or use secondary output.
  // Legacy settlements only totalled the nominal TradeEvent charges. Require
  // the reconciled debit total and its same-execution payment instruction.
  const needsProof = events.filter(e => !['新規','増玉'].includes(e.action) &&
    !(e.action === '担保等の変更' && e.fundingIncrease === true) &&
    numeric(e.fees?.funding?.atoms) && decimal(e.fees.funding.atoms) !== 0n);
  const missing = needsProof.find(e => !e.fundingPayment?.instruction || !numeric(settlement.knownCost) ||
    settlement.knownCost !== settlement.cost);
  if (missing) return {...row,reason:'cost',costEventId:missing.id,nominalFunding:missing.fees.funding};
  if (settlement.reason) return {...row,reason:['oracle','claim','payment','receipt_oracle'].includes(settlement.reason) ? 'cost' : 'amount'};
  if (!numeric(p.tradeCostExact) || decimal(p.tradeCostExact) !== decimal(settlement.cost)) return {...row,reason:'cost'};
  if (!numeric(p.tradeNetExact) || decimal(p.tradeNetExact) !== decimal(settlement.net)) return {...row,reason:'amount'};
  return {...row,net:settlement.net,reason:null};
}

function chainOrder(left,right) {
  if (!left || !right || !Number.isSafeInteger(left.slot) || !Number.isSafeInteger(right.slot)) return null;
  return compareGmtradeEvents(left,right);
}

// Search only completed lifecycles. Partial reductions and open positions
// have no closing result. Equal wall-clock timestamps need a chain coordinate.
function priorAt(current, times, closes, depth) {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi)/2);
    if (times[mid] <= current.openedAt) lo = mid+1; else hi = mid;
  }
  const prior = [];
  for (let i = lo-1; i >= 0 && prior.length < depth; i--) {
    const before = [], ambiguous = [];
    for (const row of closes.get(times[i])) {
      if (row === current) continue;
      const order = chainOrder(row.last,current.first);
      if (times[i] === current.openedAt) {
        if (order == null || order === 0) ambiguous.push(row);
        else if (order < 0) before.push(row);
      } else if (order != null && order >= 0) ambiguous.push(row);
      else before.push(row);
    }
    if (ambiguous.length) return {prior,uncertain:ambiguous,reason:'order'};
    while (before.length && prior.length < depth) {
      let latest = before[0];
      for (const row of before) if (chainOrder(latest.last,row.last) < 0) latest = row;
      const tied = before.filter(row => row !== latest && !(chainOrder(row.last,latest.last) < 0));
      if (tied.length) return {prior,uncertain:[latest,...tied],reason:'order'};
      prior.push(latest);
      before.splice(before.indexOf(latest),1);
    }
  }
  return {prior,uncertain:[],reason:prior.length === depth ? null : prior.length ? 'short' : 'first'};
}

const streakGroups = ['win','loss','mixed','flat','first','short','order','amount','cost','source'];
const behaviorGroups = ['raised','unchanged','quick','waited','flat','first','order','amount','cost','source'];
function groupRows(keys, rows, classify) {
  const groups = Object.fromEntries(keys.map(key => [key,{rows:[],total:null}]));
  for (const row of rows) groups[classify(row)].rows.push(row);
  for (const group of Object.values(groups)) {
    if (group.rows.length && group.rows.every(r=>r.current.net != null))
      group.total = textAmount(group.rows.reduce((sum,r)=>sum+decimal(r.current.net),0n));
  }
  return groups;
}

export function gmtradeBehavior({positions,sample=positions,scope,depth=2,waitMinutes=30}) {
  if (!Number.isInteger(depth) || depth < 2 || depth > 5 || !Number.isInteger(waitMinutes) || waitMinutes < 1 || waitMinutes > 1440)
    throw new RangeError('Invalid streak length or waiting time');
  const selected = scope ?? (sample.length && gmtradeBehaviorScope(sample[0]));
  const history = positions.filter(p=>p.native && p.venue==='gmtrade' && gmtradeBehaviorScope(p)===selected).map(describe);
  const byId = new Map(history.map(r=>[r.position.id,r]));
  const closes = Map.groupBy(history.filter(r=>Number.isSafeInteger(r.closedAt)), r=>r.closedAt);
  const times = [...closes.keys()].sort((a,b)=>a-b);
  const streak = [], entries = [];
  for (const p of sample) {
    const current = byId.get(p.id);
    if (!current) continue;
    const evidence = priorAt(current,times,closes,depth);
    streak.push({current,...evidence});
    const prior = evidence.prior.slice(0,1);
    entries.push({current,prior,reason:prior.length ? null : evidence.reason,uncertain:prior.length ? [] : evidence.uncertain});
  }
  const unavailable = row => row.current.reason || row.reason || row.prior.find(p=>p.reason)?.reason;
  return {
    streak:groupRows(streakGroups,streak,row=>{
      const hold = unavailable(row);
      if (hold) return hold;
      const values = row.prior.map(p=>decimal(p.net));
      if (values.some(n=>n===0n)) return 'flat';
      if (values.every(n=>n>0n)) return 'win';
      if (values.every(n=>n<0n)) return 'loss';
      return 'mixed';
    }),
    behavior:groupRows(behaviorGroups,entries,row=>{
      const hold = unavailable(row);
      if (hold) return hold;
      const [prior] = row.prior, net = decimal(prior.net);
      if (net === 0n) return 'flat';
      if (net < 0n) return row.current.openedAt-prior.closedAt < waitMinutes*60_000 ? 'quick' : 'waited';
      if (prior.size == null || row.current.size == null) return 'amount';
      return decimal(row.current.size) > decimal(prior.size) ? 'raised' : 'unchanged';
    }),
  };
}
