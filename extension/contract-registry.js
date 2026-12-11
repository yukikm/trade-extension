import { decimal, numeric, textAmount, UNIT } from './decimal.js';
import { GMTRADE_POOLS, gmtradeSymbol } from './gmtrade-pools.js';
import { jupiterMints } from './markets.js';
import { spotSeries } from './spot-series.js';

// The date bounds our evidence and does not claim an exchange listing date.
// Preserve superseded rows, closing validTo at the first instant of the new spec.
const validFrom = Date.UTC(2026, 11, 10);
export const contractVenues = Object.freeze(['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']);
function contract(venue, spot, marketIds, quote, priceKind, multiplier, quantityUnit) {
  return Object.freeze({ venue, spot, marketIds: Object.freeze(marketIds), quote, priceKind,
    multiplier, quantityUnit, version: '2026-12-10.1', validFrom, validTo: null });
}
const orderContracts = Object.values(spotSeries).flatMap(spot => {
  const { symbol } = spot;
  return [
    contract('bulk', spot, [symbol + '-USD'], 'USD', 'trade', '1', symbol),
    contract('pacifica', spot, [symbol], 'USDC', 'trade', '1', symbol),
    contract('phoenix', spot, [symbol], 'USDC', 'trade', '1', symbol),
    // The pool adapters report Jupiter position size in USD and GMTrade in
    // index atoms. A price per underlying is not a contract-count multiplier.
    contract('jupiter', spot, [jupiterMints[symbol]], 'USD', 'oracle', null, 'USD notional'),
    contract('gmtrade', spot, [...GMTRADE_POOLS.keys()].filter(id => gmtradeSymbol(id) === symbol),
      'USD', 'oracle', symbol === 'SOL' ? '0.000000001' : null, 'index atom'),
  ];
});
// Additional unit-conversion reference outside of the three chart markets.
export const bonkSpot = Object.freeze({ symbol: 'BONK', aggregateCoin: 'bonk', network: 'solana',
  token: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', pool: '8QaXeHBrShJTdtN1rWCccBxpSVvKksQ2PCu5nufb2zbk',
  counter: spotSeries.SOL.counter, market: 'orca-bonk-usdc', label: 'Orca BONK/USDC',
  coin: 'bonk', counterCoin: 'usd-coin' });
export const contracts = Object.freeze([...orderContracts,
  contract('pacifica', bonkSpot, ['kBONK'], 'USDC', 'trade', '1000', 'kBONK')]);

export function contractAt(venue, symbol, at, revisions = contracts) {
  if (!Number.isSafeInteger(at)) return null;
  const matches = revisions.filter(row => row.venue === venue && row.spot.symbol === symbol &&
    row.validFrom <= at && (row.validTo === null || at < row.validTo));
  return matches.length === 1 ? matches[0] : null;
}

// Convert only the named native market in the applicable revision. Refuse
// any precision loss so both sides describe exactly the same notional.
export function underlyingAmounts(venue, symbol, marketId, at, price, quantity, revisions = contracts) {
  const row = contractAt(venue, symbol, at, revisions);
  if (!row?.marketIds.includes(marketId) || ![row.multiplier, price, quantity].every(numeric)) return null;
  const [multiplier, unitPrice, size] = [row.multiplier, price, quantity].map(x => decimal(x, { exact: true }));
  if (multiplier == null || multiplier <= 0n || unitPrice == null || unitPrice <= 0n || size == null || size < 0n ||
      unitPrice * UNIT % multiplier || size * multiplier % UNIT) return null;
  return { price: textAmount(unitPrice * UNIT / multiplier), quantity: textAmount(size * multiplier / UNIT),
    asset: symbol, quote: row.quote, version: row.version };
}
