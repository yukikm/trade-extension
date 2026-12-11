import { removePending } from './pending-evidence.js';
import { phoenixClockKey } from './phoenix-guard-clock.js';
import { accountGeneration, eraseAccountData, previewAccountErasure } from './account-erasure-db.js';
import { database, erasureKey as journalErasureKey } from './storage.js';
import { tr } from './i18n.js';

const prefix = 'perp-atlas/account-erasure/';
// The marker survives worker restarts without retaining a deleted wallet address.
export async function erasureKey({ venue, account }) {
  return prefix + (await journalErasureKey({ venue, account }))[1];
}
async function marker(key, mode = 'readonly', value) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('journalMeta', mode), meta = tx.objectStore('journalMeta');
    const req = mode === 'readonly' ? meta.get(key) : value ? meta.put(value, key) : meta.delete(key);
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error);
  });
}
const changed = () => Error(tr('口座のデータが変更されました。内容を再確認してください。', 'Account data changed. Review it again.'));
export async function readAccountFence(scope) {
  const key = await erasureKey(scope);
  if (await marker(key)) throw changed();
  return accountGeneration(scope);
}

// A JSON file or position-address RPC lookup reveals its wallets asynchronously.
// Capture deletion markers at selection and verify the discovered wallets
// before staging or rendering them and under the journal writer lock at import.
export async function fileImportFences() {
  const db = await database();
  return new Promise((resolve,reject) => {
    const tx = db.transaction('journalMeta'), meta = tx.objectStore('journalMeta');
    const generations = new Map(), pending = new Set();
    const rows = meta.openCursor(IDBKeyRange.bound(['erasure'],['erasure',[]]));
    rows.onsuccess = () => {
      const cursor = rows.result;
      if (cursor) { generations.set(cursor.key[1],cursor.value); cursor.continue(); }
    };
    const active = meta.openKeyCursor(IDBKeyRange.bound(prefix,prefix+'\uffff'));
    active.onsuccess = () => {
      const cursor = active.result;
      if (cursor) { pending.add(cursor.key.slice(prefix.length)); cursor.continue(); }
    };
    tx.oncomplete = () => resolve({generations,pending});
    tx.onabort = () => reject(tx.error);
  });
}

export async function checkFileImport(fences, records) {
  const scopes = new Map(records.map(({venue,account}) => [JSON.stringify([venue,account]),{venue,account}]));
  const current = await fileImportFences();
  const generations = {};
  for (const [id,scope] of scopes) {
    const [,hash] = await journalErasureKey(scope);
    if (fences.pending.has(hash) || current.pending.has(hash) ||
        fences.generations.get(hash) !== current.generations.get(hash)) throw changed();
    generations[id] = fences.generations.get(hash) ?? null;
  }
  return generations;
}
export async function accountWrite(scope, generation, action) {
  const key = await erasureKey(scope);
  return navigator.locks.request(key, { mode: 'shared' }, async () => {
    if (await readAccountFence(scope) !== (generation ?? null)) throw changed();
    return action();
  });
}

