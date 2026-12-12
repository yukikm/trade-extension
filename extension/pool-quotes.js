import { decimal, numeric, textAmount, UNIT } from './decimal.js';
import { gmtradeSymbol, GMTRADE_POOLS } from './gmtrade-settlement.js';
import { isOrderAsset, jupiterMints } from './markets.js';
import { tr } from './i18n.js';

export const poolQuoteBytes = 2 * 1024 * 1024;
const invalid = () => { throw Error(tr('プール見積り資料の版・市場・時点・数値を確認してください。',
  'Check the archive version, market, observation time and numeric fields.')); };
const token = value => typeof value === 'string' && /^[\w.-]{1,80}$/.test(value);
function scalar(value, { positive = false } = {}) {
  if (typeof value !== 'string' || !/^\d{1,38}(?:\.\d{1,30})?$/.test(value)) invalid();
  const amount = decimal(value);
  if (positive && !amount) invalid();
  return amount;
}
function native(value, places, signed = false) {
  if (typeof value !== 'string' || !/^-?\d{1,39}$/.test(value) || (!signed && value.startsWith('-'))) invalid();
  const atoms = BigInt(value), bits = signed ? 127n : 128n;
  if (atoms >= 2n ** bits || atoms < -(2n ** bits)) invalid();
  return atoms * (UNIT / 10n ** BigInt(places));
}
function checked(value) { if (!value) invalid(); return value; }
function readQuote(q, snapshot, archive) {
  if (!q || q.slot !== snapshot.slot || q.side !== archive.side) invalid();
  const receipt = q.receipt;
  if (receipt != null && (!token(receipt.account) || !token(receipt.position) ||
      typeof receipt.event !== 'string' || !/^[\w./-]{1,160}$/.test(receipt.event))) invalid();
  let size, price, fee, impact, quantity, feeAtoms;
  if (archive.venue === 'jupiter') {
    size = checked(native(q.sizeUsdDelta, 6));
    // A quote after adding to a position has a blended average price.
    if (native(q.positionSizeUsd, 6) !== size) invalid();
    price = checked(native(q.averagePriceUsd, 6));
    fee = native(q.openFeeUsd, 6);
    impact = native(q.priceImpactFeeUsd, 6);
  } else {
    size = checked(native(q.sizeDeltaUsd, 20));
    if (q.beforeSizeInTokens !== '0' || q.beforeSizeUsd !== '0') invalid();
    quantity = checked(native(q.sizeDeltaInTokens, 0));
    price = checked(native(q.executionPrice, 20));
    impact = native(q.priceImpactValue, 20, true);
    // Mirror the model's integer rounding before comparing to the native report.
    const min = snapshot.oracleMin, max = snapshot.oracleMax;
    const up = (n, d) => (n + d - 1n) / d;
    const impactAtoms = impact > 0n ? impact / max : -up(-impact, min);
    const baseAtoms = q.side === 'long' ? size / max : up(size, min);
    const atoms = q.side === 'long' ? baseAtoms + impactAtoms : baseAtoms - impactAtoms;
    const scale = UNIT / 10n ** 20n;
    if (atoms <= 0n || quantity !== atoms * UNIT || price !== (size / scale / atoms) * scale) invalid();
    feeAtoms = native(q.feeCollateralAtoms, 0);
    const collateralPrice = checked(native(q.collateralPricePerAtom, 20));
    snapshot.collateralPricePerAtom ??= collateralPrice;
    if (snapshot.collateralPricePerAtom !== collateralPrice) invalid();
    fee = feeAtoms * collateralPrice / UNIT;
  }
  return { size, price, fee, feeAtoms, impact, quantity, receipt };
}

