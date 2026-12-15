import { isOrderAsset } from './markets.js';
import { contextFromUrl } from './venue-context.js';
import { clickMarket } from './click-market.js';
import { clickHistory, clickHistoryAvailable, clickVenueHistory } from './click-history.js';
import { clickExits } from './click-exits.js';
import { exitContract } from './market.js';

export function marketSymbol(context, url) {
  const route = contextFromUrl(url);
  return route?.venue === context.venue && (!context.symbol || context.symbol === route.symbol)
    ? route.symbol ?? null : null;
}

export async function clickAnalysis(context, url, message, readSol, fetcher) {
  const { venue } = context;
  const { symbol, type } = message;
  if (type === 'live-click-history' && message.allMarkets === true &&
      (message.recent === true || message.availabilityOnly === true)) {
    const availabilityOnly = message.availabilityOnly === true;
    const result = await clickVenueHistory(venue, availabilityOnly);
    return { ok:true, ...(result ?? (availabilityOnly ? { available:false } : { summary:null })) };
  }
  if (!isOrderAsset(symbol)) return { ok: false };
  if (type === 'live-click-history' && message.availabilityOnly === true)
    return { ok: true, available: await clickHistoryAvailable(venue, symbol) };
  if (type === 'live-click-market') {
    // A native market menu can show unrelated assets. Do not send a row's
    // contents to a price provider. Wait for the actual market route.
    if (symbol !== marketSymbol(context, url)) return { ok: false };
    return { ok: true, market: await clickMarket(venue, symbol, { readSol, fetcher }) };
  }
  const options = type === 'live-click-history' ? {
    recent:message.recent === true, review:true, selected:message.selected,
  } : undefined;
  const summary = await clickHistory(venue, symbol, message.evidence ?? {}, options);
  const trade = summary?.matched;
  const contract = venue === 'bulk' ? symbol + '-USD' : symbol;
  const canCompare = Boolean(!message.selected && summary?.matchKey && trade?.simple && exitContract(venue, contract));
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
