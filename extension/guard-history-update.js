import { guardObservationMs } from './guard-freshness.js';
import { tr } from './i18n.js';
import './order-decision.js';

const venues = new Set(['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']);
const key = (venue, account) => 'perp-atlas/guard-source/' + JSON.stringify([venue, account]);
export const isGuardScope = scope => venues.has(scope?.venue) && globalThis.PerpAtlasOrderDecision.validPublicKey(scope.account);

// The extension dashboard and its worker share an origin. A crashed importer
// releases its exclusive locks automatically; old tab evidence was discarded
// before the import started. A new worker observes the same browser locks.
export async function withGuardHistoryUpdate(scopes, operation, {
  installed = globalThis.location?.protocol === 'chrome-extension:',
  locks = globalThis.navigator?.locks,
  notify = items => chrome.runtime.sendMessage({ type: 'journal-guard-invalidate', scopes: items }),
} = {}) {
  if (!installed) return operation();
  const accounts = new Map();
  for (const scope of scopes) if (isGuardScope(scope)) {
    accounts.set(key(scope.venue, scope.account), { venue: scope.venue, account: scope.account });
  }
  const keys = [...accounts.keys()].sort();
  if (!keys.length) return operation();
  async function hold(index) {
    if (index < keys.length) return locks.request(keys[index], () => hold(index + 1));
    const response = await notify([...accounts.values()]);
    if (!response?.ok) throw Error(tr('休止ルールの旧版を失効できませんでした。再試行してください。',
      'Could not invalidate the old safeguard evidence. Please retry.'));
    return operation();
  }
  return hold(0);
}

export function withGuardHistoryRead(venue, account, operation, locks = globalThis.navigator.locks, signal) {
  return locks.request(key(venue, account), { mode: 'shared', ifAvailable: true }, lock => {
    if (!lock) throw Error(tr('対象口座の履歴を再計算しています。', 'This account’s trade history is being recalculated.'));
    return whileObserving(signal, operation);
  });
}

// Each document must finish its own identity check before a competing tab's
// poll replaces the position observation. Concurrent polls from the same
// document keep their existing generation ordering (the newest read wins).
const pendingDeliveries = new Map();
// A Chrome message or injected script can stay pending in a frozen document.
// Releasing its slot and browser lock must not depend on that document waking.
function whileObserving(signal, operation) {
  if (!signal) return operation();
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export function retireGuardObservations(venue, account, pdaIndex, subaccount) {
  for (const queue of pendingDeliveries.values()) {
    const scope = queue.scope;
    if (scope.venue !== venue || account != null && scope.account !== account ||
        pdaIndex != null && scope.pdaIndex !== pdaIndex || subaccount != null && scope.subaccount !== subaccount) continue;
    for (const group of queue.groups) for (const reader of group.readers) reader.abort();
  }
}

export async function withGuardObservation({ venue, account, pdaIndex = 0, subaccount = 0, symbol, dailyOnly = false }, sender, operation,
    timeout = AbortSignal.timeout) {
  const scope = { venue, account, pdaIndex, subaccount, symbol };
  const owner = JSON.stringify([sender.tab.id, sender.documentId ?? null]);
  // Tracking reads only the account ledger and never replaces a position.
  const leg = JSON.stringify([venue, account, pdaIndex, subaccount, symbol, dailyOnly ? owner : null]);
  let queue = pendingDeliveries.get(leg);
  if (!queue) pendingDeliveries.set(leg, queue = { scope, groups: [] });
  let group = queue.groups.at(-1);
  if (!group || group.owner !== owner) {
    group = { owner, ready: Promise.withResolvers(), readers: new Set() };
    queue.groups.push(group);
  }
  const reader = new AbortController();
  group.readers.add(reader);
  try {
    if (queue.groups[0] !== group) {
      // A long backlog must not replay old polls after their originating tabs
      // have moved on. Allow a single stalled owner its full observation window.
      const waiting = AbortSignal.any([reader.signal, timeout(2 * guardObservationMs)]);
      await whileObserving(waiting, () => group.ready.promise);
    }
    const signal = AbortSignal.any([reader.signal, timeout(dailyOnly ? 30_000 : guardObservationMs)]);
    return await whileObserving(signal, () => operation(signal));
  } finally {
    group.readers.delete(reader);
    if (!group.readers.size) {
      const index = queue.groups.indexOf(group);
      queue.groups.splice(index, 1);
      if (index === 0) queue.groups[0]?.ready.resolve();
      if (!queue.groups.length) pendingDeliveries.delete(leg);
    }
  }
}
