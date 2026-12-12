// GMTrade Store model, checked at the same fixed-point scale as gmsol-model.
// The imported archive supplies historical inputs; this module decides risk.
import { decimal, numeric, textAmount } from './decimal.js';
import { gmtradeSymbol } from './gmtrade-settlement.js';
import { gmtradeCollateralMints } from './native-cash-postings.js';
import { tr } from './i18n.js';
import { crossArchive, replayCross } from './venue-margin-cross.js';
import { inspectJupiter, jupiterConflicts, jupiterModel, jupiterSize } from './venue-margin-jupiter.js';

export const marginRevision = '15bedeb8be949184e248bd502a2d46b154176e0b';
const usd = 10n ** 20n, u128 = (1n << 128n) - 1n, i128 = u128 >> 1n;
const interval = 300_000;
const time = n => Number.isSafeInteger(n) && n > 0 && n <= 8.64e15;
const reference = s => typeof s === 'string' && s.trim().length > 0 && s.length <= 200;
function integer(s, signed = false) {
  if (typeof s !== 'string' || !(signed ? /^-?(?:0|[1-9]\d{0,38})$/ : /^(?:0|[1-9]\d{0,38})$/).test(s)) return null;
  const n = BigInt(s);
  return n <= (signed ? i128 : u128) && n >= (signed ? -i128-1n : 0n) ? n : null;
}
function money(raw) {
  return textAmount(raw,20);
}
function notionalUsd(value) {
  if (!numeric(value)) return null;
  const n = decimal(value,{exact:true});
  return n > 0n && n % (10n ** 10n) === 0n ? n / (10n ** 10n) : null;
}

// Verify every observation available at the cutoff, even after a terminal
// event. A later publication cannot revise an earlier as-of decision.
function consistentPeriods(periods, entryTime, deployment) {
  let cursor = entryTime, priorSlot = 0;
  for (const row of periods) {
    if (!row || row.from !== cursor || !time(row.until) || row.until <= cursor ||
        !time(row.knownAt) || row.knownAt < row.until || !time(row.slot) || row.slot <= priorSlot ||
        row.slot < deployment.fromSlot || row.slot > deployment.untilSlot || !reference(row.source) ||
        row.complete !== true || !time(row.effectiveFrom) || row.effectiveFrom > row.from ||
        !time(row.effectiveUntil) || row.effectiveUntil < row.until) return false;
    cursor = row.until;
    priorSlot = row.slot;
  }
  return true;
}

export function parseMarginArchive(text, venue, symbol) {
  if (text.length > 8 * 1024 * 1024) throw Error(tr('8 MiB以下の資料を選んでください。','Choose a file up to 8 MiB.'));
  const a = JSON.parse(text);
  if (a?.version === 2) return crossArchive(a,venue,symbol);
  const jupiter = venue === 'jupiter' && a?.version === 3;
  const supported = jupiter ? jupiterModel(a) : !!symbol && venue === 'gmtrade' && a?.version === 1 &&
      gmtradeSymbol(a.market) === symbol && gmtradeCollateralMints(a.market).includes(a.collateralMint) &&
      a.modelRevision === marginRevision && a.program === 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
  if (!supported || a.venue !== venue || a.symbol !== symbol || a.commitment !== 'finalized' ||
      !reference(a.source) || !time(a.deployment?.fromSlot) || !time(a.deployment.untilSlot) ||
      a.deployment.fromSlot > a.deployment.untilSlot || !reference(a.deployment.source) || !Array.isArray(a.positions) || a.positions.length > 10000)
    throw Error(tr('市場・担保・対応するモデル版を確認できません。','Cannot verify the market, collateral or model revision.'));
  const positions = new Map(), ids = new Set();
  let total = 0;
  for (const p of a.positions) {
    const size = jupiter && p ? jupiterSize(p,symbol) : integer(p?.sizeUsd);
    if (!time(p?.entryTime) || p.entryTime % interval || !['long','short'].includes(p.side) || !size ||
        !Array.isArray(p.periods) || (total += p.periods.length) > 100000)
      throw Error(tr('建玉の時刻・方向・元本・記録数を確認してください。','Check opening time, side, notional and observation count.'));
    const key = [p.entryTime,p.side,size].join('/');
    if (positions.has(key) || (jupiter && ids.has(p.position))) throw Error(tr('同じ建玉条件の資料が重複しています。','Duplicate position evidence for the same scenario.'));
    if (jupiter) ids.add(p.position);
    positions.set(key, p);
  }
  return { version:a.version, symbol, market:a.market, collateralMint:a.collateralMint, source:a.source, deployment:a.deployment, positions };
}

