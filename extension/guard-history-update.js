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
