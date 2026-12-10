import { database, forgetBulkReceipts } from './storage.js';
import { prepareDerived, publishDerived } from './derived-history.js';
import { archivedGroup, nextScopeOrdinal, isEconomicRow, recordRevision, seedLegacyVersion, purgeRevisions } from './journal-versions.js';
import { baselineForScan } from './history-pages.js';
import { tr } from './i18n.js';

const lists = ['events', 'nativePositions', 'bulkOrders', 'orderLinks', 'syncPoints', 'bulkGaps'];
const children = { nativePositions: ['events'], bulkOrders: ['orders', 'links'] };
const empty = () => ({ version: 1, startsFlat: true, revision: null, events: [], nativePositions: [], bulkOrders: [], orderLinks: [], syncPoints: [], bulkGaps: [] });

// Use explicit provenance for new imports. An unmarked old row may have
// come from a file or a read-only API. Its address cannot distinguish them.
function* records(file) {
  const counts = new Map();
  function record(key, ordinal, value) {
    const item = { ordinal, value };
    if (isEconomicRow(key)) item.scopeOrdinal = nextScopeOrdinal(counts, key);
    return { key, value: item };
  }
  for (const kind of lists) {
    for (const [ordinal, row] of (file[kind] ?? []).entries()) {
      const venue = row.venue ?? (kind === 'bulkOrders' ? 'bulk' : '');
      const source = row.importSource ?? row.historySource ?? (kind === 'nativePositions' || kind === 'syncPoints' || kind === 'bulkOrders'
        ? 'exchange' : kind === 'orderLinks' ? 'manual' : 'legacy');
      const id = kind === 'orderLinks' ? [row.planId, row.nativeEntryId ?? row.orderId] :
        kind === 'events' ? [row.type, row.id, ...(row.idScope != null ? [row.idScope] : [])] : row.id ?? row.account;
      const key = [file.mode ?? 'live', venue, row.account, row.subaccount ?? [], row.market ?? row.symbol ?? [], source, kind, id];
      const value = { ...row };
      for (const name of children[kind] ?? []) {
        const items = value[name];
        delete value[name];
        for (const [index, item] of (items ?? []).entries()) {
          const itemId = item.id ?? item.orderId ?? item.planId;
          yield record([...key, name, itemId], index, item);
        }
      }
      yield record(key, ordinal, value);
    }
  }
}

function assemble(keys, rows, revision, accountRevisions, derivedRevision, ledgerVersion, groups) {
  const file = empty();
  file.revision = revision;
  file.derivedRevision = derivedRevision;
  file.ledgerVersion = ledgerVersion ?? 0;
  file.ledgerGroups = groups;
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
    const derived = tx.objectStore('journalMeta').get('derivedRevision');
    const version = tx.objectStore('journalMeta').get('ledgerVersion');
    const groups = tx.objectStore('journalMeta').get('ledgerGroups');
    const keys = store.getAllKeys(), rows = store.getAll();
    tx.oncomplete = () => {
      try { resolve(meta.result === undefined ? null : assemble(keys.result, rows.result, meta.result, accounts.result, derived.result, version.result, groups.result)); }
      catch (error) { reject(error); }
    };
    tx.onabort = () => reject(tx.error);
  });
}

