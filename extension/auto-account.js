import './i18n-core.js';
import './order-decision.js';
import './history-market.js';
import { contextFromUrl } from './venue-context.js';
import { installBulkGuardIdentity } from './bulk-guard.js';
import { installJupiterGuardIdentity } from './jupiter-guard-identity.js';
import { installVenueGuardIdentity } from './venue-guard-identity.js';

// These probes run once in the sending document. The page never receives
// an expected account, a callback, or a channel on which to supply one.
function pacificaAccount(path, symbol) {
  if (location.origin !== 'https://app.pacifica.fi' || location.pathname !== path ||
      location.search || location.hash) return null;
  const market = globalThis.PerpAtlasHistoryMarket;
  const matches = market
    ? market.normalize(globalThis.PerpAtlasDirection?.pacificaMarket()?.symbol) === symbol
    : globalThis.PerpAtlasAccountSnapshot?.ticketMarketMatches('pacifica', symbol);
  if (!matches) return null;
  return globalThis.PerpAtlasGuard?.pacificaAccount();
}

export async function readAutoAccount(sender, url, { venue, symbol }) {
  const current = contextFromUrl(url);
  if (sender.frameId !== 0 || !sender.documentId || !Number.isInteger(sender.tab?.id) ||
      !symbol || current?.venue !== venue || globalThis.PerpAtlasHistoryMarket.fromUrl(url) !== symbol ||
      url.search || url.hash) return null;
  const target = { tabId: sender.tab.id, documentIds: [sender.documentId] };
  const args = [null, null, url.pathname, Date.now() + 5000];
  let probe;
  switch (venue) {
    case 'pacifica':
      probe = { world: 'ISOLATED', func: pacificaAccount, args: [url.pathname, symbol] };
      break;
    case 'bulk':
      probe = { world: 'MAIN', func: installBulkGuardIdentity, args: [...args, null, symbol, 'read'] };
      break;
    case 'jupiter':
      probe = { world: 'MAIN', func: installJupiterGuardIdentity, args: [...args, symbol, 'read'] };
      break;
    case 'phoenix':
    case 'gmtrade':
      probe = { world: 'MAIN', func: installVenueGuardIdentity, args: [...args, venue, 0, 0, symbol, 'read'] };
      break;
    default:
      return null;
  }
  try {
    const [response] = await chrome.scripting.executeScript({ target, ...probe });
    return response?.documentId === sender.documentId &&
      globalThis.PerpAtlasOrderDecision.validPublicKey(response.result) ? response.result : null;
  } catch {
    // The tab may have navigated, disconnected or replaced its order form.
    return null;
  }
}
