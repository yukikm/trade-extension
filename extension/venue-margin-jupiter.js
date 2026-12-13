// Reconcile the historical JLP liquidation-price example with independent
// recorded prices. A matching example is not proof of a keeper execution.
import { textAmount, UNIT } from './decimal.js';
import { jupiterMints } from './markets.js';

const revision = '630cfd72cad499f45453a53383d7ac6d3e09e022';
const custodies = {
  SOL:'7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz',
  BTC:'5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm',
  ETH:'AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn',
  USDC:'G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa',
  USDT:'4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk',
};
const max64 = (1n << 64n)-1n, max128 = (1n << 128n)-1n, bps = 10_000n;
const dollars = n => textAmount(n,6);
const ref = s => typeof s === 'string' && s.length > 0 && s.length <= 200 && s.trim() === s;
const uint = (s,max=max64) => {
  if (typeof s !== 'string' || !/^(?:0|[1-9]\d{0,38})$/.test(s)) return null;
  const n = BigInt(s);
  return n <= max ? n : null;
};

export function jupiterModel(a) {
  return Object.hasOwn(jupiterMints, a.symbol) && Object.hasOwn(custodies, a.symbol) && a.program === 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu' &&
    a.pool === '5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq' && a.custody === custodies[a.symbol] &&
    a.modelRevision === revision;
}

// The shared replay key uses USD20. Jupiter Position.price and .sizeUsd
// use integer micro-USD. Keep all fee and trigger calculations at this scale.
export function jupiterSize(p,symbol) {
  const collateral = p.side === 'long' ? p.collateral === symbol : ['USDC','USDT'].includes(p.collateral);
  if (!collateral || !Object.hasOwn(custodies, p.collateral) || p.collateralCustody !== custodies[p.collateral] || !ref(p.position)) return null;
  return (uint(p.sizeUsd) ?? 0n) * 10n**14n;
}

// A finalized market state is common to all trade sizes. Compare only
// evidence published by the cutoff. A later correction cannot leak back.
export function jupiterConflicts(positions,asOf) {
  const bySlot = new Map(), byRate = new Map(), byOracle = new Map(), conflicts = new Set();
  function compare(map,key,position,fields) {
    if (!map.has(key)) map.set(key,{fields,positions:[],conflict:false});
    const group = map.get(key);
    group.positions.push(position);
    if (fields.some((v,i)=>group.fields[i] !== v)) group.conflict = true;
  }
  for (const position of positions.values()) {
    for (const r of position.periods) {
      if (!Number.isSafeInteger(r?.knownAt) || r.knownAt > asOf || !Number.isSafeInteger(r.slot)) continue;
      compare(bySlot,r.slot,position,[r.oracleAt,r.oraclePrice,r.maxPriceAgeSec,r.maxLeverage,r.tradeImpactFeeScalar,
        r.decreasePositionBps,r.bufferFeeFactor]);
      compare(byRate,r.slot+'/'+position.collateral,position,[r.cumulativeInterestRate]);
      // A single archive covers one market custody. A publication can span
      // several slots and be cited by different records, but its price
      // must agree for every position, just as in snapshot() below.
      if (Number.isSafeInteger(r.oracleAt) && r.oracleAt > 0)
        compare(byOracle,r.oracleAt,position,[r.oraclePrice]);
    }
  }
  for (const map of [bySlot,byRate,byOracle]) for (const group of map.values()) {
    if (group.conflict) for (const p of group.positions) conflicts.add(p);
  }
  return conflicts;
}

function snapshot(row,p,previous) {
  const leverage = uint(row.maxLeverage), scalar = uint(row.tradeImpactFeeScalar), base = uint(row.decreasePositionBps);
  const rate = uint(row.cumulativeInterestRate,max128), mark = uint(row.oraclePrice);
  // Never substitute the linear example for a time-varying impact buffer.
  if (!leverage || leverage < bps || !scalar || base === null || row.bufferFeeFactor !== '0' ||
      rate === null || rate < previous.rate || !mark || !ref(row.rules) || !ref(row.oracleSource) ||
      !ref(row.liquidationPriceSource) || row.position !== p.id || row.positionChange !== 'none' ||
      row.receipt !== undefined || row.low !== undefined || row.high !== undefined ||
      !Number.isSafeInteger(row.sequence) || row.sequence < 0 ||
      (previous.sequence !== undefined && row.sequence !== previous.sequence+1) ||
      !Number.isSafeInteger(row.oracleAt) || row.oracleAt <= 0 || row.oracleAt > row.from ||
      row.oracleAt < previous.oracleAt || (row.oracleAt === previous.oracleAt && mark !== previous.mark) ||
      !Number.isSafeInteger(row.maxPriceAgeSec) || row.maxPriceAgeSec <= 0 || row.maxPriceAgeSec > 0xffffffff ||
      row.until-row.oracleAt > row.maxPriceAgeSec*1000) return null;

  const impact = (p.size*bps + scalar-1n)/scalar;
  if (base+impact > bps || (rate-p.interest)*p.size > max128) return null;
  const close = p.size*(base+impact)/bps, borrow = (rate-p.interest)*p.size/1_000_000_000n;
  const maintenance = p.size*bps/leverage, required = maintenance+borrow+close;
  if (!maintenance || required > max64) return null;
  // Signed BigInt division rounds toward zero on either side of collateral.
  const threshold = p.entry + p.sign*((required-p.margin)*p.entry/p.size);
  if (threshold <= 0n || uint(row.liquidationPrice) !== threshold) return null;
  return {rate, mark, oracleAt:row.oracleAt, sequence:row.sequence, required, threshold,
    detail:{at:row.from, slot:row.slot, mark:dollars(mark), threshold:dollars(threshold), maintenance:dollars(maintenance),
      close:dollars(close), borrow:dollars(borrow), source:row.source, rules:row.rules}};
}

export function inspectJupiter(position,periods,deadline,widths) {
  const missing = {outcome:'missing'};
  const p = {id:position.position, sign:position.side === 'long' ? 1n : -1n, size:uint(position.sizeUsd),
    entry:uint(position.price), margin:uint(position.collateralUsd), interest:uint(position.cumulativeInterestSnapshot,max128)};
  const initial = uint(position.initialUsd);
  if (!p.entry || p.margin === null || p.interest === null || !initial || !ref(position.initialSource)) return missing;
  let previous = {rate:p.interest,oracleAt:0}, opening, first;
  for (const row of periods) {
    const state = snapshot(row,p,previous);
    if (!state) return missing;
    previous = state;
    if (!opening) {
      if (state.rate !== p.interest || initial < state.required) return missing;
      opening = state.detail;
    }
    // Keep validating later published records for contradictions, without
    // allowing a later mark to override the earliest observed condition.
    if (first || row.from >= deadline) continue;
    const events = [];
    if (row.from === position.entryTime && p.margin < initial) events.push('insufficient');
    else {
      if (p.sign*(state.mark-state.threshold) <= 0n) events.push('liquidatable');
      if (widths.length) {
        const move = p.sign*(state.mark-p.entry)*100n*UNIT;
        if (move >= p.entry*widths[0]) events.push('observedTarget');
        if (-move >= p.entry*widths[1]) events.push('observedStop');
      }
    }
    if (!events.length && row.until >= deadline) events.push('noThreshold');
    if (events.length) first = {outcome:events.length > 1 ? 'ambiguous' : events[0],event:state.detail};
  }
  return first ? {...first,opening,collateral:position.collateral,margin:dollars(p.margin),
    leverage:p.margin ? textAmount(p.size*UNIT/p.margin) : null, initial:dollars(initial), entry:dollars(p.entry)} : missing;
}
