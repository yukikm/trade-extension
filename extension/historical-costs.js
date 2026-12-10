import { decimal, numeric, textAmount, UNIT } from './decimal.js';
import { gmtradeSymbol } from './gmtrade-settlement.js';
import { isOrderAsset, jupiterMints } from './markets.js';
import { tr } from './i18n.js';

const venues = ['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade'];
const hour = 3_600_000n;
const time = n => Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15;
const plain = s => typeof s === 'string' && s.length > 0 && s.length <= 160 && s.trim() === s && !/[\u0000-\u001f]/u.test(s);
const currency = s => typeof s === 'string' && /^[A-Z][A-Z0-9._-]{0,15}$/.test(s);
const amount = s => typeof s === 'string' && numeric(s) && decimal(s, { exact: true }) != null;
const terms = r => r && ['published', 'estimated'].includes(r.basis) && plain(r.source) &&
  currency(r.currency) && amount(r.perUsd) && typeof r.inPrice === 'boolean';
export const maxCostFileBytes = 1024 * 1024;

function invalid() {
  throw new RangeError(tr('費用資料の版・対象市場・有効期間・明細・換算レートを確認してください。',
    'Check the version, market, effective intervals, cash flows and exchange rates in the cost file.'));
}

// A schedule describes a named product and fee tier for one side. Signed
// rates are native currency units per USD of the stated notional basis.
export function parseCostSchedule(text) {
  if (typeof text !== 'string' || text.length > maxCostFileBytes || new TextEncoder().encode(text).length > maxCostFileBytes) invalid();
  const s = JSON.parse(text);
  if (!s || s.version !== 1 || !venues.includes(s.venue) || !isOrderAsset(s.symbol) ||
      !['long', 'short'].includes(s.side) || !plain(s.scope) || !plain(s.source) ||
      !time(s.from) || !time(s.to) || s.from >= s.to ||
      !['before-trades', 'after-trades'].includes(s.fundingAtBoundary) ||
      ![s.rates, s.funding, s.fx].every(rows => Array.isArray(rows) && rows.length <= 4096)) invalid();
  const market = { bulk: s.symbol + '-USD', pacifica: s.symbol, phoenix: s.symbol, jupiter: jupiterMints[s.symbol] };
  if (s.venue === 'gmtrade' ? gmtradeSymbol(s.market) !== s.symbol : market[s.venue] !== s.market) invalid();
  const rates = { entry: [], exit: [], borrowing: [] };
  for (const r of s.rates) {
    if (!terms(r) || !Object.hasOwn(rates, r.kind) || !time(r.from) || !time(r.to) ||
        r.from < s.from || r.from >= r.to || r.to > s.to) invalid();
    rates[r.kind].push(r);
  }
  for (const rows of Object.values(rates)) {
    rows.sort((a, b) => a.from - b.from);
    if (rows.some((r, i) => i && r.from < rows[i - 1].to)) invalid();
  }
  const ids = new Set();
  for (const r of s.funding) {
    if (!terms(r) || !plain(r.id) || ids.has(r.id) || !time(r.at) || r.at < s.from || r.at >= s.to ||
        !['entry-notional', 'marked-notional'].includes(r.base) ||
        (r.base === 'marked-notional' && (!amount(r.markUsd) || decimal(r.markUsd) <= 0n))) invalid();
    ids.add(r.id);
  }
  const fx = new Map();
  for (const r of s.fx) {
    if (!r || !currency(r.currency) || !time(r.at) || !amount(r.usdPerUnit) || decimal(r.usdPerUnit) <= 0n ||
        !plain(r.source) || r.at < s.from || r.at > s.to || fx.has(r.currency + ':' + r.at)) invalid();
    fx.set(r.currency + ':' + r.at, r);
  }
  return { version: s.version, venue: s.venue, symbol: s.symbol, market: s.market, side: s.side, scope: s.scope,
    source: s.source, from: s.from, to: s.to, fundingAtBoundary: s.fundingAtBoundary, rates, funding: s.funding, fx };
}

// Store the validated terms once per plan. Replay details can then be expanded
// on demand without saving the same funding rows for every signal and size.
export function archiveCostSchedule(s) {
  if (!s?.rates) return null;
  const fields = (object, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(object,k)).map(k => [k,object[k]]));
  const rate = ['currency','source','perUsd','basis','inPrice'];
  return { ...fields(s,['version','venue','symbol','market','scope','side','source','from','to','fundingAtBoundary']),
    rates: Object.values(s.rates).flat().map(r => fields(r,[...rate,'kind','from','to'])),
    funding: s.funding.map(r => fields(r,[...rate,'id','at','base','markUsd'])),
    fx: [...s.fx.values()].map(r => fields(r,['currency','at','usdPerUnit','source'])) };
}

export function expandReplayCosts(summary, schedule, entryTime, exitTime) {
  if (!schedule || !summary.inputs) return { ...summary, lines: [] };
  const { venue, symbol, side, market, usd, quantity, exitValue, missingQuoteFx, entryFx } = summary.inputs;
  const gross = Object.hasOwn(summary, 'grossNative') ? summary.grossNative : summary.gross;
  const result = historicalCosts(schedule, { venue, symbol, side, market,
    entries: [{ time: entryTime, usd: decimal(usd), quantity: quantity == null ? null : decimal(quantity) }],
    exitTime, exitValue: exitValue == null ? null : decimal(exitValue), gross: gross == null ? null : decimal(gross),
    grossCurrency: summary.grossCurrency, missingQuoteFx });
  return { ...result, entryFx };
}

const rateAt = (rates, at) => rates.find(r => r.from <= at && at < r.to);
const stringAmount = value => value == null ? null : textAmount(value);