// Keep each input quote attached to the native state it was calculated on.
// A selected candle alone never supplies an execution price or pool depth.
export function parsePoolQuotes(text, venue, symbol) {
  if (typeof text !== 'string' || text.length > poolQuoteBytes || new TextEncoder().encode(text).length > poolQuoteBytes) invalid();
  let data;
  try { data = JSON.parse(text); } catch { invalid(); }
  if (data?.version !== 1 || data.venue !== venue || data.symbol !== symbol || !isOrderAsset(symbol) ||
      !['jupiter','gmtrade'].includes(venue) || !['long','short'].includes(data.side) ||
      !token(data.collateral) || data.operation !== 'open' || typeof data.source !== 'string' ||
      !data.source.trim() || data.source.length > 160 || /[\p{C}]/u.test(data.source) ||
      !Array.isArray(data.snapshots) || !data.snapshots.length || data.snapshots.length > 2000) invalid();
  if (venue === 'jupiter') {
    if (data.pool !== 'JLP' || data.marketMint !== jupiterMints[symbol] ||
        !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(data.collateral)) invalid();
  } else {
    if (gmtradeSymbol(data.pool) !== symbol) invalid();
    const tokens = /\[([^\]]+)\]/.exec(GMTRADE_POOLS.get(data.pool))[1].split('-');
    if (!tokens.includes(data.collateral)) invalid();
  }
  const snapshots = new Map(), receiptKeys = new Set();
  for (const row of data.snapshots) {
    if (!row || !Number.isSafeInteger(row.at) || row.at < Date.UTC(2020, 0) || row.at > Date.now() ||
        !Number.isSafeInteger(row.slot) || row.slot <= 0 || snapshots.has(row.at) ||
        !Array.isArray(row.quotes) || row.quotes.length > 32) invalid();
    const oracleMin = venue === 'jupiter' ? scalar(row.oracleUsdPerUnit, { positive: true }) : checked(native(row.indexMinPerAtom, 20));
    const oracleMax = venue === 'jupiter' ? oracleMin : checked(native(row.indexMaxPerAtom, 20));
    if (oracleMax < oracleMin) invalid();
    const liquidity = scalar(row.availableLiquidityUsd);
    const quotes = new Map();
    const observed = { at: row.at, slot: row.slot, oracleMin, oracleMax, liquidity, quotes };
    for (const raw of row.quotes) {
      const q = readQuote(raw, observed, data), key = textAmount(q.size);
      if (quotes.has(key)) invalid();
      if (q.receipt) {
        const id = JSON.stringify([q.receipt.account, q.receipt.position, q.receipt.event]);
        if (receiptKeys.has(id)) invalid();
        receiptKeys.add(id);
      }
      quotes.set(key, q);
    }
    snapshots.set(row.at, observed);
  }
  return { venue, symbol, pool: data.pool, side: data.side, collateral: data.collateral, source: data.source, snapshots };
}

export function poolPair(archive, at, draft) {
  const snapshot = archive?.snapshots.get(at);
  if (!snapshot || archive.side !== draft.side) return { reason: 'state' };
  const inputs = [draft.notional, draft.compareNotional];
  if (inputs.some(v => typeof v !== 'string' || !/^\d{1,38}(?:\.\d{1,30})?$/.test(v) || !decimal(v))) return { reason: 'size' };
  const sizes = inputs.map(v => textAmount(decimal(v)));
  if (sizes[0] === sizes[1]) return { reason: 'same_size' };
  const quotes = sizes.map(v => snapshot.quotes.get(v));
  if (quotes.some(q => !q)) return { reason: 'size' };
  if (quotes.some(q => q.size > snapshot.liquidity)) return { reason: 'liquidity' };
  return { snapshot, quotes };
}