async function relatedStorage({ venue, account }, storage) {
  const groups = { settings: [], interventions: [], cache: [], session: [] };
  const subaccounts = new Set(), versions = [];
  const local = storage?.local;
  const phoenixClock = venue === 'phoenix' ? await phoenixClockKey(account) : null;
  const rowKey = 'perp-atlas/interventions/' + venue + '/' + account;
  const feedback = 'perp-atlas/reentry/' + JSON.stringify([venue,account]);
  const values = local ? await local.get(null) : {};
  for (const [key, value] of Object.entries(values)) {
    if (key.startsWith('perp-atlas/guard-settings/') && value?.venue === venue && value.config?.account === account) {
      groups.settings.push(key);
      versions.push([key, value.revision]);
      if (venue === 'phoenix') subaccounts.add('PDA ' + value.config.pdaIndex + ' / ' + value.config.subaccount);
    } else if (key === rowKey || key === feedback) {
      groups.interventions.push(key);
      versions.push([key, value.revision]);
    }
  }
  for (const [key, value] of Object.entries(storage?.session ? await storage.session.get(null) : {})) {
    if (key === phoenixClock) {
      groups.session.push(key);
      // A poll replaces the slot, digests and witness. Consent covers the
      // stored PDAs and their subaccount/market keys across those refreshes.
      const scopes = Object.keys(value ?? {}).sort().map(pda =>
        [pda, Object.keys(value[pda]?.legs ?? {}).sort()]);
      versions.push([key, scopes]);
    } else if (key === rowKey) {
      groups.session.push(key);
      versions.push([key, value]);
    }
    else if (key.startsWith('perp-atlas/live/') && value?.value?.venue === venue &&
      (value.value.account === account || value.value.dailyAccount === account || value.value.referenceAccount === account)) {
      groups.cache.push(key);
      versions.push([key, value.value.id, value.validUntil]);
    }
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(versions.sort())));
  return { groups, version: Array.from(new Uint8Array(digest)).join('.'), subaccounts: [...subaccounts], counts: { settings: groups.settings.length,
    feedback: values[feedback]?.records?.length ?? 0, interventions: values[rowKey]?.records?.length ?? 0, caches: groups.session.length + groups.cache.length } };
}

export async function previewErasure(scope, storage = globalThis.chrome?.storage) {
  const [data, side, key] = await Promise.all([previewAccountErasure(scope), relatedStorage(scope, storage), erasureKey(scope)]);
  const pending = await marker(key);
  return { ...data, counts: { ...data.counts, ...side.counts },
    subaccounts: [...new Set([...data.subaccounts, ...side.subaccounts])], pending: !!pending, storageVersion: side.version,
    generation: await accountGeneration(scope) };
}

const notifyPage = scope => window.dispatchEvent(new CustomEvent('perp-account-erasing', { detail: scope }));

export function listenForAccountErasure() {
  const channel = new BroadcastChannel('perp-atlas/account-erasure');
  channel.onmessage = event => notifyPage(event.data);
}

async function invalidate(scope) {
  const channel = new BroadcastChannel('perp-atlas/account-erasure');
  try { channel.postMessage(scope); } finally { channel.close(); }
  notifyPage(scope);
  if (globalThis.chrome?.runtime?.id) {
    const reply = await chrome.runtime.sendMessage({ type: 'erase-account-notice', ...scope });
    if (!reply?.ok) throw changed();
  }
}

export async function confirmErasure(scope, preview, legacyPlanIds, storage = globalThis.chrome?.storage) {
  const key = await erasureKey(scope);
  return navigator.locks.request(key, async () => {
    let pending = await marker(key);
    if (!pending) {
      const check = await previewErasure(scope, storage);
      if (check.revision !== preview.revision || check.generation !== preview.generation || check.storageVersion !== preview.storageVersion ||
          JSON.stringify(check.counts) !== JSON.stringify(preview.counts)) throw changed();
      pending = { token: crypto.randomUUID(), generation: preview.generation, markets:check.markets };
      await marker(key, 'readwrite', pending);
    }
    const notice = {...scope, markets:Object.hasOwn(pending,'markets') ? pending.markets : preview.markets};
    await invalidate(notice);
    // Account-dependent writes use the same lock. A failed step leaves the
    // durable marker present and the user can preview and complete the deletion.
    const alreadyCommitted = await accountGeneration(scope) === pending.token;
    if (!alreadyCommitted) {
      const { groups } = await relatedStorage(scope, storage);
      for (const key of groups.cache) await removePending(storage.session,key);
      if (groups.session.length) await storage.session.remove(groups.session);
      if (groups.settings.length || groups.interventions.length)
        await storage.local.remove([...groups.settings, ...groups.interventions]);
      await eraseAccountData(scope, { revision: preview.revision, token: pending.token, legacyPlanIds });
    }
    // Clear insights opened between the initial stop and the journal commit.
    await invalidate({ ...notice, committed: true });
    await marker(key, 'readwrite', null);
  });
}
