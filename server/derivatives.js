import { contractAt, underlyingAmounts } from '../extension/contract-registry.js';
import { publicTradeQuotes } from '../extension/public-trade-quotes.js';
import { numeric, decimal, textAmount } from '../extension/decimal.js';

// Resolve the exchange ID from its registered HTTPS site. The global ticker
// feed supplies only a display name, which is insufficient to establish venue.
const domains = {
  bulk: ['bulk.trade', 'app.bulk.trade'],
  pacifica: ['pacifica.fi', 'app.pacifica.fi'],
  phoenix: ['phoenix.trade', 'www.phoenix.trade', 'perp.phoenix.trade'],
};
export function contractCoversPeriod(contract, period) {
  return Number.isSafeInteger(period.from) && Number.isSafeInteger(period.to) && period.from < period.to &&
    contract.validFrom <= period.from && (contract.validTo === null || period.to <= contract.validTo);
}
function exchangeSite(raw, venue) {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      domains[venue]?.includes(url.hostname);
  } catch { return false; }
}
const perpetual = row => row?.contract_type === 'perpetual' && row.expired_at === null;
function one(rows, predicate, missing) {
  if (!Array.isArray(rows)) return { reason: 'source_unavailable' };
  const matches = rows.filter(predicate);
  return matches.length === 1 ? { row: matches[0] } :
    { reason: matches.length ? 'ambiguous_contract' : missing };
}

// A short page may reflect the provider's cap. Only an empty page confirms
// the end. Refuse repeated IDs or a walk that exceeds the upstream budget.
async function exchangeCatalogue(gecko) {
  const entries = new Map();
  for (let page = 1; page <= 20; page++) {
    const rows = await gecko('/derivatives/exchanges', { per_page: '250', page: String(page) });
    if (!Array.isArray(rows) || rows.length > 250) break;
    if (!rows.length) return [...entries.values()];
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !row.id || typeof row.name !== 'string' || !row.name ||
          typeof row.url !== 'string' || !row.url || entries.has(row.id)) return null;
      entries.set(row.id, row);
    }
  }
  return null;
}

// Never attach cached observations across a revision boundary.
export async function derivativeSnapshot(venue, spot, { cached, gecko, publicJson, now }) {
  const contract = contractAt(venue, spot.symbol, now());
  const gap = reason => ({ contract, gaps: [{ kind: 'derivatives', venue, reason }], data: [] });
  if (!contract) return gap('contract_unmapped');
  if (!contract.multiplier) return gap('contract_multiplier_unverified');
  if (contract.marketIds.length !== 1) return gap('contract_pool_unspecified');
  const quote = publicTradeQuotes[venue];
  if (!quote) return gap('venue_metric_unavailable');
  const [marketId] = contract.marketIds;
  try {
    const exchanges = await cached('derivative-exchanges', 300_000, () => exchangeCatalogue(gecko));
    if (exchanges.freshness === 'stale') return gap('derivatives_stale');
    if (!exchanges.value) return gap('exchange_catalogue_incomplete');
    const listed = one(exchanges.value, r => exchangeSite(r?.url, venue), 'exchange_not_in_catalogue');
    if (listed.reason) return gap(listed.reason);
    const { id, name } = listed.row;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) || typeof name !== 'string' ||
        !name || exchanges.value.filter(row => row?.name === name).length !== 1)
      return gap('ambiguous_contract');
    const detail = await cached('derivative-exchange:' + id, 30_000, () =>
      gecko('/derivatives/exchanges/' + id, { include_tickers: 'all' }));
    if (detail.value?.name !== name || !exchangeSite(detail.value.url, venue)) return gap('contract_mismatch');
    const nativeBase = venue === 'bulk' ? spot.symbol : marketId;
    const candidate = one(detail.value.tickers, r => perpetual(r) && r.base === nativeBase &&
      r.coin_id === spot.aggregateCoin && r.target === contract.quote &&
      (r.target !== 'USDC' || r.target_coin_id === 'usd-coin'), 'contract_not_listed');
    if (candidate.reason) return gap(candidate.reason);
    const ticker = candidate.row;
    if (typeof ticker.symbol !== 'string' || !ticker.symbol || !exchangeSite(ticker.trade_url, venue))
      return gap('contract_mismatch');
    const [global, native] = await Promise.all([
      cached('derivatives', 30_000, () => gecko('/derivatives', {})),
      cached('venue-quote:' + venue + ':' + marketId, 30_000, async () => {
        const source = quote.url(nativeBase);
        return { ...quote.read(await publicJson(source), nativeBase), source };
      }),
    ]);
    const match = one(global.value, r => perpetual(r) && r.market === name && r.symbol === ticker.symbol &&
      r.index_id === nativeBase, 'contract_mismatch');
    if (match.reason) return gap(match.reason);
    const row = match.row;
    const observedAt = Number.isSafeInteger(row.last_traded_at) ? row.last_traded_at * 1000 : NaN;
    // CoinGecko truncates the last trade time to Unix seconds. The source
    // timestamp for BULK describes the ticker snapshot rather than the fill.
    const cgPeriod = { from: observedAt, to: observedAt + 1000 };
    const nativePeriod = { from: native.value.observedAt, to: native.value.observedAt + 1 };
    if (!contractCoversPeriod(contract, cgPeriod) || !contractCoversPeriod(contract, nativePeriod) ||
        observedAt > global.fetchedAt || native.value.observedAt > native.fetchedAt ||
        contractAt(venue, spot.symbol, now()) !== contract) return gap('outside_contract_period');
    if (!numeric(row.price) || decimal(row.price, { exact: true }) == null || decimal(row.price) <= 0n ||
        !Number.isFinite(native.value.price) || native.value.price <= 0) return gap('invalid_price');
    const stale = [detail, global, native].some(r => r.freshness === 'stale');
    if (stale) return gap('derivatives_stale');
    const cgUnit = underlyingAmounts(venue, spot.symbol, marketId, observedAt, row.price, '1');
    const venueUnit = underlyingAmounts(venue, spot.symbol, marketId, native.value.observedAt, native.value.price, '1');
    if (!cgUnit || !venueUnit) return gap('contract_conversion_unverified');
    const metric = (kind, value, period, timeBasis, record, source, normalized) => ({
      seriesId: [venue, marketId, contract.version, kind].join(':'), venue, marketId,
      kind, value, pricePerUnderlying: normalized.price, underlying: spot.symbol, unit: contract.quote,
      priceUnit: contract.quantityUnit, source, observedAt: period.from, timeBasis, period,
      fetchedAt: record.fetchedAt, expiresAt: record.expiresAt,
    });
    // The CoinGecko specification does not define a funding interval or
    // day-count convention for its generic funding_rate. Never impute one.
    return { contract, exchangeId: id, ticker: ticker.symbol, data: [
      metric('derivative_last', textAmount(decimal(row.price)), cgPeriod, 'trade', global, 'CoinGecko /derivatives', cgUnit),
      metric('venue_last', textAmount(decimal(native.value.price)), nativePeriod,
        venue === 'bulk' ? 'ticker_snapshot' : 'trade', native, native.value.source, venueUnit),
    ], gaps: [{ kind: 'funding_rate', venue, reason: 'funding_period_unverified' }] };
  } catch (error) {
    return gap(error?.code && typeof error.code === 'string' ? error.code : 'source_unavailable');
  }
}
