import { isOrderAsset } from './markets.js';
// A reconciliation of supplied account statements. No venue liquidation rule
// or mark-to-market PnL formula is inferred from an account balance.
import { decimal, numeric, textAmount, UNIT } from './decimal.js';
import { tr } from './i18n.js';

export const crossMarket = (venue,symbol) => ['bulk','pacifica','phoenix'].includes(venue) && isOrderAsset(symbol);
const time = n => Number.isSafeInteger(n) && n > 0 && n <= 8.64e15;
const ref = s => typeof s === 'string' && s.length > 0 && s.length <= 200 && s.trim() === s;
const amount = s => typeof s === 'string' && /^-?(?:0|[1-9]\d{0,19})(?:\.\d{1,20})?$/.test(s) ? decimal(s) : null;
const positive = s => amount(s) > 0n;
const unsigned = s => amount(s) !== null && amount(s) >= 0n;
const direction = s => ['long','short'].includes(s);
const scale = 10n ** 10n;
const key = (...args) => JSON.stringify(args.map(String));

export function crossArchive(a,venue,symbol) {
  if (!crossMarket(venue,symbol) || a.venue !== venue || a.symbol !== symbol ||
      a.quote !== (venue === 'bulk' ? 'USD' : 'USDC') || !ref(a.source) ||
      !Array.isArray(a.positions) || a.positions.length > 10000)
    throw Error(tr('市場・取引通貨と口座資料の取得元を確認してください。','Check the market, quote currency and account source.'));
  const positions = new Map(), accounts = new Set(), ids = new Set();
  let total = 0;
  for (const p of a.positions) {
    if (!time(p?.entryTime) || p.entryTime % 300000 || !direction(p.side) || !positive(p.sizeUsd) ||
        p.mode !== 'cross' || !ref(p.account) || !ref(p.position) ||
        !Array.isArray(p.periods) || (total += p.periods.length) > 100000)
      throw Error(tr('クロス口座の識別子・方向・元本・時刻を確認してください。','Check cross account and position IDs, side, notional and timestamps.'));
    const k = key(p.entryTime,p.side,amount(p.sizeUsd)/scale), id = key(p.account,p.position), at = key(p.account,p.entryTime);
    if (positions.has(k) || accounts.has(at) || ids.has(id))
      throw Error(tr('同じ局面・口座または建玉の記録が重複しています。','Duplicate scenario, account snapshot or position.'));
    positions.set(k,p);
    accounts.add(at);
    ids.add(id);
  }
  return {version:2, source:a.source, quote:a.quote, symbol, positions};
}

// A period represents every update with identical balances and mark. A
// change of ANY leg, FX rate or risk parameter requires a new period.
function snapshot(row,p,archive) {
  if (row.account !== p.account || row.complete !== true || !ref(row.source) || !ref(row.rules) ||
      !time(row.effectiveFrom) || row.effectiveFrom > row.from || !time(row.effectiveUntil) || row.effectiveUntil < row.until ||
      !positive(row.usdPerUnit) || (archive.quote === 'USD' ? amount(row.usdPerUnit) !== UNIT : !ref(row.fxSource)) ||
      amount(row.collateralUsd) === null || amount(row.equityUsd) === null || !unsigned(row.maintenanceUsd) ||
      !unsigned(row.initialUsd) || amount(row.initialUsd) < amount(row.maintenanceUsd) ||
      !positive(row.grossUsd) || !Array.isArray(row.legs) || row.legs.length !== row.positionCount) return null;
  const seen = new Set();
  let target, pnl = 0n, maintenance = 0n, gross = 0n;
  for (const leg of row.legs) {
    if (!ref(leg?.id) || seen.has(leg.id) || !ref(leg.symbol) || !direction(leg.side) ||
        leg.at !== row.from || leg.account !== p.account || !positive(leg.notionalUsd) ||
        amount(leg.pnlUsd) === null || !unsigned(leg.maintenanceUsd)) return null;
    seen.add(leg.id);
    pnl += amount(leg.pnlUsd);
    maintenance += amount(leg.maintenanceUsd);
    gross += amount(leg.notionalUsd);
    if (leg.id === p.position) target = leg;
  }
  if (!target || target.symbol !== archive.symbol || target.side !== p.side ||
      !positive(target.mark) || !positive(target.quantity) ||
      amount(target.quantity) * amount(target.mark) * amount(row.usdPerUnit) !== amount(target.notionalUsd) * UNIT * UNIT ||
      gross !== amount(row.grossUsd) || amount(row.collateralUsd) + pnl !== amount(row.equityUsd) ||
      maintenance !== amount(row.maintenanceUsd)) return null;
  const equity = amount(row.equityUsd);
  return {at:row.from, quantity:target.quantity, mark:target.mark, collateral:row.collateralUsd, initial:row.initialUsd,
    equity:row.equityUsd, maintenance:row.maintenanceUsd, gap:textAmount(equity-maintenance),
    otherPnl:textAmount(pnl-amount(target.pnlUsd)), otherMaintenance:textAmount(maintenance-amount(target.maintenanceUsd)),
    leverage:equity > 0n ? textAmount(gross*UNIT/equity) : null};
}

