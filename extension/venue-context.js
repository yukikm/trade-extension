import './history-market.js';
import { isOrderAsset, jupiterMints } from './markets.js';

// Only the market encoded by a known route is carried into the dashboard.
// In particular an amount, the selected chart candle and an account cannot be inferred from a URL.
const venues = new Map([
  ['app.bulk.trade', 'bulk'],
  ['app.pacifica.fi', 'pacifica'],
  ['jup.ag', 'jupiter'],
  ['gmtrade.xyz', 'gmtrade'],
  ['trade.gmtrade.xyz', 'gmtrade'],
  ['phoenix.trade', 'phoenix'],
  ['www.phoenix.trade', 'phoenix'],
  ['app.phoenix.trade', 'phoenix'],
]);

// A venue can host several ticket origins. Notify every opted-in tab for that venue.
export function venueTabPatterns(venue) {
  return [...venues].filter(([, value]) => value === venue).map(([host]) => 'https://' + host + '/*');
}

export function contextFromUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  const venue = venues.get(url.hostname);
  if (!venue) return null;
  const path = url.pathname.replace(/\/$/, '');
  if (venue === 'jupiter' && !/^\/perps(?:\/|$)/.test(path)) return null;
  if (/^\/(?:learn|blog|docs|legal|careers)(?:\/|$)/.test(path)) return null;
  // Use the same ticker on the launcher, panel and history. A trade URL
  // identifies a market, never the contract or the native order's units.
  const symbol = globalThis.PerpAtlasHistoryMarket.fromUrl(url);
  if (!isOrderAsset(symbol) || (venue === 'phoenix' && url.hostname !== 'www.phoenix.trade') ||
      (venue === 'gmtrade' && url.hostname !== 'gmtrade.xyz')) return { venue };
  if (venue === 'jupiter') {
    // The legacy bare SOL route is unambiguous. Check the collateral
    // independently on explicit pairs, including tickers with hyphens.
    const collateral = path.split('/')[3].split('-')[0];
    if (collateral !== 'USDC' && (!Object.hasOwn(jupiterMints, collateral) ||
        (symbol === 'SOL' && collateral !== symbol))) return { venue };
  }
  return venue === 'jupiter' ? { venue, symbol, side: path.split('/')[2] } : { venue, symbol };
}

export function dashboardUrl(base, context) {
  const url = new URL('dashboard.html', base);
  if (context) {
    url.searchParams.set('venue', context.venue);
    if (context.symbol) url.searchParams.set('symbol', context.symbol);
    if (context.side) url.searchParams.set('side', context.side);
  }
  return url.href;
}
