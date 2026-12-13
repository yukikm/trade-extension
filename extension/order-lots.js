// Quantity increments for the native order, independent of collateral, price ticks
// and minimum USD notional. "exact" means the venue's off-grid rounding is unknown.
import { completePage, readJson } from './account-snapshot-read.js';
import { decimal, textAmount, UNIT } from './decimal.js';
import { gmtradeSymbol } from './gmtrade-settlement.js';
import { isOrderAsset, jupiterMints } from './markets.js';

const endpoints = {
  bulk: 'https://mainnet-api1.bulk.trade/api/v1/exchangeInfo',
  pacifica: 'https://api.pacifica.fi/api/v1/info',
  phoenix: 'https://perp-api.phoenix.trade/v1/view/exchange/markets',
};
const exactFields = new Set(['lotSize', 'sizeIncrement', 'lot_size', 'min_order_size', 'max_order_size']);
const caches = new WeakMap();
const lifetime = 5000;

function stepValue(raw, allowZero = false) {
  // readJson preserves JSON number tokens. Without that capability, only exact
  // integer Numbers or decimal strings can substantiate a fractional increment.
  if (typeof raw !== 'string' && !Number.isSafeInteger(raw)) return null;
  if (!/^\d{1,30}(?:\.\d{1,30})?(?:e[+-]?\d{1,2})?$/i.test(String(raw))) return null;
  const value = decimal(raw, { exact: true });
  return value > 0n || (allowZero && value === 0n) ? value : null;
}

function selected(rows, id) {
  if (!Array.isArray(rows) || !rows.every(row => typeof row?.symbol === 'string')) return null;
  const matches = rows.filter(row => row.symbol.trim().toUpperCase() === id);
  return matches.length === 1 && matches[0].symbol === id ? matches[0] : null;
}

// Bulk-trade/bulk-client 6f4ae725, get_exchange_info and msgs/meta.rs.
// The deployed array schema uses sizeDecimals/sizeIncrement. The SDK's
// exchangeInfo schema identifies the same instrument in symbols and markets.
function bulkStep(body, id, base) {
  const keyed = !Array.isArray(body);
  let rows = body;
  if (keyed) {
    if (!Array.isArray(body?.symbols) || !body.symbols.every(s => typeof s === 'string') ||
        body.symbols.filter(s => s.trim().toUpperCase() === id).length !== 1 || !body.symbols.includes(id) ||
        !body.markets || Array.isArray(body.markets) ||
        !Object.entries(body.markets).every(([key, row]) => key === row?.symbol)) return null;
    rows = Object.values(body.markets);
  }
  const row = selected(rows, id);
  if (!row || (row.baseAsset != null && row.baseAsset !== base) || (row.quoteAsset != null && row.quoteAsset !== 'USD') ||
      (row.status != null && !['active', 'trading'].includes(String(row.status).toLowerCase()))) return null;
  const increment = stepValue(row.sizeIncrement ?? row.lotSize);
  if (!increment || (row.lotSize != null && stepValue(row.lotSize) !== increment)) return null;
  if (row.sizeIncrement != null && (!Number.isInteger(row.sizeDecimals) || row.sizeDecimals < 0 ||
      row.sizeDecimals > 18 || increment !== UNIT / 10n ** BigInt(row.sizeDecimals))) return null;
  if (row.sizePrecision != null && (!Number.isInteger(row.sizePrecision) || row.sizePrecision < 0 ||
      row.sizePrecision > 30 || increment % (UNIT / 10n ** BigInt(row.sizePrecision)) !== 0n)) return null;
  return textAmount(increment);
}

