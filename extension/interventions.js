// A pause is an observation of a browser action, never an exchange order or a
// fill. Keep this journal separate from imported history, P&L and saved plans.
import { tr } from './i18n.js';
import { isOrderAsset } from './markets.js';
import './order-decision.js';
const { validPublicKey, validTime, decimal } = globalThis.PerpAtlasOrderDecision;
const prefix = 'perp-atlas/interventions/';
const maxRows = 100;
export const journalVenues = ['bulk', 'pacifica', 'jupiter', 'phoenix', 'gmtrade'];
export const journalOutcomes = ['skipped', 'reduced', 'continued', 'unanswered'];

function check(valid) {
  if (!valid) throw Error(tr('休止記録の情報を確認できません。', 'Could not verify the pause record.'));
}
function current(valid) {
  if (!valid) throw Error(tr('休止記録が変更または削除されました。取引レビューで確認してください。',
    'Pause records changed or were deleted. Check Trade review.'));
}

export function interventionPrefix(venue) {
  check(journalVenues.includes(venue));
  return prefix + venue + '/';
}
function record(input, now) {
  const { at, side, quantity, dailyUntil, cooldownUntil, ruleVersion } = input;
  check(input.symbol === undefined || isOrderAsset(input.symbol));
  check(validTime(at) && at <= now && at >= now - 60000);
  check(['long', 'short'].includes(side) && typeof quantity === 'string' && decimal(quantity) > 0n);
  check(ruleVersion === null || (Number.isSafeInteger(ruleVersion) && ruleVersion > 0));
  check([dailyUntil, cooldownUntil].some(t => t !== null) &&
    [dailyUntil, cooldownUntil].every(t => t === null || (validTime(t) && t > at && t <= at + 48 * 3600000)));
  return {
    id: crypto.randomUUID(), at, side, quantity, dailyUntil, cooldownUntil, ruleVersion,
    ...(input.symbol && { symbol:input.symbol }),
    ...(dailyUntil && input.dailyBasis && { dailyBasis:input.dailyBasis }),
    outcome: 'unanswered', revision: crypto.randomUUID(),
  };
}

export async function listInterventions(venue, area = chrome.storage.local) {
  const start = interventionPrefix(venue);
  const keys = area.getKeys ? await area.getKeys() : Object.keys(await area.get(null));
  const selected = keys.filter(key => key.startsWith(start));
  if (!selected.length) return [];
  const data = await area.get(selected);
  return Object.entries(data).map(([key, group]) => {
    check(group.venue === venue && validPublicKey(group.account) && key === start + group.account &&
      Array.isArray(group.records) && group.records.length > 0 && group.records.length <= maxRows);
    return group;
  }).sort((a, b) => b.records[0].at - a.records[0].at);
}

// The extension worker and dashboard share the same Web Locks origin. A
// browser-session token fences a delayed append after deletion, even if the
// account has already opted in again. Each tab still needs its own consent.
export async function writeIntervention(venue, input, {
  local = chrome.storage.local, session = chrome.storage.session, locks = navigator.locks, clock = Date.now,
} = {}) {
  const { account, operation } = input;
  check(validPublicKey(account) && !input.dailyOnly && !input.subaccount && !input.pdaIndex);
  const key = interventionPrefix(venue) + account;
  return locks.request(key, async () => {
    if (operation === 'start') {
      const token = (await session.get(key))[key] || crypto.randomUUID();
      await session.set({ [key]: token });
      return { token };
    }
    const saved = (await local.get(key))[key];
    if (operation === 'delete') {
      current(saved && saved.revision === input.expectedRevision && input.confirmed === true);
      await session.remove(key);
      await local.remove(key);
      return {};
    }
    let records = saved?.records ?? [], row;
    if (operation === 'pause') {
      current(input.token && input.token === (await session.get(key))[key]);
      if (input.dailyBasis !== 'posted-cashflows') {
        if (['phoenix', 'gmtrade'].includes(venue)) check(input.dailyBasis === 'closed-positions' ||
          (input.dailyUntil === null && input.dailyBasis == null));
        else check(input.dailyBasis == null);
      }
      row = record(input, clock());
      records = [row, ...records].sort((a, b) => b.at - a.at).slice(0, maxRows);
      current(records.includes(row));
    } else {
      check(operation === 'answer' && journalOutcomes.includes(input.outcome));
      const prior = records.find(r => r.id === input.id);
      current(prior && prior.revision === input.expectedRevision);
      row = { ...prior, outcome: input.outcome, revision: crypto.randomUUID() };
      records = records.map(r => r === prior ? row : r);
    }
    const group = { venue, account, records, revision: crypto.randomUUID() };
    await local.set({ [key]: group });
    return { id: row.id, revision: row.revision };
  });
}
