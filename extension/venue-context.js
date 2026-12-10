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
  // The Phoenix home page can show the last selected market on the same URL.
  // Jupiter's first token is collateral. Bare BTC and ETH can display
  // a SOL position, so only trust an explicit market suffix for those assets.
  const marketRoute = {
    bulk: /^\/trade\/([A-Za-z0-9]{1,16})-USD$/,
    pacifica: /^\/trade\/([A-Za-z0-9]{1,16})$/,
    phoenix: url.hostname === 'www.phoenix.trade' ? /^\/(SOL|BTC|ETH)$/ : null,
    gmtrade: url.hostname === 'gmtrade.xyz' ? /^\/trade\/(SOL|BTC|ETH)-USD$/ : null,
    jupiter: /^\/perps\/(?:long|short)\/(SOL|SOL-SOL|USDC-SOL|(?:SOL|BTC|ETH|USDC)-(?:BTC|ETH))$/,
  }[venue];
  const asset = marketRoute?.exec(path)?.[1];
  const symbol = venue === 'jupiter' ? asset?.split('-').at(-1) : asset;
  if (venue === 'jupiter' && symbol) return { venue, symbol, side: path.split('/')[2] };
  return symbol ? { venue, symbol } : { venue };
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