// Each constant-state period contains both extremes of the directional oracle:
// the minimum component of each oracle quote for a long, the maximum for a short.
// Borrow/funding costs, impact, collateral conversion, risk params and pool cap
// must be constant over the period. A change requires its own interval.
function terms(row) {
  const names = ['collateralAmount','collateralMinPrice','closeCostAmount','liquidationFeeAmount',
    'minCollateralUsd','openingFactor','liquidationFactor','low','high','cappedImpactUsd','poolPnlUsd','cappedPoolPnlUsd'];
  const n = {};
  for (const name of names) {
    n[name] = integer(row[name], ['cappedImpactUsd','poolPnlUsd','cappedPoolPnlUsd'].includes(name));
    if (n[name] === null) return null;
  }
  if (!n.collateralMinPrice || !n.low || n.low > n.high || n.openingFactor > usd ||
      n.liquidationFactor > n.openingFactor || n.cappedImpactUsd > 0n ||
      (n.cappedPoolPnlUsd !== n.poolPnlUsd &&
        (n.poolPnlUsd <= 0n || n.cappedPoolPnlUsd < 0n || n.cappedPoolPnlUsd > n.poolPnlUsd))) return null;
  return n;
}
function collateralAt(mark, state, size, qty, sign) {
  const positionValue = mark * qty;
  const collateral = state.collateralAmount * state.collateralMinPrice;
  const closingCost = state.closeCostAmount * state.collateralMinPrice;
  if (positionValue > i128 || collateral > i128 || closingCost > i128 || size > i128) return null;
  let pnl = sign * (positionValue - size);
  if (pnl > 0n && state.cappedPoolPnlUsd !== state.poolPnlUsd) pnl = pnl * state.cappedPoolPnlUsd / state.poolPnlUsd;
  const remaining = collateral + pnl + state.cappedImpactUsd - closingCost;
  return remaining >= -i128-1n && remaining <= i128 ? remaining : null;
}
function insufficient(value, size, factor, minimum) {
  return value <= 0n || value < minimum || value < size * factor / usd;
}