export async function saveJournal(file, { expected, valid, discardReceipts, scan, deletePages, erase, purgeGroup } = {}) {
  const db = await database();
  const prior = await readJournal();
  const derived = await prepareDerived(prior, file, { rebuild: prior?.derivedRevision === undefined || prior.derivedRevision !== prior.revision });
  const observedAt = Date.now();
  const next = new Map();
  for (const item of records(file)) {
    const id = JSON.stringify(item.key);
    if (next.has(id)) throw Error(tr('履歴の識別子が重複しています。', 'Duplicate journal identifier.'));
    next.set(id, item);
  }
  return new Promise((resolve, reject) => {
    const names = ['journalMeta', 'journalRows', 'journalVersions', 'journalDerived'];
    if (discardReceipts || erase) names.push('plans');
    if (deletePages || erase) names.push('scans', 'streams', 'pages');
    else if (scan) names.push('scans');
    const tx = db.transaction(names, 'readwrite');
    const meta = tx.objectStore('journalMeta');
    const rows = tx.objectStore('journalRows');
    const versions = tx.objectStore('journalVersions');
    const sequence = meta.get('ledgerVersion');
    const rev = meta.get('revision');
    const accounts = meta.get('accounts');
    const stage = scan && tx.objectStore('scans').get(scan.scope);
    const keys = rows.getAllKeys(), values = rows.getAll();
    let failure, revisions;
    values.onsuccess = () => {
      // Older rows have a global index only. A missing version may also be
      // recoverable from the archive after an older single-account erasure.
      if (keys.result.some((key, i) => isEconomicRow(key) && values.result[i].scopeOrdinal == null)) {
        const counts = new Map();
        const ordered = keys.result.map((key, i) => ({ key, row: values.result[i] }))
          .filter(({ key }) => isEconomicRow(key)).sort((a, b) => a.row.ordinal - b.row.ordinal);
        for (const { key, row } of ordered) {
          const ordinal = nextScopeOrdinal(counts, key);
          if (row.scopeOrdinal == null) {
            row.scopeOrdinal = ordinal;
            rows.put(row, key);
          }
        }
      }
      let pending = 0;
      for (const [i, key] of keys.result.entries()) {
        const row = values.result[i];
        if (!isEconomicRow(key) || row.ledgerVersion != null || archivedGroup(key).id === purgeGroup) continue;
        pending++;
        const req = versions.openKeyCursor(IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]), 'prev');
        req.onsuccess = () => {
          if (req.result) {
            row.ledgerVersion = req.result.key[1];
            rows.put(row, key);
          }
          if (!--pending) write();
        };
      }
      if (!pending) write();
    };
    function write() {
      try {
        if (rev.result !== expected || (valid && !valid()) ||
            (scan && (stage.result?.id !== scan.id || stage.result.complete))) {
          throw Error(tr('履歴または取込対象が変わりました。再取得してください。', 'The history or selection changed. Reload the history.'));
        }
        const version = (sequence.result ?? 0) + 1;
        const ledgerGroups = { ...prior?.ledgerGroups };
        let economicChanges = false;
        const erasing = key => erase && key[0] === 'live' && key[1] === erase.scope.venue && key[2] === erase.scope.account;
        function archive(key, old, fresh) {
          if (!isEconomicRow(key) || erasing(key)) return fresh;
          const { id, scope } = archivedGroup(key);
          if (id === purgeGroup) return fresh;
          ledgerGroups[id] = scope;
          recordRevision(versions, key, old, fresh, version, observedAt, file.revision, scan?.kind);
          economicChanges = true;
          return fresh && { ...fresh, ledgerVersion: version };
        }
        revisions = accounts.result ?? {};
        const changed = key => { revisions[JSON.stringify([key[1], key[2]])] = file.revision ?? null; };
        for (let i = 0; i < keys.result.length; i++) {
          const key = keys.result[i], id = JSON.stringify(key);
          const record = next.get(id);
          let old = values.result[i];
          if (isEconomicRow(key) && old.ledgerVersion == null && !erasing(key) && archivedGroup(key).id !== purgeGroup) {
            const { id, scope } = archivedGroup(key);
            ledgerGroups[id] = scope;
            old = seedLegacyVersion(versions, key, old, expected);
            rows.put(old, key);
          }
          if (!record) {
            changed(key);
            archive(key, old, null);
            rows.delete(key);
          } else if (JSON.stringify(old.value) !== JSON.stringify(record.value.value)) {
            changed(key);
            rows.put(archive(key, old, record.value), key);
          } else if (old.scopeOrdinal !== record.value.scopeOrdinal) {
            changed(key);
            rows.put(archive(key, old, record.value), key);
          } else if (old.ordinal !== record.value.ordinal) {
            rows.put({ ...old, ordinal: record.value.ordinal }, key);
          }
          next.delete(id);
        }
        for (const { key, value } of next.values()) {
          changed(key);
          rows.put(archive(key, null, value), key);
        }
        if (discardReceipts) forgetBulkReceipts(tx.objectStore('plans'), discardReceipts.account, discardReceipts.planId);
        if (purgeGroup) {
          purgeRevisions(versions, purgeGroup);
          delete ledgerGroups[purgeGroup];
        }
        if (erase) erase.remove(tx, revisions, ledgerGroups);
        file.ledgerGroups = ledgerGroups;
        meta.put(ledgerGroups, 'ledgerGroups');
        file.ledgerVersion = economicChanges ? version : (sequence.result ?? 0);
        meta.put(file.ledgerVersion, 'ledgerVersion');
        publishDerived(tx, derived, file.revision);
        file.derivedRevision = file.revision;
        if (deletePages) deletePages(tx);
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
    }
    tx.oncomplete = () => resolve(revisions);
    tx.onabort = () => reject(failure || tx.error || Error(tr('保存を中断しました。', 'Save interrupted.')));
  });
}
