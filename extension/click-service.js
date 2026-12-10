import { clickMarket } from './click-market.js';
import { clickHistory } from './click-history.js';
import { clickExits } from './click-exits.js';
import { exitContract } from './market.js';

// Market analysis can cover more contracts than the native order adapters.
// Never widen order linking, chart selection or safeguards via this function.
export function marketSymbol(context, url) {
  let symbol = context.symbol;
  if (context.venue === 'phoenix' && url.hostname === 'www.phoenix.trade')
    symbol = /^\/([A-Z0-9]{1,16})\/?$/.exec(url.pathname)?.[1];
  if (context.venue === 'gmtrade' && url.hostname === 'gmtrade.xyz')
    symbol = /^\/trade\/([A-Z0-9]{1,16})-USD\/?$/.exec(url.pathname)?.[1];
  return typeof symbol === 'string' && /^[A-Z0-9]{1,16}$/.test(symbol) ? symbol : null;
}

export async function clickAnalysis(context, url, message, readSol, fetcher) {
  const { venue } = context;
  const { symbol, type } = message;
  if (typeof symbol !== 'string' || !/^[A-Z0-9]{1,16}$/.test(symbol)) return { ok: false };
  if (type === 'live-click-market') {
    // A native market menu can show unrelated assets. Do not send a row's
    // contents to a price provider. Wait for the actual market route.
    if (symbol !== marketSymbol(context, url)) return { ok: false };
    return { ok: true, market: await clickMarket(venue, symbol, { readSol, fetcher }) };
  }
  const summary = await clickHistory(venue, symbol, message.evidence ?? {});
  const trade = summary?.matched;
  const contract = venue === 'bulk' ? symbol + '-USD' : symbol;
  const canCompare = Boolean(summary?.matchKey && trade?.simple && exitContract(venue, contract));
  if (type === 'live-click-exits') {
    // Re-match after the explicit request. The account may have changed or
    // been deleted while the panel was open. Never trust prices from the DOM.
    if (!canCompare || summary.matchKey !== message.matchKey ||
        trade.openedAt !== message.openedAt || trade.closedAt !== message.closedAt)
      return { ok: false };
    const rows = await clickExits(venue, contract, trade, { fetcher });
    // The public request may outlive an import or deletion in another tab.
    const latest = await clickHistory(venue, symbol, message.evidence);
    return latest?.matchKey === message.matchKey ? { ok: true, rows } : { ok: false };
  }
  return { ok: true, summary, canCompare };
}