function replayPosition(position, draft, asOf, {deployment,symbol,version}) {
  if (!position) return { outcome:'missing' };
  if (position.mode !== 'isolated') return { outcome:'account' };
  const {entryTime} = position;
  // An undated observation is missing evidence, not a future publication.
  const periods = position.periods.filter(row => !time(row?.knownAt) || row.knownAt <= asOf);
  if (!consistentPeriods(periods, entryTime, deployment)) return { outcome:'missing' };
  const duration = draft.holdMinutes * 60000, deadline = entryTime + duration;
  if (!time(duration) || duration > 86_400_000 || !time(deadline) ||
      !['time','bracket'].includes(draft.exitMode)) return { outcome:'missing' };
  const bracket = draft.exitMode === 'bracket';
  const percent = 100n * (10n ** 30n);
  const widths = bracket ? [draft.targetPct,draft.stopPct].map(v => numeric(v) && decimal(v,{exact:true})) : [];
  if (bracket && widths.some(v => !v || v < 0n || v >= percent)) return { outcome:'missing' };
  if (version === 3) return inspectJupiter(position,periods,deadline,widths);
  const size = integer(position.sizeUsd), qty = integer(position.sizeInTokens);
  const entryOracle = integer(position.entryOraclePrice);
  const sign = draft.side === 'long' ? 1n : -1n;
  if (!qty || !entryOracle || !size) return { outcome:'missing' };
  let summary;
  for (const row of periods) {
    // A coarse observation that straddles the deadline cannot put its extrema on either side.
    if (row.until > deadline) return { outcome:'missing' };
    if (row.positionChange === 'partialLiquidation') {
      const remaining = integer(row.remainingSizeInTokens);
      return { outcome:reference(row.receipt) && remaining > 0n && remaining < qty ? 'partial' : 'missing' };
    }
    if (row.positionChange !== 'none') return { outcome:'missing' };
    const state = terms(row);
    if (!state || state.liquidationFeeAmount * state.collateralMinPrice > u128) return { outcome:'missing' };
    // BTC/ETH index units have no verified conversion to whole coins. Require
    // independent native values at both extremes, never a wrapped mint divisor.
    if (symbol !== 'SOL' && (!reference(row.indexValueSource) ||
        integer(row.lowValueUsd) !== state.low * qty || integer(row.highValueUsd) !== state.high * qty))
      return { outcome:'missing' };
    if (row.from === entryTime) {
      if (entryOracle < state.low || entryOracle > state.high) return { outcome:'missing' };
      const collateral = state.collateralAmount * state.collateralMinPrice;
      const opening = collateralAt(entryOracle,state,size,qty,sign);
      const openInterestFactor = integer(row.openInterestFactor), minSize = integer(row.minPositionSizeUsd);
      if (opening === null || openInterestFactor === null || openInterestFactor > usd || minSize === null) return { outcome:'missing' };
      const maintenance = size*state.liquidationFactor/usd;
      summary = { at:entryTime, collateral:money(collateral), leverage:collateral ? money(size*usd/collateral) : null,
        maintenance:money(maintenance > state.minCollateralUsd ? maintenance : state.minCollateralUsd), fee:money(state.liquidationFeeAmount*state.collateralMinPrice) };
      if (size < minSize || collateral < size * openInterestFactor / usd ||
          insufficient(opening,size,state.openingFactor,state.minCollateralUsd)) return { outcome:'insufficient', summary };
    }
    const worst = sign > 0n ? state.low : state.high;
    const best = sign > 0n ? state.high : state.low;
    const remaining = collateralAt(worst,state,size,qty,sign);
    if (remaining === null) return { outcome:'missing' };
    const events = [];
    if (insufficient(remaining,size,state.liquidationFactor,state.minCollateralUsd)) events.push('liquidatable');
    if (bracket) {
      if (sign*(best-entryOracle)*percent >= entryOracle*widths[0]) events.push('target');
      if (sign*(entryOracle-worst)*percent >= entryOracle*widths[1]) events.push('stop');
    }
    if (events.length > 1) return { outcome:'ambiguous', summary };
    if (events.length) return { outcome:events[0], summary, from:row.from, until:row.until,
      liquidationFee:money(state.liquidationFeeAmount*state.collateralMinPrice) };
    if (row.until === deadline) return { outcome:'normal', summary };
  }
  return { outcome:'missing' };
}

export function replayMargin(archive, entries, draft, asOf) {
  const sizes = [draft.notional,draft.compareNotional].map(notionalUsd);
  if (!archive || !time(asOf) || sizes.some(v => !v) || sizes[0] === sizes[1] || !['long','short'].includes(draft.side)) return null;
  if (archive.version === 2) return replayCross(archive,entries,draft,asOf,sizes);
  const conflicts = archive.version === 3 ? jupiterConflicts(archive.positions,asOf) : null;
  const counts = [{},{}], examples = [], observations = [];
  let matched = 0, paired = 0;
  for (const entry of entries) {
    const pair = sizes.map(size => {
      const position = archive.positions.get([entry,draft.side,size].join('/'));
      return conflicts?.has(position) ? {outcome:'missing'} : replayPosition(position,draft,asOf,archive);
    });
    if (pair.every(result => result.opening)) paired++;
    if (pair.every(result => ['normal','target','stop','liquidatable'].includes(result.outcome))) matched++;
    pair.forEach((r,i) => {
      counts[i][r.outcome] = (counts[i][r.outcome] || 0) + 1;
      if (r.opening) observations.push({...r,index:i});
      if (r.summary && !examples[i]) examples[i] = { ...r.summary, fee:r.liquidationFee ?? r.summary.fee };
    });
  }
  if (archive.version === 3) return { counts, observations, paired, matched:0, total:entries.length };
  return { counts, examples, matched, total:entries.length };
}
