import { database, forgetBulkReceipts } from './storage.js';
import { baselineForScan } from './history-pages.js';
import { tr } from './i18n.js';

const lists = ['events', 'nativePositions', 'bulkOrders', 'orderLinks', 'syncPoints'];
const children = { nativePositions: ['events'], bulkOrders: ['orders', 'links'] };
const empty = () => ({ version: 1, startsFlat: true, revision: null, events: [], nativePositions: [], bulkOrders: [], orderLinks: [], syncPoints: [] });

// Use explicit provenance for new imports. An unmarked old row may have
// come from a file or a read-only API. Its address cannot distinguish them.
function* records(file) {
  for (const kind of lists) {
    for (const [ordinal, row] of (file[kind] ?? []).entries()) {
      const venue = row.venue ?? (kind === 'bulkOrders' ? 'bulk' : '');
      const source = row.importSource ?? row.historySource ?? (kind === 'nativePositions' || kind === 'syncPoints' || kind === 'bulkOrders'
        ? 'exchange' : kind === 'orderLinks' ? 'manual' : 'legacy');
      const id = kind === 'orderLinks' ? [row.planId, row.nativeEntryId ?? row.orderId] :
        kind === 'events' ? [row.type, row.id] : row.id ?? row.account;
      const key = [file.mode ?? 'live', venue, row.account, row.subaccount ?? [], row.market ?? row.symbol ?? [], source, kind, id];
      const value = { ...row };
      for (const name of children[kind] ?? []) {
        const items = value[name];
        delete value[name];
        for (const [index, item] of (items ?? []).entries()) {
          const itemId = item.id ?? item.orderId ?? item.planId;
          yield { key: [...key, name, itemId], value: { ordinal: index, value: item } };
        }
      }
      yield { key, value: { ordinal, value } };
    }
  }
}

function assemble(keys, rows, revision, accountRevisions) {
  const file = empty();
  file.revision = revision;
  file.accountRevisions = accountRevisions ?? {};
  const parents = new Map();
  // IndexedDB sorts an array before its longer extensions.
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i], kind = key[6];
    const { ordinal, value } = rows[i];
    if (key.length === 8) {
      file[kind][ordinal] = value;
      if (children[kind]) {
        for (const name of children[kind]) value[name] = [];
        parents.set(JSON.stringify(key), value);
      }
    } else {
      const parent = parents.get(JSON.stringify(key.slice(0, 8)));
      parent[key[8]][ordinal] = value;
    }
  }
  return file;
}

export async function readJournal() {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['journalMeta', 'journalRows']);
    const store = tx.objectStore('journalRows');
    const meta = tx.objectStore('journalMeta').get('revision');
    const accounts = tx.objectStore('journalMeta').get('accounts');
    const keys = store.getAllKeys(), rows = store.getAll();
    tx.oncomplete = () => {
      try { resolve(meta.result === undefined ? null : assemble(keys.result, rows.result, meta.result, accounts.result)); }
      catch (error) { reject(error); }
    };
    tx.onabort = () => reject(tx.error);
  });
}

export async function saveJournal(file, { expected, valid, discardReceipts, scan, deletePages, erase } = {}) {
  const db = await database();
  const next = new Map();
  for (const item of records(file)) {
    const id = JSON.stringify(item.key);
    if (next.has(id)) throw Error(tr('履歴の識別子が重複しています。', 'Duplicate journal identifier.'));
    next.set(id, item);
  }
  return new Promise((resolve, reject) => {
    const names = ['journalMeta', 'journalRows'];
    if (discardReceipts || erase) names.push('plans');
    if (deletePages || erase) names.push('scans', 'streams', 'pages');
    else if (scan) names.push('scans');
    const tx = db.transaction(names, 'readwrite');
    const meta = tx.objectStore('journalMeta');
    const rows = tx.objectStore('journalRows');
    const rev = meta.get('revision');
    const accounts = meta.get('accounts');
    const stage = scan && tx.objectStore('scans').get(scan.scope);
    const keys = rows.getAllKeys(), values = rows.getAll();
    let failure, revisions;
    values.onsuccess = () => {
      try {
        if (rev.result !== expected || (valid && !valid()) ||
            (scan && (stage.result?.id !== scan.id || stage.result.complete))) {
          throw Error(tr('履歴または取込対象が変わりました。再取得してください。', 'The history or selection changed. Reload the history.'));
        }
        revisions = accounts.result ?? {};
        const changed = key => { revisions[JSON.stringify([key[1], key[2]])] = file.revision ?? null; };
        for (let i = 0; i < keys.result.length; i++) {
          const key = keys.result[i], id = JSON.stringify(key);
          const record = next.get(id);
          if (!record) {
            changed(key);
            rows.delete(key);
          } else if (JSON.stringify(values.result[i]) !== JSON.stringify(record.value)) {
            // Interleaving an unrelated account changes the display ordinal
            // but does not invalidate this account's network checkpoint.
            if (JSON.stringify(values.result[i].value) !== JSON.stringify(record.value.value)) changed(key);
            rows.put(record.value, key);
          }
          next.delete(id);
        }
        for (const { key, value } of next.values()) {
          changed(key);
          rows.put(value, key);
        }
        if (discardReceipts) forgetBulkReceipts(tx.objectStore('plans'), discardReceipts.account, discardReceipts.planId);
        if (deletePages) deletePages(tx);
        if (erase) erase(tx, revisions);
        if (scan) {
          // Check the generation and advance its journal baseline in the same
          // transaction as the verified rows, even if the tab exits before finish.
          const baseline = baselineForScan(scan.scope, { nativePositions: file.nativePositions, accountRevisions: revisions });
          tx.objectStore('scans').put({ ...stage.result, baseline }, scan.scope);
        }
        meta.put(revisions, 'accounts');
        meta.put(file.revision ?? null, 'revision');
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    tx.oncomplete = () => resolve(revisions);
    tx.onabort = () => reject(failure || tx.error || Error(tr('保存を中断しました。', 'Save interrupted.')));
  });
}