// Explicit receipt identifiers only. Never assign a receipt by approximate
// time, size or price. Unknown collateral or legacy journal data stays pending.
function openingReceipt(archive, snapshot, quote, positions) {
  if (!quote.receipt) return { reason:'no_reference' };
  if (!Array.isArray(positions) || !positions.length) return { reason:'no_history' };
  const matches = positions.filter(p => p?.account === quote.receipt.account &&
    (p.positionId ?? p.position) === quote.receipt.position && p.events?.[0]?.id === quote.receipt.event &&
    p.native && p.venue === archive.venue && p.symbol === archive.symbol && p.side === archive.side);
  if (!matches.length) return { reason:'receipt_missing' };
  if (matches.length > 1) return { reason:'ambiguous' };
  const [p] = matches, ev = p.events[0];
  if (p.importSource === 'file' || (archive.venue === 'gmtrade' && !['indexer','rpc'].includes(p.historySource)))
    return { reason:'source' };
  if (!Number.isSafeInteger(ev.time) || ev.time !== p.openedAt || ev.time < snapshot.at) return { reason:'chronology' };
  if (archive.venue === 'jupiter') {
    if (p.collateralMint !== archive.collateral) return { reason:'collateral' };
    if (p.marketMint !== jupiterMints[archive.symbol] || ev.type !== 'usdFill') return { reason:'market' };
    if (!numeric(ev.sizeUsd) || decimal(ev.sizeUsd, { exact:true }) !== quote.size) return { reason:'receipt_size' };
    return { price:numeric(ev.price) && Number(ev.price) > 0 ? String(ev.price) : null,
      fee:ev.reportedFee, openingFee:ev.fee, at:ev.time };
  }
  if (p.market !== archive.pool || ev.market !== p.market || ev.action !== '新規' ||
      ev.beforeAtoms !== '0' || ev.beforeUsd !== '0') return { reason:'market' };
  if (!Number.isSafeInteger(ev.slot) || ev.slot < snapshot.slot) return { reason:'chronology' };
  const tokens = /\[([^\]]+)\]/.exec(GMTRADE_POOLS.get(p.market))[1].split('-');
  const collateral = { long:tokens[0], short:tokens[1] }[ev.feeOracle?.token];
  if (collateral !== archive.collateral) return { reason:'collateral' };
  if (!numeric(ev.afterUsd) || decimal(ev.afterUsd, { exact:true }) !== quote.size) return { reason:'receipt_size' };
  return { price:numeric(ev.executionPerAtom) && Number(ev.executionPerAtom) > 0 ? ev.executionPerAtom : null,
    fee:ev.fees?.order?.valueUsd, feeAtoms:ev.fees?.order?.atoms, impact:ev.impact, quantity:ev.afterAtoms, at:ev.time };
}

export function poolFill(archive, snapshot, quote, positions) {
  const fill = openingReceipt(archive,snapshot,quote,positions);
  return fill.reason || fill.price != null ? fill : { reason:'price' };
}

// Compare each disclosed amount independently. An impact component never
// becomes another charge, and Jupiter's reported fee includes borrowing.
function receiptFields(venue, quote, fill, jupiterPrice = null) {
  const fields = venue === 'jupiter' ? {
    price:[jupiterPrice,fill.price], openingFee:[quote.fee,fill.openingFee], impactFee:[quote.impact,null],
  } : {
    price:[quote.executionPricePerAtom,fill.price], impact:[quote.impactUsd,fill.impact],
    fee:[quote.feeUsd,fill.fee], feeAtoms:[quote.feeCollateralAtoms,fill.feeAtoms], quantity:[quote.quantityAtoms,fill.quantity],
  };
  for (const [key, values] of Object.entries(fields)) {
    const [estimated, actual] = values.map(value => numeric(value) ? decimal(value,{exact:true}) : null);
    fields[key] = { estimated:estimated == null ? null : textAmount(estimated),
      actual:actual == null ? null : textAmount(actual),
      delta:estimated == null || actual == null ? null : textAmount(actual-estimated) };
  }
  return fields;
}

export function archiveReceiptFields(archive, quote, fill) {
  if (fill.reason) return null;
  if (archive.venue === 'jupiter')
    return receiptFields(archive.venue,{fee:textAmount(quote.fee),impact:textAmount(quote.impact)},fill,textAmount(quote.price));
  return receiptFields(archive.venue,{
    executionPricePerAtom:textAmount(quote.price), impactUsd:textAmount(quote.impact), feeUsd:textAmount(quote.fee),
    feeCollateralAtoms:textAmount(quote.feeAtoms), quantityAtoms:textAmount(quote.quantity),
  },fill);
}

// The caller supplies the actual result from the bank calculation, together
// with the opening receipt the user explicitly selected for this size.
export function compareBankReceipt(scope, snapshot, quote, receipt, positions) {
  const fill = openingReceipt(scope,snapshot,{ size:decimal(quote.size),receipt },positions);
  if (fill.reason) return fill;
  return { at:fill.at,fields:receiptFields(scope.venue,quote,fill) };
}
