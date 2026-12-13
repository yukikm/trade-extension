// Observations are private to the opted-in document. An order in another tab
// invalidates this account's outstanding reads as well as completed snapshots.
import { publicKey } from './account.js';
import { GMTRADE_POOLS } from './gmtrade-settlement.js';
import { isOrderAsset, jupiterMints } from './markets.js';

import { loadSnapshot as bulk } from './account-snapshot-bulk.js';
import { loadSnapshot as pacifica } from './account-snapshot-pacifica.js';
import { loadSnapshot as phoenix } from './account-snapshot-phoenix.js';
import { loadSnapshot as jupiter } from './account-snapshot-jupiter.js';
import { loadSnapshot as gmtrade } from './account-snapshot-gmtrade.js';

const readers = { bulk, pacifica, phoenix, jupiter, gmtrade };
export function snapshotMarketId(venue, symbol) {
  if (!isOrderAsset(symbol) || !Object.hasOwn(readers, venue)) return null;
  if (venue === 'jupiter') return jupiterMints[symbol] ?? null;
  if (venue === 'gmtrade') {
    const pools = [...GMTRADE_POOLS].filter(([, label]) => label === symbol + '/USD [USDC-USDC]');
    return pools.length === 1 ? pools[0][0] : null;
  }
  return venue === 'bulk' ? symbol + '-USD' : symbol;
}

export function createSnapshotService({ clock = Date.now, fetcher = fetch, load = scope => readers[scope.venue](scope) } = {}) {
  const tabs = new Map();
  function cancel(tabId, documentId) {
    const old = tabs.get(tabId);
    if (old && (documentId == null || old.documentId === documentId)) {
      old.abort.abort();
      tabs.delete(tabId);
    }
  }
  function invalidate(venue, account) {
    for (const [id, row] of tabs) if (row.venue === venue && (account === undefined || row.account === account)) cancel(id);
  }
  function current(tabId, documentId, venue, symbol, account) {
    const row = tabs.get(tabId);
    const s = row?.snapshot;
    return s && row.documentId === documentId && row.venue === venue && row.account === account &&
      s.symbol === symbol && s.fetchedAt <= clock() && clock() < s.validUntil ? s : null;
  }
  async function read({ tabId, documentId, venue, symbol, account, pdaIndex = 0, subaccount = 0 }, verify) {
    const marketId = snapshotMarketId(venue, symbol);
    if (!marketId || !documentId || publicKey(account) !== account || pdaIndex !== 0 || subaccount !== 0)
      throw Error('unsupported_account_scope');
    cancel(tabId);
    const item = { venue, account, documentId, abort: new AbortController() };
    tabs.set(tabId, item);
    const active = () => tabs.get(tabId) === item && !item.abort.signal.aborted;
    try {
      if (!await verify('check') || !active()) throw Error('account_changed');
      const startedAt = clock();
      const signal = AbortSignal.any([item.abort.signal, AbortSignal.timeout(15_000)]);
      const scopedFetch = async (url, options = {}) => {
        const response = await fetcher(url, { ...options, signal: options.signal ?
          AbortSignal.any([options.signal, signal]) : signal });
        if (response.status === 206 || response.headers?.has('content-range')) throw Error('partial_response');
        return response;
      };
      const snapshot = await load({ venue, symbol, marketId, account, subaccount, pdaIndex,
        fetcher: scopedFetch, signal, now: startedAt });
      if (!active() || signal.aborted) throw Error('account_changed');
      const fetchedAt = clock(), validUntil = fetchedAt + 5000;
      if (!await verify('watch', validUntil) || !active() || clock() >= validUntil || fetchedAt < startedAt)
        throw Error('account_changed');
      item.snapshot = { ...snapshot, account, venue, symbol, marketId, subaccount, pdaIndex,
        startedAt, fetchedAt, validUntil };
      return item.snapshot;
    } catch (error) {
      if (active()) cancel(tabId);
      throw error;
    }
  }
  return { read, cancel, current, invalidate };
}

// Existing guard paths have additional venue-specific restrictions. This
// comparison can withhold a decision but never authorize one on its own.
export function consistentGuardPosition(snapshot, guardPosition) {
  if (!snapshot.complete || snapshot.mode !== 'net' || snapshot.orders.length || snapshot.positions.length > 1)
    return false;
  const [leg] = snapshot.positions;
  if (leg && (leg.unit !== snapshot.symbol || !['long', 'short'].includes(leg.side))) return false;
  const digits = n => typeof n === 'string' && /^-?\d+(?:\.\d+)?$/.test(n)
    ? n.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '').replace(/^(-?)0+(?=\d)/, '$1') : null;
  const expected = leg ? (leg.side === 'short' ? '-' : '') + leg.quantity : '0';
  return digits(guardPosition) !== null && digits(guardPosition) === digits(expected);
}