function marketLot(body, venue, symbol, marketId) {
  if (!completePage(body)) return null;
  let step, rounding = 'exact', limits;
  if (venue === 'bulk') step = bulkStep(body, marketId, symbol);
  else if (venue === 'pacifica') {
    // pacifica-fi/pacifica-mcp fbbea196, src/tools/markets.ts: lot_size is
    // in the base asset. min_order_size and max_order_size are in USD.
    if (body.success !== true || body.error != null || body.code != null) return null;
    const row = selected(body.data, symbol);
    if (!row || (row.instrument_type != null && row.instrument_type !== 'perpetual')) return null;
    const increment = stepValue(row.lot_size);
    if (increment) step = textAmount(increment);
    const lower = stepValue(row.min_order_size, true), upper = stepValue(row.max_order_size);
    if ((row.min_order_size != null && lower == null) || (row.max_order_size != null && upper == null) ||
        (lower != null && upper != null && lower > upper)) return null;
    if (lower != null || upper != null) limits = Object.freeze({
      ...(lower != null && {min:textAmount(lower)}), ...(upper != null && {max:textAmount(upper)}),
    });
  } else {
    // Ellipsis-Labs/rise-public bf267875, ts/src/orderPackets.ts and units.ts:
    // baseUnitsToBaseLotsWithMarketParams divides the exact decimal, rounding down.
    const row = selected(body, symbol), places = row?.baseLotsDecimals;
    if (row?.marketStatus !== 'active' || !Number.isInteger(places) || Math.abs(places) > 18) return null;
    step = textAmount(places >= 0 ? UNIT / 10n ** BigInt(places) : UNIT * 10n ** BigInt(-places));
    rounding = 'floor';
  }
  return step ? Object.freeze({ step, unit: symbol, rounding, ...(limits && {notionalLimitsUsd:limits}), source: endpoints[venue] }) : null;
}

export async function loadOrderLot({ venue, symbol, marketId, fetcher = fetch, now = Date.now(), fresh = false }) {
  if (!isOrderAsset(symbol)) return null;
  if (venue === 'jupiter') {
    // jup-ag/cli d8d73866, PerpsCommand.ts and NumberConverter.toMicroUsd:
    // sizeUsdDelta truncates the fractional part to six decimals.
    return Object.hasOwn(jupiterMints, symbol) && marketId === jupiterMints[symbol] ? { step: '0.000001', unit: 'USD', rounding: 'floor',
      source: 'Jupiter Perps sizeUsdDelta (micro-USD)' } : null;
  }
  if (venue === 'gmtrade') {
    // gmsol-labs/gmx-solana 6c786cfc, CreateOrderParams.size_delta_usd and
    // constants::MARKET_DECIMALS. An index-token atom is a different quantity.
    return gmtradeSymbol(marketId) === symbol ? { step: '0.00000000000000000001', unit: 'USD', rounding: 'exact',
      source: 'GMTrade size_delta_usd (20 USD decimals)' } : null;
  }
  if (!Object.hasOwn(endpoints, venue) || marketId !== (venue === 'bulk' ? symbol + '-USD' : symbol) ||
      typeof fetcher !== 'function' || !Number.isSafeInteger(now) || now < 0) return null;
  // Bound freshness from read start, including in-flight reads. Failed reads
  // may retry immediately and older requests cannot replace newer entries.
  let cache = caches.get(fetcher);
  if (!cache) caches.set(fetcher, cache = new Map());
  const key = venue + '/' + marketId, previous = cache.get(key);
  if (!fresh && previous && now >= previous.at && now - previous.at < lifetime) return previous.promise;
  const entry = { at: now }, signal = AbortSignal.timeout(lifetime);
  entry.promise = readJson(fetcher, endpoints[venue], { signal }, exactFields)
    .then(body => marketLot(body, venue, symbol, marketId)).catch(() => null).then(lot => {
      if (cache.get(key) !== entry) return null;
      if (!lot || signal.aborted) { cache.delete(key); return null; }
      return lot;
    });
  cache.delete(key);
  if (cache.size >= 64) cache.delete(cache.keys().next().value);
  cache.set(key, entry);
  return entry.promise;
}

// Guards need the start of the actual shared read, including cache hits.
export async function guardOrderLot(options) {
  const {venue, marketId, fetcher = fetch} = options;
  if (!['bulk', 'phoenix'].includes(venue)) return null;
  const lot = await loadOrderLot(options);
  const entry = caches.get(fetcher)?.get(venue + '/' + marketId);
  if (!lot || !entry || await entry.promise !== lot) return null;
  return { ...lot, observedAt: entry.at, validUntil: entry.at + lifetime };
}
