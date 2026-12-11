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

export function withGuardHistoryRead(venue, account, operation, locks = globalThis.navigator.locks) {
  return locks.request(key(venue, account), { mode: 'shared', ifAvailable: true }, lock => {
    if (!lock) throw Error(tr('対象口座の履歴を再計算しています。', 'This account’s trade history is being recalculated.'));
    return operation();
  });
}

// Each document must finish its own identity check before a competing tab's
// poll replaces the position observation. Concurrent polls from the same
// document keep their existing generation ordering (the newest read wins).
const pendingDeliveries = new Map();
export async function withGuardObservation({ venue, account, pdaIndex = 0, subaccount = 0, symbol }, sender, operation) {
  const leg = JSON.stringify([venue, account, pdaIndex, subaccount, symbol]);
  const owner = JSON.stringify([sender.tab.id, sender.documentId ?? null]);
  let group = pendingDeliveries.get(leg);
  if (!group || group.owner !== owner) {
    const finished = Promise.withResolvers();
    group = { owner, ready: group?.finished.promise, finished, count: 0 };
    pendingDeliveries.set(leg, group);
  }
  group.count++;
  try {
    await group.ready;
    return await operation();
  } finally {
    if (--group.count === 0) {
      group.finished.resolve();
      if (pendingDeliveries.get(leg) === group) pendingDeliveries.delete(leg);
    }
  }
}
