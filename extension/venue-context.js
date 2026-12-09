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
  if (venue === 'phoenix' && url.hostname === 'www.phoenix.trade' && path === '/SOL')
    return { venue, symbol: 'SOL' };
  if (venue === 'gmtrade' && url.hostname === 'gmtrade.xyz' && path === '/trade/SOL-USD')
    return { venue, symbol: 'SOL' };
  const marketRoute = {
    bulk: /^\/trade\/([A-Za-z0-9]{1,16})-USD$/,
    pacifica: /^\/trade\/([A-Za-z0-9]{1,16})$/,
    jupiter: /^\/perps\/(?:long|short)\/(SOL|BTC|ETH|SOL-SOL|USDC-SOL)$/,
  }[venue];
  const asset = marketRoute?.exec(path)?.[1];
  // Jupiter's Limit tab can encode the collateral and position tokens together.
  const symbol = venue === 'jupiter' && ['SOL-SOL','USDC-SOL'].includes(asset) ? 'SOL' : asset;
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