export const quoteCurrency = venue => ['pacifica', 'phoenix'].includes(venue) ? 'USDC' : 'USD';

export function observedFx(schedule, currency, at) {
  if (currency === 'USD') return { currency, at, usdPerUnit: '1', source: 'USD' };
  const row = schedule?.fx?.get(currency + ':' + at);
  return row ? { currency, at, usdPerUnit: row.usdPerUnit, source: row.source } : null;
}

export function convertQuote(value, fx) {
  if (value === 0n) return 0n;
  return value != null && fx ? value * decimal(fx.usdPerUnit) / UNIT : null;
}

export function matchesCostSchedule(schedule, venue, symbol, side, market) {
  return schedule.venue === venue && schedule.symbol === symbol && schedule.side === side &&
    (venue === 'gmtrade' ? !!market && schedule.market === market : !market || schedule.market === market);
}

// Amount-dependent rates need a known USD notional. An explicit zero rate
// remains zero even when that notional cannot be converted.
function charge(value, rate) {
  const perUsd = decimal(rate.perUsd);
  return perUsd === 0n ? 0n : value == null ? null : value * perUsd / UNIT;
}

export function historicalCosts(schedule, { venue, symbol, side, market, entries, exitTime, exitValue, gross, grossCurrency = 'USD', missingQuoteFx = false }) {
  const lines = [], gaps = new Set();
  let total = 0n;
  const matched = matchesCostSchedule(schedule, venue, symbol, side, market);
  const grossFx = observedFx(matched ? schedule : null, grossCurrency, exitTime);
  const grossUsd = convertQuote(gross, grossFx);
  if (grossUsd == null || missingQuoteFx) gaps.add('fx');
  function finish() {
    return { gross: stringAmount(grossUsd), grossNative: stringAmount(gross), grossCurrency, grossFx,
      knownCash: textAmount(total), net: gaps.size ? null : textAmount(grossUsd + total),
      source: schedule.source, scope: schedule.scope, market: schedule.market, lines, gaps: [...gaps] };
  }
  function apply(kind, row, at, native) {
    const fx = observedFx(schedule, row.currency, at);
    const converted = convertQuote(native, fx);
    if (!row.inPrice && converted == null) gaps.add('fx');
    else if (!row.inPrice) total += converted;
    lines.push({ kind, at, currency: row.currency, native: stringAmount(native), usd: stringAmount(converted),
      basis: row.basis, source: row.source, perUsd: row.perUsd, inPrice: row.inPrice, fx: fx?.usdPerUnit ?? null,
      fxSource: fx?.source ?? null, ...(row.id && { id: row.id }) });
  }
  for (const e of entries) {
    const rate = matched && rateAt(schedule.rates.entry, e.time);
    if (Object.hasOwn(e, 'fixedFee')) {
      const inPrice = rate?.inPrice === true;
      if (e.fixedFee == null && (!inPrice || e.original == null)) gaps.add('entry');
      else if (!inPrice) total -= e.fixedFee;
      lines.push({ kind: 'entry', at: e.time, usd: e.fixedFee == null ? null : textAmount(-e.fixedFee),
        basis: e.feeBasis, source: e.feeSource, notionalFx: e.notionalFx, original: e.original ?? null, terms: e.terms ?? null,
        inPrice, ...(inPrice && { inclusionSource: rate.source }) });
    } else if (matched) {
      if (rate) apply('entry', rate, e.time, charge(e.usd, rate));
      else gaps.add('entry');
    }
  }
  if (!matched) {
    gaps.add('scope');
    return finish();
  }
  const exit = rateAt(schedule.rates.exit, exitTime);
  if (exit) apply('exit', exit, exitTime, charge(exitValue, exit));
  else gaps.add('exit');

  const start = entries[0].time;
  if (start < schedule.from || exitTime >= schedule.to) gaps.add('funding');
  for (const r of schedule.funding) {
    const before = schedule.fundingAtBoundary === 'before-trades';
    if (r.at > exitTime || (r.at === exitTime && !before)) continue;
    const active = entries.filter(e => e.time < r.at || (e.time === r.at && !before && !e.subMs));
    if (!active.length) continue;
    const missingQuantity = r.base === 'marked-notional' && active.some(e => e.quantity == null);
    if (missingQuantity && !r.inPrice && decimal(r.perUsd) !== 0n) { gaps.add('quantity'); continue; }
    const value = missingQuantity || (r.base === 'entry-notional' && active.some(e => e.usd == null)) ? null :
      active.reduce((sum, e) => sum + (r.base === 'entry-notional' ? e.usd : e.quantity * decimal(r.markUsd) / UNIT), 0n);
    apply('funding', r, r.at, charge(value, r));
  }
  // Borrowing accrues continuously on each open entry. Settle at each rate
  // change or the hypothetical exit, using only FX recorded for that instant.
  let coveredTo = start;
  for (const r of schedule.rates.borrowing) {
    const from = Math.max(start, r.from), to = Math.min(exitTime, r.to);
    if (from >= to) continue;
    if (coveredTo < from) gaps.add('borrowing');
    coveredTo = to;
    let exposure = 0n;
    for (const e of entries) {
      const open = Math.max(from, e.time);
      if (open >= to) continue;
      if (e.usd == null) { exposure = null; break; }
      const fraction = e.time === open && e.subMs ? decimal('0.' + e.subMs.slice(0, 30)) : 0n;
      exposure += e.usd * (BigInt(to - open) * UNIT - fraction);
    }
    const rate = decimal(r.perUsd);
    apply('borrowing', r, to, rate === 0n ? 0n : exposure == null ? null : exposure * rate / (hour * UNIT * UNIT));
  }
  if (coveredTo < exitTime) gaps.add('borrowing');
  return finish();
}
