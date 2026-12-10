import { decimal, textAmount, UNIT } from './decimal.js';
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
  let size, price, fee, impact, quantity;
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
    fee = native(q.feeCollateralAtoms, 0) * checked(native(q.collateralPricePerAtom, 20)) / UNIT;
  }
  return { size, price, fee, impact, quantity, receipt };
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
  const quotes = inputs.map(v => snapshot.quotes.get(textAmount(decimal(v))));
  if (quotes.some(q => !q)) return { reason: 'size' };
  if (quotes.some(q => q.size > snapshot.liquidity)) return { reason: 'liquidity' };
  return { snapshot, quotes };
}

// Explicit receipt identifiers only. Never assign a receipt by approximate
// time, size or price. Unknown collateral or legacy journal data stays pending.
export function poolFill(archive, snapshot, quote, positions) {
  if (!quote.receipt) return null;
  const matches = [];
  for (const p of positions) {
    if (!p.native || p.venue !== archive.venue || p.importSource === 'file' || p.symbol !== archive.symbol ||
        p.side !== archive.side || p.openedAt < snapshot.at || !Array.isArray(p.events)) continue;
    const ev = p.events[0];
    if (!ev || ev.id !== quote.receipt.event || p.account !== quote.receipt.account ||
        (p.positionId ?? p.position) !== quote.receipt.position || ev.time !== p.openedAt) continue;
    if (archive.venue === 'jupiter') {
      if (ev.type !== 'usdFill' || p.collateralMint !== archive.collateral || ev.sizeUsd == null ||
          p.marketMint !== jupiterMints[archive.symbol] || decimal(ev.sizeUsd) !== quote.size || !ev.price) continue;
      matches.push({ price: String(ev.price), fee: ev.reportedFee, at: ev.time });
    } else {
      if (!['indexer','rpc'].includes(p.historySource) || p.market !== archive.pool || ev.market !== p.market ||
          ev.slot < snapshot.slot || ev.action !== '新規' || ev.beforeAtoms !== '0' || ev.beforeUsd !== '0' ||
          decimal(ev.afterUsd) !== quote.size || !ev.executionPerAtom || !ev.feeOracle) continue;
      const tokens = /\[([^\]]+)\]/.exec(GMTRADE_POOLS.get(p.market))[1].split('-');
      const collateral = { long: tokens[0], short: tokens[1] }[ev.feeOracle.token];
      if (collateral !== archive.collateral) continue;
      matches.push({ price: ev.executionPerAtom, fee: ev.fees?.order?.valueUsd, at: ev.time });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}
