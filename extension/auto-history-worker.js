import { readAutoAccount } from './auto-account.js';
import { loadAutoHistory, loadBulkFillTime } from './auto-history.js';
import { readAccountFence } from './account-erasure.js';

const preference = 'perp-atlas/auto-history';
const waiting = { status: 'waiting' };

// Keep each preview in memory in the originating tab's scope. A page or
// message can never supply the account, an endpoint, or a saved journal.
export function createAutoHistory({
  identify = readAutoAccount, load = loadAutoHistory, fence = readAccountFence, fetcher,
  enabled = async () => (await chrome.storage.local.get(preference))[preference] !== false,
  indexer = () => chrome.permissions.contains({ origins: ['https://gmx-solana-sqd.squids.live/*'] }),
  clock = Date.now,
} = {}) {
  const tabs = new Map();
  function forget(id) {
    tabs.get(id)?.controller.abort();
    tabs.delete(id);
  }
  function invalidate(venue, account) {
    for (const [id, item] of tabs)
      if ((!venue || item.venue === venue) && (!account || item.account === account)) forget(id);
  }

  // A row in the history may have a different symbol from the chart. Keep
  // account identification tied to the existing chart and document only.
  async function resolveBulkTime(sender, url, context, evidence) {
    const id = sender.tab?.id;
    const entry = tabs.get(id);
    if (entry?.venue !== 'bulk' || context?.venue !== 'bulk' || !context.symbol ||
        context.symbol !== entry.symbol || !sender.documentId || sender.documentId !== entry.documentId) return null;
    const {account, venue, controller:{signal}} = entry;
    const current = async () => !signal.aborted && await enabled() &&
      await identify(sender, url, context) === account && await fence({venue, account}) == null &&
      !signal.aborted && tabs.get(id) === entry;
    try {
      if (!await current()) return null;
      const match = await loadBulkFillTime({account, evidence, signal, fetcher});
      return match && await current() ? match : null;
    } catch {
      return null;
    }
  }

  async function read(sender, url, context, token) {
    const { venue, symbol } = context;
    const id = sender.tab.id;
    const previous = tabs.get(id);
    if (!await enabled()) return { status: 'off' };
    if (!symbol) {
      forget(id);
      return waiting;
    }
    const account = await identify(sender, url, context);
    if (tabs.get(id) !== previous) return waiting;
    if (!account) {
      forget(id);
      return waiting;
    }
    if (venue === 'gmtrade' && !await indexer()) {
      forget(id);
      return { status: 'permission' };
    }
    if (tabs.get(id) !== previous) return waiting;
    if (!previous || previous.documentId !== sender.documentId || previous.account !== account ||
        previous.venue !== venue || previous.symbol !== symbol) {
      forget(id);
      const next = crypto.randomUUID();
      tabs.set(id, { account, venue, symbol, documentId: sender.documentId, token: next, controller: new AbortController() });
      // Clear any prior account from the UI before starting a slow request.
      return { status: 'loading', token: next };
    }
    if (previous.token !== token) return { status: 'loading', token: previous.token };
    if (previous.until > clock()) return previous.value;
    if (previous.pending) return previous.pending;

    const scope = { venue, account };
    const { signal } = previous.controller;
    previous.pending = (async () => {
      let result;
      try {
        // Deleting a wallet must not immediately start another lookup.
        if (await fence(scope) != null) return { status: 'erased' };
        signal.throwIfAborted();
        // The chart identifies the source document/account, never the trades
        // to review. Each entry carries its own verified market.
        result = await load({ ...scope, symbol, allMarkets:true, signal });
        if (await fence(scope) != null) return { status: 'erased' };
      } catch {
        result = null;
      }
      if (signal.aborted || !await enabled() || await identify(sender, url, context) !== account || signal.aborted) {
        if (tabs.get(id) === previous) forget(id);
        return waiting;
      }
      const checkedAt = clock();
      previous.until = checkedAt + 90_000;
      previous.value = result?.unmapped ? { status: 'unmapped' } : result
        ? { ...result, status: 'ready', checkedAt, suffix: account.slice(-5) }
        : { status: 'error' };
      return previous.value;
    })().finally(() => { previous.pending = null; });
    return previous.pending;
  }
  return { read, resolveBulkTime, forget, invalidate };
}
