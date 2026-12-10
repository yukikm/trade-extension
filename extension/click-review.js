import { clickReviewTarget, resolveClickPosition } from './click-history.js';
import { historyKey, loadStoredHistory } from './review-history.js';
import { accountKey } from './similar-trades.js';
import { dashboardUrl } from './venue-context.js';

const prefix = 'perp-atlas/review-view/';
const lifetime = 60_000;

// The URL gets a random, single-use receipt. Even the session record needs
// no wallet, order/fill identifiers or native row contents.
export async function openClickReview(venue, message) {
  const target = await clickReviewTarget(venue, message);
  if (!target) return { opened: false };
  const storage = chrome.storage.session;
  const keys = (storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null)))
    .filter(key => key.startsWith(prefix));
  if (keys.length) {
    const records = await storage.get(keys);
    const expired = keys.filter(key => !(records[key]?.until > Date.now()));
    if (expired.length) await storage.remove(expired);
  }
  const token = crypto.randomUUID();
  const key = prefix + token;
  const url = new URL(dashboardUrl(chrome.runtime.getURL('/'), target));
  url.searchParams.set('review', token);
  url.hash = 'journal';
  await storage.set({ [key]: { ...target, until: Date.now() + lifetime } });
  try {
    await chrome.tabs.create({ url: url.href });
    return { opened: true };
  } catch (error) {
    await storage.remove(key);
    throw error;
  }
}

export async function takeClickReview(token, venue, symbol, {
  storage = globalThis.chrome?.storage?.session, locks = globalThis.navigator?.locks, readHistory = loadStoredHistory,
} = {}) {
  if (!storage || !locks || typeof token !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(token)) return null;
  const key = prefix + token;
  try {
    // Two tabs opening the same link must not both win a get/remove race.
    const target = await locks.request(key, async () => {
      const record = (await storage.get(key))[key];
      if (record) await storage.remove(key);
      return record;
    });
    if (!target || target.venue !== venue || target.symbol !== symbol || !(target.until > Date.now())) return null;
    return await locks.request(historyKey, { mode: 'shared' }, async () => {
      const history = await readHistory();
      const position = await resolveClickPosition(history, target);
      if (!position || !(target.until > Date.now())) return null;
      return {
        group: accountKey(position), asset: position.symbol,
        positionId: position.id, revision: history.revision,
      };
    });
  } catch {
    return null;
  }
}