function transition(row,p,before,after,conflicts) {
  const event = row.receipt;
  if (row.positionChange === 'none') return event === undefined && (!before || amount(before.quantity) === amount(after.quantity));
  return row.positionChange === 'partialLiquidation' && before && ref(event?.id) && !conflicts.has(event.id) &&
    event.account === p.account && event.position === p.position && event.at === row.from &&
    amount(event.beforeQuantity) === amount(before.quantity) && amount(event.afterQuantity) === amount(after.quantity) &&
    amount(after.quantity) < amount(before.quantity) && unsigned(event.feeUsd) && ref(event.source);
}

function inspect(p,archive,draft,asOf,conflicts) {
  const missing = {outcome:'missing'};
  if (!p || !positive(p.entryPrice) || !['time','bracket'].includes(draft.exitMode)) return missing;
  const duration = draft.holdMinutes*60_000, end = p.entryTime+duration, percent = 100n*UNIT;
  if (!time(duration) || duration > 86_400_000 || !time(end)) return missing;
  const widths = draft.exitMode === 'bracket' ? [draft.targetPct,draft.stopPct].map(v=>numeric(v) && decimal(v,{exact:true})) : [];
  if (widths.some(v=>!v || v < 0n || v >= percent)) return missing;

  let cursor = p.entryTime, sequence, opening, previous, first;
  const partials = [];
  for (const row of p.periods) {
    if (time(row?.knownAt) && row.knownAt > asOf) continue;
    if (!time(row?.knownAt) || row.from !== cursor || !time(row.until) || row.until <= cursor ||
        row.knownAt < row.until || !Number.isSafeInteger(row.sequence) || row.sequence < 0 ||
        (sequence !== undefined && row.sequence !== sequence+1)) return missing;
    const now = snapshot(row,p,archive);
    if (!now || !transition(row,p,previous,now,conflicts)) return missing;
    if (!opening) {
      if (amount(p.entryPrice)*amount(now.quantity)*amount(row.usdPerUnit) !== amount(p.sizeUsd)*UNIT*UNIT) return missing;
      opening = now;
    }
    if (cursor < end) {
      const events = [];
      const equity = amount(now.equity), required = amount(now.maintenance);
      if (opening === now && equity < amount(now.initial)) events.push('openingShortfall');
      else if (equity < required) events.push('below');
      else if (equity === required || (opening === now && equity === amount(now.initial))) events.push('boundary');
      if (widths.length) {
        const entry = amount(p.entryPrice), delta = (p.side === 'long' ? 1n : -1n)*(amount(now.mark)-entry)*percent;
        if (delta >= entry*widths[0]) events.push('observedTarget');
        if (-delta >= entry*widths[1]) events.push('observedStop');
      }
      if (row.positionChange === 'partialLiquidation') {
        events.push('partial');
        partials.push({before:previous,after:now,fee:row.receipt.feeUsd});
      }
      if (!first && events.length) first = {outcome:events.length > 1 ? 'ambiguous' : events[0], event:now};
      if (!first && row.until >= end) first = {outcome:'observed',event:now};
    }
    previous = now;
    sequence = row.sequence;
    cursor = row.until;
  }
  // A complete prefix can establish the first event, never a normal exit.
  return first ? {...first,opening,partials} : missing;
}

export function replayCross(archive,entries,draft,asOf,sizes) {
  const seen = new Set(), conflicts = new Set();
  for (const p of archive.positions.values()) for (const row of p.periods) {
    const id = row?.receipt?.id;
    if (!ref(id) || (time(row.knownAt) && row.knownAt > asOf)) continue;
    if (seen.has(id)) conflicts.add(id);
    seen.add(id);
  }
  const counts = [{},{}], observations = [];
  let paired = 0;
  for (const entry of entries) {
    const pair = sizes.map(size=>inspect(archive.positions.get(key(entry,draft.side,size)),archive,draft,asOf,conflicts));
    if (pair.every(r=>r.opening)) paired++;
    pair.forEach((r,i)=>{
      counts[i][r.outcome] = (counts[i][r.outcome] || 0)+1;
      if (r.opening) observations.push({...r,index:i});
    });
  }
  return { counts, observations, paired, total:entries.length, matched:0 };
}
