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
  const { venue, symbol, side, usd, quantity, exitValue } = summary.inputs;
  return historicalCosts(schedule, { venue, symbol, side,
    entries: [{ time: entryTime, usd: decimal(usd), quantity: quantity == null ? null : decimal(quantity) }],
    exitTime, exitValue: decimal(exitValue), gross: decimal(summary.gross) });
}

const rateAt = (rates, at) => rates.find(r => r.from <= at && at < r.to);

// Entries and exitValue are USD notionals scaled by UNIT. A fixed entry carries
// its allocated entry fee once. Mark-based funding needs independently known
// base quantity, which a USD-sized Jupiter position cannot supply.
export function matchesCostSchedule(schedule, venue, symbol, side, market) {
  return schedule.venue === venue && schedule.symbol === symbol && schedule.side === side &&
    (!market || schedule.market === market);
}

export function historicalCosts(schedule, { venue, symbol, side, market, entries, exitTime, exitValue, gross }) {
  const lines = [], gaps = new Set();
  let total = 0n;
  function finish() {
    return { gross: textAmount(gross), knownCash: textAmount(total), net: gaps.size ? null : textAmount(gross + total),
      source: schedule.source, scope: schedule.scope, market: schedule.market, lines, gaps: [...gaps] };
  }
  const matched = matchesCostSchedule(schedule, venue, symbol, side, market);
  function apply(kind, row, at, native) {
    const fx = row.currency === 'USD' ? { usdPerUnit: '1', source: 'USD' } : schedule.fx.get(row.currency + ':' + at);
    const converted = fx ? native * decimal(fx.usdPerUnit) / UNIT : native === 0n ? 0n : null;
    if (!row.inPrice && converted == null) gaps.add('fx');
    else if (!row.inPrice) total += converted;
    lines.push({ kind, at, currency: row.currency, native: textAmount(native), usd: converted == null ? null : textAmount(converted),
      basis: row.basis, source: row.source, perUsd: row.perUsd, inPrice: row.inPrice, fx: fx?.usdPerUnit ?? null,
      fxSource: fx?.source ?? null, ...(row.id && { id: row.id }) });
  }
  for (const e of entries) {
    if (Object.hasOwn(e, 'fixedFee')) {
      if (e.fixedFee == null) gaps.add('entry');
      else total -= e.fixedFee;
      lines.push({ kind: 'entry', at: e.time, usd: e.fixedFee == null ? null : textAmount(-e.fixedFee),
        basis: e.feeBasis, source: e.feeSource, original: e.original ?? null, terms: e.terms ?? null });
    } else if (matched) {
      const rate = rateAt(schedule.rates.entry, e.time);
      if (rate) apply('entry', rate, e.time, e.usd * decimal(rate.perUsd) / UNIT);
      else gaps.add('entry');
    }
  }
  if (!matched) {
    gaps.add('scope');
    return finish();
  }
  const exit = rateAt(schedule.rates.exit, exitTime);
  if (exit) apply('exit', exit, exitTime, exitValue * decimal(exit.perUsd) / UNIT);
  else gaps.add('exit');

  const start = entries[0].time;
  if (start < schedule.from || exitTime >= schedule.to) gaps.add('funding');
  for (const r of schedule.funding) {
    const before = schedule.fundingAtBoundary === 'before-trades';
    if (r.at > exitTime || (r.at === exitTime && !before)) continue;
    const active = entries.filter(e => e.time < r.at || (e.time === r.at && !before && !e.subMs));
    if (!active.length) continue;
    if (r.base === 'marked-notional' && active.some(e => e.quantity == null)) { gaps.add('quantity'); continue; }
    const value = active.reduce((sum, e) => sum + (r.base === 'entry-notional' ? e.usd : e.quantity * decimal(r.markUsd) / UNIT), 0n);
    apply('funding', r, r.at, value * decimal(r.perUsd) / UNIT);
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
      const fraction = e.time === open && e.subMs ? decimal('0.' + e.subMs.slice(0, 30)) : 0n;
      exposure += e.usd * (BigInt(to - open) * UNIT - fraction);
    }
    apply('borrowing', r, to, exposure * decimal(r.perUsd) / (hour * UNIT * UNIT));
  }
  if (coveredTo < exitTime) gaps.add('borrowing');
  return finish();
}
